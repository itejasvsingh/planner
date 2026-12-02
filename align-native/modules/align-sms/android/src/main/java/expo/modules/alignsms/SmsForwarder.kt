package expo.modules.alignsms

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/** Shared by the background receiver and the JS module: config, filtering, upload and an offline retry queue. */
internal object SmsForwarder {
  private const val PREFS = "align_sms_import"
  private const val KEY_URL = "endpoint"
  private const val KEY_TOKEN = "token"
  private const val KEY_PENDING = "pending"
  private const val MAX_PENDING = 50

  // ── Filtering ────────────────────────────────────────────────────────────────

  // "Rs 500", "Rs.500", "Rs:500", "INR:500", "₹500" — must be followed by digits
  private val amount = Regex("(rs\\.?|inr|₹)[.:\\s]*[\\d,]+", RegexOption.IGNORE_CASE)

  // Financial verbs specific to actual bank/card money movement.
  // Deliberately excludes generic "sent", "received", "transaction" which appear in social/order/promo texts.
  private val verb = Regex(
    "\\b(debited|credited|withdrawn|deducted|transferred|charged|spent|deposited)\\b",
    RegexOption.IGNORE_CASE
  )

  // "paid" is common in non-bank messages, so only allow it when paired with a bank/UPI keyword
  private val paidVerb = Regex("\\bpaid\\b", RegexOption.IGNORE_CASE)

  // UPI/IMPS/NEFT/account/card keywords that reliably indicate a real bank message
  private val txnKeyword = Regex(
    "\\b(upi|imps|neft|rtgs|a/?c|acct|account|card|txn|ref\\s*no|mandate|emi|ecs|chq|cheque|atm|pos)\\b",
    RegexOption.IGNORE_CASE
  )

  // OTP / verification / failed-txn messages — always exclude these even if they contain amounts
  private val otpOrFailed = Regex(
    "\\b(otp|one.time.pass|verification code|is your .{0,20}(code|pin|password)|declined|failed|unsuccessful|could not be processed|insufficient (bal|balance|funds))\\b",
    RegexOption.IGNORE_CASE
  )

  // Bill due / overdue reminders / upcoming auto-debit / collect requests — not completed transactions
  private val dueOrReminder = Regex(
    "\\b(ignore if (already )?paid|disregard if paid|has an overdue|min(imum)?\\s*due|total\\s*due|amount\\s*due|pay\\s+(the\\s+)?(min|total|amount|now)|please\\s+pay|will\\s+be\\s+debited|auto-?debit\\s+(on|scheduled)|collect\\s+request|requesting\\s+money)\\b",
    RegexOption.IGNORE_CASE
  )

  // Promotional / marketing phrases that signal a non-transactional message
  private val promo = Regex(
    "\\b(offer|cashback|reward|discount|win|congratulations|lucky|voucher|click|visit|shop now|limited time|exclusive|pre-?approved|apply now|avail now|loan up to)\\b",
    RegexOption.IGNORE_CASE
  )

  // Balance-only messages ("Avl Bal: Rs 12,345.67", "Available Balance Rs 5,000") are captured for balance updates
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

  /**
   * Cheap on-device pre-filter. The server does the final AI-based parse.
   *
   * Pass conditions (any one):
   *  1. amount + strong financial verb (debited/credited/withdrawn/deducted/charged/spent/…)
   *  2. amount + "paid" + transaction keyword (UPI/IMPS/A/C/Card/…)
   *  3. amount + explicit available-balance keyword (for balance updates)
   *
   * Fail conditions (checked first):
   *  - OTP / verification / failed-txn language → always reject
   *  - No currency amount → reject
   *  - Promo/marketing language without a strong financial verb → reject
   */
  fun looksLikeTransaction(text: String): Boolean {
    if (otpOrFailed.containsMatchIn(text)) return false
    if (dueOrReminder.containsMatchIn(text)) return false
    if (!amount.containsMatchIn(text)) return false
    val isPromo = promo.containsMatchIn(text)
    if (balance.containsMatchIn(text)) return !isPromo
    val hasStrongVerb = verb.containsMatchIn(text)
    if (hasStrongVerb) return !isPromo || txnKeyword.containsMatchIn(text)
    if (paidVerb.containsMatchIn(text) && txnKeyword.containsMatchIn(text)) return !isPromo
    return false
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

  /** POSTs one message; returns true on any 2xx. */
  fun upload(context: Context, text: String): Boolean {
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
      val body = JSONObject().put("token", token).put("text", text).toString()
      conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
      conn.responseCode in 200..299
    } catch (e: Exception) {
      false
    } finally {
      conn?.disconnect()
    }
  }

  @Synchronized
  fun queue(context: Context, text: String) {
    val p = prefs(context)
    val arr = JSONArray(p.getString(KEY_PENDING, "[]"))
    arr.put(text)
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
      val text = arr.getString(i)
      if (upload(context, text)) sent++ else stillPending.put(text)
    }
    p.edit().putString(KEY_PENDING, stillPending.toString()).apply()
    return sent
  }
}
