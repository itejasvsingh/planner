import { db } from './firebase';
import { cardReminderLines, cardSummaries } from './moneyAccounts';
import { statementLine, type StatementState } from './statementAuto';
import { bankNameById } from './bankSenders';
import { isStandIn } from './accountLink';

const API_TOKEN = process.env.WHATSAPP_API_TOKEN || process.env.META_ACCESS_TOKEN;
const PHONE_ID = process.env.WHATSAPP_PHONE_ID || process.env.PHONE_NUMBER_ID;

if (!API_TOKEN) console.error("FATAL: WHATSAPP_API_TOKEN or META_ACCESS_TOKEN is missing in dailySummary");
if (!PHONE_ID) console.error("FATAL: WHATSAPP_PHONE_ID or PHONE_NUMBER_ID is missing in dailySummary");

function getPhoneVariants(phone: string | null): string[] {
    if (!phone) return [];
    const digits = String(phone).replace(/\D/g, '');
    if (!digits) return [];
    const variants = new Set<string>();
    variants.add(digits);
    if (digits.length === 10) {
        variants.add(`91${digits}`);
        variants.add(`+91${digits}`);
    } else if (digits.length === 12 && digits.startsWith('91')) {
        variants.add(digits.slice(2));
        variants.add(`+${digits}`);
    }
    return Array.from(variants);
}

export function getKolkataDateInfo() {
    const nowUtc = new Date();
    const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
    });
    const parts = formatter.formatToParts(nowUtc);
    const map: Record<string, string> = {};
    for (const p of parts) {
        map[p.type] = p.value;
    }
    const year = parseInt(map.year, 10);
    const month = parseInt(map.month, 10);
    const day = parseInt(map.day, 10);
    const hours = parseInt(map.hour === '24' ? '0' : map.hour, 10);
    const minutes = parseInt(map.minute, 10);

    const pad = (n: number) => String(n).padStart(2, '0');
    const todayKey = `${year}-${pad(month)}-${pad(day)}`;

    // Tomorrow calculation
    const todayDate = new Date(Date.UTC(year, month - 1, day));
    const tomorrowDate = new Date(todayDate.getTime() + 24 * 60 * 60 * 1000);
    const tomorrowKey = `${tomorrowDate.getUTCFullYear()}-${pad(tomorrowDate.getUTCMonth() + 1)}-${pad(tomorrowDate.getUTCDate())}`;

    const formattedToday = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Kolkata',
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        year: 'numeric'
    }).format(nowUtc);

    const formattedTomorrow = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Kolkata',
        weekday: 'short',
        day: 'numeric',
        month: 'short'
    }).format(new Date(nowUtc.getTime() + 24 * 60 * 60 * 1000));

    return { hours, minutes, todayKey, tomorrowKey, formattedToday, formattedTomorrow };
}

async function sendWhatsAppTextMessage(to: string, text: string) {
    // Email and tester accounts have a stand-in number (910 + nine digits) with no WhatsApp behind it: nothing to send
    if (/^910\d{9}$/.test(String(to).replace(/\D/g, ''))) return;
    const activePhoneId = PHONE_ID;
    const token = API_TOKEN;
    if (!activePhoneId) {
        throw new Error("Missing required environment variable: WHATSAPP_PHONE_ID or PHONE_NUMBER_ID");
    }
    if (!token) {
        throw new Error("Missing required environment variable: WHATSAPP_API_TOKEN or META_ACCESS_TOKEN");
    }

    try {
        const res = await fetch(`https://graph.facebook.com/v21.0/${activePhoneId}/messages`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                messaging_product: "whatsapp",
                to,
                type: "text",
                text: { body: text }
            })
        });

        if (!res.ok) {
            const errBody = await res.text();
            console.error(`❌ Meta WhatsApp API Error (${res.status}):`, errBody);
            throw new Error(`Meta WhatsApp API (${res.status}): ${errBody}`);
        } else {
            console.log(`✅ Daily summary WhatsApp message delivered to ${to}`);
        }
    } catch (err: any) {
        console.error("❌ Network error sending daily summary WhatsApp message:", err.message);
        throw err;
    }
}

export async function runDailySummaryForUser(userPhone: string, options?: { force?: boolean }): Promise<{
    success: boolean;
    reason?: string;
    totalSpent?: number;
    completedCount?: number;
    pendingCount?: number;
    rolledOverCount?: number;
    summaryText?: string;
}> {
    const digits = String(userPhone || '').replace(/\D/g, '');
    const targetPhone = digits.length === 10 ? `91${digits}` : digits;

    if (!targetPhone) {
        return { success: false, reason: 'Invalid phone number' };
    }

    const { hours, minutes, todayKey, formattedToday } = getKolkataDateInfo();

    // 1. Check user preferences (independent toggles for Summary and Auto-Push)
    const prefSnap = await db.collection('planner_settings').doc(`preferences_${targetPhone}`).get().catch(() => null);
    const sessionSnap = await db.collection('user_sessions').doc(targetPhone).get().catch(() => null);
    
    const prefData = prefSnap?.exists ? prefSnap.data() : null;
    const sessionData = sessionSnap?.exists ? sessionSnap.data() : null;

    // Off unless turned on, as the app's switches show them
    const isSummaryEnabled = (prefData?.dailySummaryEnabled ?? sessionData?.dailySummaryEnabled) === true;
    const isAutoPushEnabled = (prefData?.autoPushEnabled ?? sessionData?.autoPushEnabled) === true;

    // If daily summary is disabled by user and not forced (card bill reminders the user asked for still go out):
    if (!isSummaryEnabled && !options?.force) {
        await sendBillRemindersOnly(targetPhone, todayKey, sessionData);
        console.log(`⏭️ Skipped for ${targetPhone}: daily summary is disabled by user.`);
        return { success: false, reason: 'Daily summary disabled by user' };
    }

    // 2. Check scheduled time and already-delivered condition
    if (!options?.force && sessionData?.lastDailySummaryDate === todayKey) {
        console.log(`⏭️ Daily summary skipped for ${targetPhone}: already delivered today (${todayKey}).`);
        return {
            success: false,
            reason: 'Already delivered today'
        };
    }

    const userTargetTime = prefData?.dailySummaryTime || sessionData?.dailySummaryTime || '22:00';
    if (!options?.force) {
        const [targetH, targetM] = userTargetTime.split(':').map((v: string) => parseInt(v, 10) || 0);
        const targetMinutes = targetH * 60 + targetM;
        const curMinutes = hours * 60 + minutes;

        if (curMinutes < targetMinutes) {
            const pad = (n: number) => String(n).padStart(2, '0');
            console.log(`⏳ Daily summary for ${targetPhone} scheduled for ${userTargetTime}, current Kolkata time is ${pad(hours)}:${pad(minutes)}. Skipping.`);
            return {
                success: false,
                reason: `Scheduled for ${userTargetTime} (current time: ${pad(hours)}:${pad(minutes)})`
            };
        }
    }

    // 3. Fetch user's items for today's summary
    const variants = getPhoneVariants(targetPhone);
    const snapshot = await db.collection('planner_items')
        .where('ownerId', 'in', variants.length > 0 ? variants : [targetPhone])
        .get();

    const items: any[] = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));

    // 4. Filter today's expenses
    const todayExpenses = items.filter((i: any) => 
        (i.type === 'expense') && i.excluded !== true &&
        (i.date === todayKey)
    );

    const totalSpent = todayExpenses.reduce((sum: number, e: any) => sum + Math.max(0, (parseFloat(e.amount) || 0) - (Number(e.refunded) || 0)), 0);

    // 5. Filter today's tasks (READ-ONLY: NEVER MUTATE OR ADVANCE DUE DATES DURING SUMMARY)
    const todayTasks = items.filter((i: any) => 
        (i.type === 'task') && 
        (i.dueDate === todayKey || (!i.dueDate && i.date === todayKey))
    );

    const completedTasks = todayTasks.filter((t: any) => t.done);
    const incompleteTasks = todayTasks.filter((t: any) => !t.done);

    // 6. COMPOSE THE WHATSAPP WRAP-UP MESSAGE
    const lines: string[] = [];
    lines.push(`🌙 *Align Daily Wrap-Up — ${formattedToday}*\n`);

    // Section A: Financial Wrap-up
    if (todayExpenses.length > 0) {
        lines.push(`💰 *Total Spent Today:* ₹${totalSpent.toLocaleString('en-IN')}`);
        todayExpenses.slice(0, 5).forEach((e: any) => {
            const cat = e.category || '#General';
            lines.push(`  • ${e.title}: ₹${e.amount} (${cat})`);
        });
        if (todayExpenses.length > 5) {
            lines.push(`  _...and ${todayExpenses.length - 5} more expense(s)_`);
        }
    } else {
        lines.push(`💰 *Today's Spending:* ₹0 (No expenses recorded)`);
    }

    lines.push(''); // blank line

    // Section B: Completed Tasks
    if (completedTasks.length > 0) {
        lines.push(`✅ *Completed Tasks (${completedTasks.length}):*`);
        completedTasks.forEach((t: any) => {
            lines.push(`  ✓ ${t.title}`);
        });
    } else if (todayTasks.length > 0 && incompleteTasks.length === todayTasks.length) {
        lines.push(`✅ *Completed Tasks:* 0 of ${todayTasks.length} tasks completed today.`);
    } else {
        lines.push(`✅ *Completed Tasks:* No tasks were scheduled for today.`);
    }

    lines.push(''); // blank line

    // Section C: Pending Tasks (Remains on today's agenda; auto-push occurs at 12:00 AM midnight independently)
    if (incompleteTasks.length > 0) {
        lines.push(`⏳ *Pending Tasks (${incompleteTasks.length}):*`);
        incompleteTasks.forEach((t: any) => {
            const timeTag = (t.dueTime || t.reminderTime) ? ` (${t.dueTime || t.reminderTime})` : '';
            lines.push(`  • *${t.title || 'Untitled Task'}*${timeTag}`);
        });
        if (isAutoPushEnabled) {
            lines.push(`\n_Note: Auto-push is ON. Incomplete tasks will move to tomorrow at 12:00 AM midnight._`);
        } else {
            lines.push(`\n_Note: Auto-push is OFF. Incomplete tasks will stay on today's agenda._`);
        }
    } else if (todayTasks.length > 0 && completedTasks.length === todayTasks.length) {
        lines.push(`🎉 *Fantastic! All scheduled tasks for today were completed!*`);
    } else {
        lines.push(`✨ *No pending tasks for today.*`);
    }

    // Section C2: statements Align found in the last day
    const link = (await db.collection('gmail_links').doc(targetPhone).get().catch(() => null))?.data();
    const fresh = Object.entries((link?.statementStatus || {}) as Record<string, StatementState>).filter(([, s]) => (s.foundAt || 0) > Date.now() - 86400000);
    if (fresh.length) {
        lines.push('');
        lines.push(`📄 *New statements:*`);
        for (const [slot, s] of fresh) lines.push(`  • ${statementLine(bankNameById(slot.replace(/__card$/, '')), slot, s)}`);
    }

    // Section D: Card bills with what's owed now (only cards with reminders on)
    const billLines = cardReminderLines(await cardSummaries(targetPhone).catch(() => []));
    if (billLines.length) {
        lines.push('');
        lines.push(`💳 *Card bills:*`);
        lines.push(...billLines);
    }

    lines.push(`\n✨ Rest well! Your agenda is set for tomorrow.`);

    const summaryMessage = lines.join('\n');

    // 7. Deliver to user via WhatsApp. The day is claimed first: two schedulers call this, and it must go out once.
    const sessionRef = db.collection('user_sessions').doc(targetPhone);
    const claimed = options?.force || await db.runTransaction(async (t) => {
        if ((await t.get(sessionRef)).data()?.lastDailySummaryDate === todayKey) return false;
        t.set(sessionRef, { lastDailySummaryDate: todayKey }, { merge: true });
        return true;
    });
    if (!claimed) return { success: false, reason: 'Already delivered today' };
    try {
        await sendWhatsAppTextMessage(targetPhone, summaryMessage);
    } catch (e) {
        // Not delivered: tried again at the next check
        if (!options?.force) await sessionRef.set({ lastDailySummaryDate: null }, { merge: true });
        throw e;
    }

    // 8. Update session record
    await db.collection('user_sessions').doc(targetPhone).set({
        lastDailySummaryDate: todayKey,
        lastDailySummaryRunAt: new Date().toISOString()
    }, { merge: true });

    return {
        success: true,
        totalSpent,
        completedCount: completedTasks.length,
        pendingCount: incompleteTasks.length,
        summaryText: summaryMessage
    };
}

/** Failed sends are tried again for this long after the chosen time, not all evening. */
const SUMMARY_WINDOW_MIN = 120;

/**
 * Daily summaries that are due now, at the time each person chose. Called every 15 minutes (from /api/gmail/sync-all);
 * the nightly cron alone ran once at 10 pm, so any other time was ignored.
 */
export async function runDueSummaries(deadline: number): Promise<{ sent: number }> {
    const { hours, minutes, todayKey } = getKolkataDateInfo();
    const nowMin = hours * 60 + minutes;
    const [prefs, sessions] = await Promise.all([
        db.collection('planner_settings').where('dailySummaryEnabled', '==', true).get(),
        db.collection('user_sessions').where('dailySummaryEnabled', '==', true).get(),
    ]);
    const phones = new Set([
        ...prefs.docs.filter((d) => d.id.startsWith('preferences_')).map((d) => d.id.slice('preferences_'.length)),
        ...sessions.docs.map((d) => d.id),
    ].filter((p) => /^\d{11,15}$/.test(p) && !isStandIn(p)));
    let sent = 0;
    for (const phone of phones) {
        if (Date.now() > deadline) break;
        const [pref, sess] = [prefs.docs.find((d) => d.id === `preferences_${phone}`)?.data(), sessions.docs.find((d) => d.id === phone)?.data()];
        const [h, m] = String(pref?.dailySummaryTime || sess?.dailySummaryTime || '22:00').split(':').map((v) => parseInt(v, 10) || 0);
        const late = nowMin - (h * 60 + m);
        if (late < 0 || late > SUMMARY_WINDOW_MIN || sess?.lastDailySummaryDate === todayKey) continue;
        try {
            if ((await runDailySummaryForUser(phone)).success) sent++;
        } catch (e) {
            console.warn('Daily summary not sent to one person:', (e as Error).message.slice(0, 160));
        }
    }
    return { sent };
}

/** Nightly card-bill reminder for someone who turned the daily summary off, once a day. */
async function sendBillRemindersOnly(targetPhone: string, todayKey: string, sessionData: any) {
    if (sessionData?.lastBillReminderDate === todayKey) return;
    const lines = cardReminderLines(await cardSummaries(targetPhone).catch(() => []));
    if (!lines.length) return;
    await sendWhatsAppTextMessage(targetPhone, [`💳 *Card bill reminder*`, ...lines, `\n_Turn these off in Align → Settings → Gmail._`].join('\n'));
    await db.collection('user_sessions').doc(targetPhone).set({ lastBillReminderDate: todayKey }, { merge: true });
}
