package expo.modules.alignsms

import android.content.Context
import android.net.Uri
import android.provider.Telephony
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class AlignSmsModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("AlignSms")

    Function("configure") { endpoint: String, token: String ->
      SmsForwarder.configure(context, endpoint, token)
    }

    Function("disable") {
      SmsForwarder.disable(context)
    }

    Function("isConfigured") {
      SmsForwarder.isConfigured(context)
    }

    AsyncFunction("flushPending") {
      SmsForwarder.flushPending(context.applicationContext)
    }

    /** Bank-looking SMS from the inbox in the last [days] days, oldest first (needs READ_SMS). */
    AsyncFunction("readRecentTransactionSms") { days: Int ->
      val since = System.currentTimeMillis() - days.toLong() * 86_400_000L
      val out = mutableListOf<Map<String, Any>>()
      context.contentResolver.query(
        Uri.parse("content://sms/inbox"),
        arrayOf(Telephony.Sms.BODY, Telephony.Sms.DATE, Telephony.Sms.ADDRESS),
        "${Telephony.Sms.DATE} > ?",
        arrayOf(since.toString()),
        "${Telephony.Sms.DATE} DESC"
      )?.use { c ->
        val bodyIdx = c.getColumnIndexOrThrow(Telephony.Sms.BODY)
        val dateIdx = c.getColumnIndexOrThrow(Telephony.Sms.DATE)
        val addrIdx = c.getColumnIndexOrThrow(Telephony.Sms.ADDRESS)
        while (c.moveToNext() && out.size < 500) {
          val body = c.getString(bodyIdx) ?: continue
          val addr = c.getString(addrIdx) ?: continue
          // In India, bank/UPI transactional SMS come from 6-character alphanumeric sender IDs
          // (e.g. HDFCBK, SBIINB, ICICIB). Regular phone numbers (all digits, or starting with +)
          // are personal contacts — never forward those.
          if (!SmsForwarder.looksLikeBankSender(addr)) continue
          if (SmsForwarder.looksLikeTransaction(body)) {
            out.add(mapOf("text" to body, "date" to c.getLong(dateIdx).toDouble(), "sender" to addr.take(20)))
          }
        }
      }
      // Newest first, so a long inbox loses its oldest messages, then returned in the order they came
      // (asReversed: plain reversed() can bind to a Java method that Android 14 and older don't have)
      out.asReversed().toList()
    }
  }
}
