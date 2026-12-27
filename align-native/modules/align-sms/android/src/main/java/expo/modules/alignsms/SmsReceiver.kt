package expo.modules.alignsms

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.provider.Telephony
import kotlin.concurrent.thread

/** Runs even when Align is closed: forwards bank/UPI SMS to the Align ingest endpoint. */
class SmsReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action != Telephony.Sms.Intents.SMS_RECEIVED_ACTION) return
    if (!SmsForwarder.isConfigured(context)) return

    // A long SMS arrives as several parts; join them per sender and filter by bank sender ID first
    val parts = Telephony.Sms.Intents.getMessagesFromIntent(intent) ?: return
    val messages = parts.groupBy { it.displayOriginatingAddress ?: "" }
      .filterKeys { SmsForwarder.looksLikeBankSender(it) }
      .mapValues { (_, group) -> group.joinToString("") { it.displayMessageBody ?: "" } }
      .filterValues { SmsForwarder.looksLikeTransaction(it) }
      .map { (sender, text) -> SmsForwarder.message(text, sender, System.currentTimeMillis()) }
    if (messages.isEmpty()) return

    val pending = goAsync()
    thread {
      try {
        val app = context.applicationContext
        SmsForwarder.flushPending(app)
        for (message in messages) {
          if (!SmsForwarder.upload(app, message)) SmsForwarder.queue(app, message)
        }
      } finally {
        pending.finish()
      }
    }
  }
}
