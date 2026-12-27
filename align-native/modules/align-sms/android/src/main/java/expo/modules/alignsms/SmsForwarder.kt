package expo.modules.alignsms

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.text.Normalizer
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/** Shared by the background receiver and the JS module: config, filtering, upload and an offline retry queue. */
internal object SmsForwarder {
  private const val PREFS = "align_sms_import"
  private const val KEY_URL = "endpoint"
  private const val KEY_TOKEN = "token"
  private const val KEY_PENDING = "pending"
  private const val MAX_PENDING = 200

  // ── Filtering ────────────────────────────────────────────────────────────────

  // A coarse sieve only: it keeps codes, reminders and ordinary texts on the phone. What counts as a payment is
  // decided on the server (lib/smsParse.ts), which can be corrected without a new APK. tests/bank-formats.test.cjs
  // reads these rules from this file and checks that every bank's wording gets through.

  // "Never share your OTP" at the end of a real alert is advice, not a code
  private val otpWarning = Regex(
    "\\b(never|do not|don'?t)\\s+(ever\\s+)?(share|disclose|reveal)\\b[^.!]*|\\bnever\\s+asks?\\b[^.!]*",
    RegexOption.IGNORE_CASE
  )

  // Codes always stay on the phone
  private val otp = Regex(
    "\\b(otp\\d*|one.time.pass\\w*|verification code|is your .{0,20}(code|pin|password))\\b",
    RegexOption.IGNORE_CASE
  )

  // "Rs 500", "Rs.500", "Rs:500", "Rs..50", "INR -500", "₹500": must be followed by digits
  private val amount = Regex("(rs|inr|₹)[-.:\\s]*(inr|rs)?[-.:\\s]*\\d", RegexOption.IGNORE_CASE)

  // SBI and others leave the currency out: "debited by 86.0", "debited with 50.00"
  private val bareAmount = Regex("\\b(debited|credited)\\s+(by|with|for)\\s+\\d", RegexOption.IGNORE_CASE)

  // Money movement a bank states outright
  private val verb = Regex(
    "(debited|credited)\\b|\\b(withdrawn|deducted|transferred|charged|spent|deposited|refunded)\\b",
    RegexOption.IGNORE_CASE
  )

  // Words shops use too ("Sent Rs.51 from …", "Acct XX Dr. INR 260"): only next to a bank or UPI word
  private val weakVerb = Regex(
    "\\b(sent|received|paid|used|payment|transaction|txn|purchase|debit|credit|dr|cr|refund|reversed|booking|up for|groceries)\\b",
    RegexOption.IGNORE_CASE
  )

  private val txnKeyword = Regex(
    "\\b(upi|imps|neft|rtgs|a/?c|acct?|account|(credit)?card|wallet|apay|rrn|utr|ref\\s*no|refno|mandate|emi|ecs|n?ach|chq|cheque|atm|pos)\\b|\\bx{2,}\\d{3,4}\\b",
    RegexOption.IGNORE_CASE
  )

  // Reminders, requests and failed payments, unless the message also states that money moved
  private val notDone = Regex(
    "\\b(ignore if (already )?paid|overdue|(min(imum)?|total|amount)\\s*(amount\\s*)?due|please\\s+pay|pay\\s+now|collect\\s+request|requesting\\s+money|has requested|declined|failed|unsuccessful|insufficient)\\b",
    RegexOption.IGNORE_CASE
  )

  // Balance-only messages ("Avl Bal: Rs 12,345.67") are sent for balance updates
  private val balance = Regex(
    "\\b(avl\\.?\\s*bal|avail\\.?\\s*bal|available\\s+balance|closing\\s+bal|a/?c\\s+bal)\\b",
    RegexOption.IGNORE_CASE
  )

  // Common non-bank merchant/telecom/ecommerce/food/travel DLT sender cores to reject early
  private val nonBankSenders = setOf(
    "ZOMATO", "SWIGGY", "BLINKT", "ZEPTO", "BIGBSK", "AMAZON", "AMZNIN", "FLIPKT", "FLPKRT",
    "MYNTRA", "MEESHO", "AJIO", "NYKAA", "TATACQ", "LENSKT", "AIRTEL", "JIOMRT", "VODAFN",
    "VI", "BSNL", "UBER", "OLACAB", "RAPIDO", "IRCTC", "INDIGO", "MAKEMT", "GOIBIB",
    "BOOKMY", "DOMINO", "PRACTO", "PHARME", "1MG", "NETFLX", "SPOTFY", "HOTSTR", "GOOGLE",
    "APPLE", "SNAPDL", "URBAN", "POLICY"
  )

  /**
   * Returns true if [address] looks like an Indian bank/UPI institutional sender.
   *
   * Under TRAI DLT rules, transactional/service SMS from businesses use 6-character
   * alphanumeric Header IDs (e.g. "HDFCBK", "SBIINB", "ICICIB", "PAYTMB"), optionally
   * prefixed with a 2-char carrier code and hyphen (e.g. "BW-HDFCBK", "VM-AXISBK")
   * and optionally suffixed with "-S" (service) or "-T" (transactional).
   * Promotional "-P" headers and pure phone numbers are rejected.
   */
  fun looksLikeBankSender(address: String): Boolean {
    val a = address.trim().uppercase()
    if (a.isEmpty()) return false
    // Promotional DLT suffix (-P) is never a bank transaction alert
    if (a.endsWith("-P")) return false
    // Pure numeric (with optional +, -, spaces) → personal contact or numeric shortcode, skip
    if (a.all { it.isDigit() || it == '+' || it == '-' || it == ' ' }) return false
    // Must have at least 2 alphabetic chars (rules out spam short codes like "1234AB")
    if (a.count { it.isLetter() } < 2) return false
    // Strip optional 2-char carrier prefix (e.g. "BW-", "VM-") and optional TRAI suffix ("-S", "-T", "-G")
    var core = if (a.length >= 6 && a[2] == '-') a.substring(3) else a
    if (core.length >= 5 && core[core.length - 2] == '-' && core.last() in charArrayOf('S', 'T', 'G')) {
      core = core.substring(0, core.length - 2)
    }
    if (core in nonBankSenders) return false
    // Core must be 3–8 chars, all letters/digits (standard DLT Header ID)
    return core.length in 3..8 && core.all { it.isLetterOrDigit() }
  }

  /** Cheap on-device sieve (see the rules above). [text] may use styled Unicode letters, as SBI Card does. */
  fun looksLikeTransaction(text: String): Boolean {
    val t = Normalizer.normalize(text, Normalizer.Form.NFKC).replace(otpWarning, " ")
    if (otp.containsMatchIn(t)) return false
    if (!amount.containsMatchIn(t) && !bareAmount.containsMatchIn(t)) return false
    if (verb.containsMatchIn(t)) return true
    if (notDone.containsMatchIn(t)) return false
    if (balance.containsMatchIn(t)) return true
    return weakVerb.containsMatchIn(t) && txnKeyword.containsMatchIn(t)
  }

  // ── Config ───────────────────────────────────────────────────────────────────

  private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

  fun configure(context: Context, endpoint: String, token: String) {
    prefs(context).edit().putString(KEY_URL, endpoint).putString(KEY_TOKEN, token).apply()
  }

  fun disable(context: Context) {
    prefs(context).edit().clear().apply()
  }

  fun isConfigured(context: Context) = prefs(context).getString(KEY_TOKEN, null) != null

  // ── Upload / queue ───────────────────────────────────────────────────────────

  private fun iso(ms: Long): String =
    SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply { timeZone = TimeZone.getTimeZone("UTC") }.format(Date(ms))

  /** One SMS as it's sent and queued: when it came and from which bank id, so a late upload keeps its real day. */
  fun message(text: String, sender: String, at: Long): JSONObject =
    JSONObject().put("text", text).put("sender", sender.take(20)).put("date", iso(at))

  /** POSTs one message; returns true on any 2xx. */
  fun upload(context: Context, message: JSONObject): Boolean {
    val p = prefs(context)
    val endpoint = p.getString(KEY_URL, null) ?: return false
    val token = p.getString(KEY_TOKEN, null) ?: return false
    var conn: HttpURLConnection? = null
    return try {
      conn = (URL(endpoint).openConnection() as HttpURLConnection).apply {
        requestMethod = "POST"
        connectTimeout = 10_000
        readTimeout = 15_000
        doOutput = true
        setRequestProperty("Content-Type", "application/json")
      }
      val body = JSONObject(message.toString()).put("token", token).toString()
      conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
      conn.responseCode in 200..299
    } catch (e: Exception) {
      false
    } finally {
      conn?.disconnect()
    }
  }

  @Synchronized
  fun queue(context: Context, message: JSONObject) {
    val p = prefs(context)
    val arr = JSONArray(p.getString(KEY_PENDING, "[]"))
    arr.put(message)
    while (arr.length() > MAX_PENDING) arr.remove(0)
    p.edit().putString(KEY_PENDING, arr.toString()).apply()
  }

  /** Retries queued messages (e.g. received while offline); keeps the ones that still fail. */
  @Synchronized
  fun flushPending(context: Context): Int {
    val p = prefs(context)
    val arr = JSONArray(p.getString(KEY_PENDING, "[]"))
    val stillPending = JSONArray()
    var sent = 0
    for (i in 0 until arr.length()) {
      // Queued by an older version: just the text
      val message = arr.optJSONObject(i) ?: JSONObject().put("text", arr.getString(i))
      if (upload(context, message)) sent++ else stillPending.put(message)
    }
    p.edit().putString(KEY_PENDING, stillPending.toString()).apply()
    return sent
  }
}
