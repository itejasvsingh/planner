import { parseAnnouncement } from '../../../lib/announcementParse';
import { looksLikeBuy, parseBuyText } from '../../../lib/buyText';
import { freshSession } from '../../../lib/botSession';
import { sameTask } from '../../../lib/taskMatch';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { NextResponse, after } from 'next/server';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { db } from '../../../lib/firebase';
import { isLoginRequest, replyWithLoginCode } from '../../../lib/phoneAuth';
import { runDailySummaryForUser } from '../../../lib/dailySummary';

export const dynamic = 'force-dynamic';

const API_TOKEN = process.env.WHATSAPP_API_TOKEN || process.env.META_ACCESS_TOKEN;
if (!API_TOKEN) {
  console.error("FATAL: WHATSAPP_API_TOKEN or META_ACCESS_TOKEN env var is not set");
}
// No built-in fallback: an old default leaked in git history
const VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN || process.env.META_VERIFY_TOKEN || '';
if (!VERIFY_TOKEN) {
  console.error("FATAL: WHATSAPP_VERIFY_TOKEN env var is not set");
}
const PHONE_ID = process.env.WHATSAPP_PHONE_ID || process.env.PHONE_NUMBER_ID;
if (!PHONE_ID) {
  console.error("FATAL: WHATSAPP_PHONE_ID or PHONE_NUMBER_ID env var is not set");
}

// ==========================================
// 1. WEBHOOK VERIFICATION (Required by Meta)
// ==========================================
export async function GET(req: Request) {
    const { searchParams } = new URL(req.url);
    const mode = searchParams.get('hub.mode');
    const token = searchParams.get('hub.verify_token');
    const challenge = searchParams.get('hub.challenge');

    if (!VERIFY_TOKEN) {
        console.error('❌ Webhook GET error: WHATSAPP_VERIFY_TOKEN is not configured');
        return new Response('Webhook verification not configured', { status: 500 });
    }

    if (mode === 'subscribe' && token === VERIFY_TOKEN && challenge) {
        console.log('✅ Webhook verified successfully! Token matched.');
        return new Response(challenge, { 
            status: 200, 
            headers: { 'Content-Type': 'text/plain' } 
        });
    }

    return new Response('Invalid token', { status: 403 });
}

// ==========================================
// 2. INCOMING MESSAGE HANDLER
// ==========================================
export async function POST(req: Request) {
    try {
        // Only Meta can post here: check the signature it makes with the app secret over the raw body.
        // Enforced once WHATSAPP_APP_SECRET (Meta app → Settings → Basic → App secret) is set in Vercel.
        const raw = await req.text();
        const appSecret = (process.env.WHATSAPP_APP_SECRET || '').trim();
        if (appSecret) {
            const given = (req.headers.get('x-hub-signature-256') || '').replace(/^sha256=/, '');
            const expected = createHmac('sha256', appSecret).update(raw).digest('hex');
            const ok = given.length === expected.length && timingSafeEqual(Buffer.from(given, 'hex'), Buffer.from(expected, 'hex'));
            if (!ok) return NextResponse.json({ error: 'Bad signature' }, { status: 401 });
        } else {
            console.warn('WHATSAPP_APP_SECRET is not set: WhatsApp webhook posts are not verified');
        }
        let body: any;
        try { body = JSON.parse(raw); } catch { return NextResponse.json({ error: 'Bad request' }, { status: 400 }); }

        // Ensure this is a WhatsApp status update/message
        if (body.object !== 'whatsapp_business_account') {
            return NextResponse.json({ status: 'ignored' }, { status: 404 });
        }

        const entry = body.entry?.[0];
        const changes = entry?.changes?.[0]?.value;
        const message = changes?.messages?.[0];

        // If it's a valid message (not just a read receipt)
        if (message) {
            const senderPhone = message.from; // e.g., "918130595547"

        
        const messageId = message.id;
        const msgTimestamp = parseInt(message.timestamp || '0', 10);
        const currentTimestamp = Math.floor(Date.now() / 1000);
        
        // Ignore messages older than 5 minutes (300 seconds) to flush Meta's retry backlog
        if (msgTimestamp > 0 && currentTimestamp - msgTimestamp > 300) {
            console.log('⏳ Ignored old message from Meta retry backlog:', messageId);
            return NextResponse.json({ status: 'ignored_old' }, { status: 200 });
        }

        if (messageId) {

            const dedupRef = db.collection('webhook_processed').doc(messageId);
            const dedupSnap = await dedupRef.get();
            if (dedupSnap.exists) {
                console.log('🔄 Ignored duplicate webhook message ID:', messageId);
                return NextResponse.json({ status: 'duplicate' }, { status: 200 });
            }
            // Mark as processing immediately to prevent race conditions from aggressive retries
            await dedupRef.set({ processedAt: new Date().toISOString() });
        }


            after(async () => {
                try {
                    // ROUTE A: Handle Images (Receipts)
                    if (message.type === 'image') {
                        const imageId = message.image.id;
                        console.log(`📸 Image received from ${senderPhone}. ID: ${imageId}`);
                        await processReceiptImage(imageId, senderPhone);
                    } 
                    // ROUTE B: Handle Text
                    else if (message.type === 'text') {
                        const textBody = message.text.body;
                        if (isLoginRequest(textBody)) {
                            // "Login" from the app's "Get code on WhatsApp" button: reply with a sign-in code.
                            await replyWithLoginCode(senderPhone);
                            return;
                        }
                        console.log(`💬 Text from ${senderPhone}: ${textBody}`);
                        await processTextQuery(textBody, senderPhone);
                    }
                    // ROUTE C: Handle Voice Notes / Audio
                    else if (message.type === 'audio') {
                        console.log(`🎙️ Voice note from ${senderPhone}. ID: ${message.audio?.id}`);
                        await processAudioMessage(message, senderPhone);
                    }
                    // ROUTE D: Handle Interactive Button Replies
                    else if (message.type === 'interactive') {
                        const interactive = message.interactive;
                        console.log(`🔘 Interactive button tapped from ${senderPhone}`);
                        await processInteractiveMessage(interactive, senderPhone);
                    }
                } catch (procErr) {
                    console.error("❌ Background processing error:", procErr);
                }
            });
        }

        // Meta REQUIRES a 200 OK within 3 seconds, or they will retry and eventually block you
        return NextResponse.json({ status: 'success' }, { status: 200 });

    } catch (error) {
        console.error('Webhook Error:', error);
        return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
    }
}

// ==========================================
// NATURAL DATE PARSER
// ==========================================
function parseNaturalDate(str: string, referenceDateStr: string): string | null {
    if (!str) return null;
    const s = str.trim().toLowerCase();
    const [y, m, d] = referenceDateStr.split('-').map(Number);
    const refDate = new Date(Date.UTC(y, m - 1, d));

    if (s === 'today') return referenceDateStr;
    if (s === 'tomorrow') {
        const next = new Date(refDate.getTime() + 24 * 60 * 60 * 1000);
        return next.toISOString().slice(0, 10);
    }
    if (s === 'yesterday') {
        const prev = new Date(refDate.getTime() - 24 * 60 * 60 * 1000);
        return prev.toISOString().slice(0, 10);
    }

    // Match YYYY-MM-DD
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;

    // Match DD/MM or DD-MM
    const slashMatch = s.match(/^(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{4}))?$/);
    if (slashMatch) {
        const day = parseInt(slashMatch[1], 10);
        const mon = parseInt(slashMatch[2], 10);
        const year = slashMatch[3] ? parseInt(slashMatch[3], 10) : y;
        if (mon >= 1 && mon <= 12 && day >= 1 && day <= 31) {
            return `${year}-${String(mon).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        }
    }

    const months: Record<string, number> = {
        jan: 1, january: 1,
        feb: 2, february: 2,
        mar: 3, march: 3,
        apr: 4, april: 4,
        may: 5,
        jun: 6, june: 6,
        jul: 7, july: 7,
        aug: 8, august: 8,
        sep: 9, sept: 9, september: 9,
        oct: 10, october: 10,
        nov: 11, november: 11,
        dec: 12, december: 12
    };

    // "8 September", "8th September", "September 8", "September 8th", "7th Sep", etc.
    const m1 = s.match(/(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)/i) || s.match(/([a-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?/i);
    if (m1) {
        let dayNum: number;
        let monthName: string;
        if (/^\d/.test(m1[1])) {
            dayNum = parseInt(m1[1], 10);
            monthName = m1[2].toLowerCase();
        } else {
            monthName = m1[1].toLowerCase();
            dayNum = parseInt(m1[2], 10);
        }
        const monthNum = months[monthName] || months[monthName.slice(0, 3)];
        if (monthNum && dayNum >= 1 && dayNum <= 31) {
            return `${y}-${String(monthNum).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
        }
    }

    return null;
}

// ==========================================
// SMART VENDOR AUTO-TAGGING
// ==========================================
function applySmartTags(vendorName: string, aiGuessedCategory?: string): string {
    if (!vendorName) return aiGuessedCategory || '#General';
    const name = vendorName.toLowerCase();

    // 🍔 Dining & Delivery
    if (/(swiggy|zomato|bhatinda xpress|bakingo|domino|pizza|starbucks|mcdonalds)/i.test(name)) {
        return '#Dining';
    }
    
    // ✈️ Transit & Travel
    if (/(irctc|indigo|uber|ola|rapido|redbus|makemytrip)/i.test(name)) {
        return '#Travel';
    }

    // 📚 Academics & Subscriptions (Add your own as needed!)
    if (/(coursera|udemy|spotify|netflix|aws|github)/i.test(name)) {
        return '#Academics'; // or #Subscriptions
    }

    // 📦 E-commerce / General
    if (/(amazon|flipkart|myntra|blinkit|zepto)/i.test(name)) {
        return '#General';
    }

    // Fallback to what the AI guessed if no hardcoded rules match
    return aiGuessedCategory || '#General';
}

// ==========================================
// WHATSAPP OUTBOUND MESSAGE SENDER
// ==========================================
async function sendWhatsAppTextMessage(to: string, text: string) {
    const activePhoneId = PHONE_ID;
    if (!activePhoneId) {
        throw new Error("Missing required environment variable: WHATSAPP_PHONE_ID (or PHONE_NUMBER_ID)");
    }
    const token = API_TOKEN;
    if (!token) {
        throw new Error("Missing required environment variable: WHATSAPP_API_TOKEN (or META_ACCESS_TOKEN)");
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
        } else {
            console.log(`✅ WhatsApp message delivered to ${to}`);
        }
    } catch (err: any) {
        console.error("❌ Network error sending WhatsApp message:", err.message);
        throw err;
    }
}

interface QuickButton {
    id: string;
    title: string; // Meta limit: maximum 20 characters
}

async function sendWhatsAppInteractiveButtons(to: string, bodyText: string, buttons: QuickButton[]) {
    const activePhoneId = PHONE_ID;
    const token = API_TOKEN;
    if (!activePhoneId || !token) {
        throw new Error("Missing required WhatsApp credentials (WHATSAPP_PHONE_ID or WHATSAPP_API_TOKEN)");
    }

    try {
        const payload = {
            messaging_product: "whatsapp",
            to,
            type: "interactive",
            interactive: {
                type: "button",
                body: { text: bodyText },
                action: {
                    buttons: buttons.slice(0, 3).map(btn => ({
                        type: "reply",
                        reply: {
                            id: btn.id,
                            title: btn.title.slice(0, 20)
                        }
                    }))
                }
            }
        };

        const res = await fetch(`https://graph.facebook.com/v21.0/${activePhoneId}/messages`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(payload)
        });

        if (!res.ok) {
            const errBody = await res.text();
            console.warn(`⚠️ Meta Interactive Buttons failed (${res.status}): ${errBody}, falling back to plain text`);
            await sendWhatsAppTextMessage(to, bodyText);
        } else {
            console.log(`✅ WhatsApp interactive buttons delivered to ${to}`);
        }
    } catch (err: any) {
        console.error("❌ Network error sending interactive buttons:", err.message);
        await sendWhatsAppTextMessage(to, bodyText);
    }
}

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

// ==========================================
// GEMINI MULTI-MODEL DISPATCHER WITH WARM CACHE
// ==========================================
let cachedWorkingConfig: { model: string; apiVersion?: string } | null = { model: "gemini-3.5-flash-lite" };

async function generateWithGemini(
    genAI: GoogleGenerativeAI, 
    contents: any,
    config?: { temperature?: number; maxOutputTokens?: number }
) {
    // gemini-2.5 models spend output tokens on hidden thinking, which cut the JSON off; extraction needs none
    const generationConfigFor = (modelName: string) => config ? ({
        temperature: config.temperature ?? 0.1,
        maxOutputTokens: config.maxOutputTokens ?? 1024,
        ...(modelName.startsWith('gemini-2.5') ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
    } as any) : undefined;
    const candidateConfigs: { model: string; apiVersion?: string }[] = [
        { model: "gemini-3.5-flash-lite" },
        { model: "gemini-3.6-flash" },
        { model: "gemini-flash-latest" },
        { model: "gemini-flash-lite-latest" },
    ];

    // Fast-path: Reuse the model that already succeeded in this instance to avoid fallback latency!
    if (cachedWorkingConfig) {
        try {
            const requestOptions = cachedWorkingConfig.apiVersion ? { apiVersion: cachedWorkingConfig.apiVersion } : undefined;
            const model = genAI.getGenerativeModel(
                { 
                    model: cachedWorkingConfig.model,
                    generationConfig: generationConfigFor(cachedWorkingConfig.model)
                }, 
                requestOptions
            );
            return await model.generateContent(contents);
        } catch (err: any) {
            console.warn(`⚠️ Cached model ${cachedWorkingConfig.model} failed (${err?.status || err?.message?.slice(0, 50)}), clearing cache to find working model...`);
            cachedWorkingConfig = null;
        }
    }

    let lastError: any;
    for (const item of candidateConfigs) {
        try {
            const requestOptions = item.apiVersion ? { apiVersion: item.apiVersion } : undefined;
            const model = genAI.getGenerativeModel(
                { 
                    model: item.model,
                    generationConfig: generationConfigFor(item.model)
                }, 
                requestOptions
            );
            const result = await model.generateContent(contents);
            // Cache successful model so all subsequent turns execute with 0 fallback latency!
            cachedWorkingConfig = item;
            console.log(`⚡ Cached working Gemini model: ${item.model}`);
            return result;
        } catch (err: any) {
            lastError = err;
            if (err?.message?.includes("API_KEY_INVALID") || err?.message?.includes("API key not valid") || err?.status === 400) {
                console.warn("⚠️ Invalid Gemini API key, skipping multi-model retry to use heuristics immediately");
                throw err;
            }
            const isFallbackError = 
                err?.status === 404 || 
                err?.status === 429 || 
                err?.status === 503 ||
                err?.message?.includes("404") || 
                err?.message?.includes("429") || 
                err?.message?.includes("quota") || 
                err?.message?.includes("Too Many Requests");

            if (isFallbackError) {
                console.warn(`⚠️ Model ${item.model} (${item.apiVersion || 'default'}) returned status ${err?.status || 'error'} (${err?.message?.slice(0, 60)}), attempting fallback...`);
                continue;
            }
            throw err;
        }
    }
    throw lastError;
}

// ==========================================
// 3. META API MEDIA DOWNLOADER & AI PARSER
// ==========================================
async function processReceiptImage(imageId: string, senderPhone: string) {
    if (!API_TOKEN) throw new Error("Missing Meta API Token");
    const GEMINI_API_KEY = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.GOOGLE_GENAI_API_KEY;
    if (!GEMINI_API_KEY) throw new Error("Missing Gemini API Token (GEMINI_API_KEY or GOOGLE_API_KEY)");

    try {
        // 1. Ask Meta for the secure download URL
        const metaUrlReq = await fetch(`https://graph.facebook.com/v21.0/${imageId}`, {
            method: 'GET',
            headers: { 'Authorization': `Bearer ${API_TOKEN}` }
        });
        
        if (!metaUrlReq.ok) throw new Error("Failed to get image URL from Meta");
        const { url: downloadUrl } = await metaUrlReq.json();

        // 2. Download the actual image binary data using that URL
        const imageReq = await fetch(downloadUrl, {
            method: 'GET',
            headers: { 'Authorization': `Bearer ${API_TOKEN}` }
        });

        if (!imageReq.ok) throw new Error("Failed to download image binary");
        
        // 3. Convert the image to Base64 for Gemini
        const arrayBuffer = await imageReq.arrayBuffer();
        const imageBuffer = Buffer.from(arrayBuffer);
        const base64Image = imageBuffer.toString('base64');
        const mimeType = (imageReq.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();

        console.log("✅ Image downloaded! Analyzing with Gemini...");

        // 4. Send to Gemini: handle both receipts/expenses and schedule/timetable/event-list images
        const genAI = new GoogleGenerativeAI(GEMINI_API_KEY);
        const { now, today } = getKolkataDate();

        const prompt = `You are an assistant for a personal planner & expense tracker. Today is ${today}.
Analyze this image. It may be EITHER:
1. A receipt/bill/payment screenshot -> extract ONE expense.
2. A schedule, timetable, calendar, or event table (e.g. exam/placement drive dates, meetings, appointments) -> extract ALL rows/events as tasks.

Respond ONLY with a valid, raw JSON object (no markdown, no backticks):
- For a receipt/expense:
  {"kind":"expense","title":"Vendor Name","amount":125.50,"category":"Food & Dining"}
  Category must be one of: Food & Dining, Groceries, Transport, Shopping, Bills & Recharge, Home & Help, Health, Education, Entertainment, Gifts, Other.
- For a schedule/event list/table:
  {"kind":"schedule","tasks":[{"title":"Event name (include status like Confirmed/Tentative if shown)","dueDate":"YYYY-MM-DD","dueTime":null}]}
  Convert dates like DD-MM-YYYY or DD/MM/YYYY strictly to YYYY-MM-DD. Include every row.`;

        const imagePart = {
            inlineData: {
                data: base64Image,
                mimeType: mimeType.startsWith('image/') ? mimeType : 'image/jpeg'
            }
        };

        const result = await generateWithGemini(genAI, [prompt, imagePart], { temperature: 0.0, maxOutputTokens: 2048 });
        const responseText = result.response.text();

        let extractedData: any = null;
        try {
            const match = responseText.match(/\{[\s\S]*\}/);
            if (match) extractedData = JSON.parse(match[0]);
        } catch {
            extractedData = null;
        }

        if (extractedData?.kind === 'schedule' && Array.isArray(extractedData.tasks) && extractedData.tasks.length > 0) {
            const taskItems = extractedData.tasks
                .filter((t: any) => t && t.title)
                .map((t: any) => ({
                    type: 'task',
                    title: String(t.title).trim(),
                    dueDate: (() => {
                        const s = String(t.dueDate || '').trim();
                        if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
                        const m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
                        return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : today;
                    })(),
                    dueTime: t.dueTime || null,
                    category: '#General',
                }));

            if (taskItems.length > 0) {
                const saved = await persistExtractedItems(taskItems, senderPhone, today, now);
                if (saved) {
                    await Promise.all([
                        Promise.all(saved.savePromises),
                        sendWhatsAppTextMessage(senderPhone, saved.confirmationText)
                    ]);
                    await updateSession(senderPhone, {
                        lastUserMessage: '[schedule image]',
                        lastBotMessage: saved.confirmationText,
                        lastDocId: saved.lastDocId,
                        lastDocIds: saved.lastDocIds,
                        lastItem: saved.lastItem,
                    });
                    return;
                }
            }
        }

        if (!extractedData || !extractedData.amount || isNaN(parseFloat(extractedData.amount))) {
            await sendWhatsAppTextMessage(
                senderPhone,
                "⚠️ Couldn't detect an expense or schedule from this image. Please send a clearer picture or type it out."
            );
            return;
        }

        // 🔒 Apply the Smart Guardrails here!
        const finalCategory = applySmartTags(extractedData.title, extractedData.category);

        const newItem = {
            ownerId: senderPhone,
            type: 'expense',
            title: extractedData.title || 'Unknown Expense',
            amount: parseFloat(extractedData.amount) || 0,
            date: today,
            category: finalCategory,
            tags: [finalCategory],
            splits: [],
            createdAt: now.toISOString()
        };

        await Promise.all([
            db.collection('planner_items').add(newItem).then(() => {
                console.log(`✅ Saved to Firebase: ${newItem.title} for ₹${newItem.amount}`);
            }),
            sendWhatsAppTextMessage(senderPhone, `✅ Logged ₹${newItem.amount} for ${newItem.title} under ${finalCategory}.`)
        ]);
    } catch (err: any) {
        console.error("❌ processReceiptImage error:", err);
        await sendWhatsAppTextMessage(senderPhone, "⚠️ Couldn't read that receipt clearly. Please try a clearer photo or text the expense.");
    }
}
// ==========================================
// 4. NATURAL LANGUAGE TEXT, REMINDER & QUERY HANDLER
// ==========================================

function getKolkataDate() {
    const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
    const pad = (n: number) => String(n).padStart(2, '0');
    const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const currentTime = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
    const currentDayName = now.toLocaleDateString('en-US', { weekday: 'long' });
    return { now, today, currentTime, currentDayName };
}

function normalizeTime(timeStr?: string | null): string | null {
    if (!timeStr) return null;
    let s = timeStr.trim().replace(/\s*hrs\.?$/i, ''); // Strip "hrs" or "hrs."
    s = s.replace(/(\d{1,2})\.(\d{2})/, '$1:$2'); // Replace "08.00" -> "08:00"

    // 24-hour format: "08:00" or "8:00"
    const match24 = s.match(/^(\d{1,2}):(\d{2})$/);
    if (match24) {
        return `${match24[1].padStart(2, '0')}:${match24[2]}`;
    }
    // 12-hour AM/PM with minutes: "8:00 AM", "08:00 PM"
    const match12 = s.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
    if (match12) {
        let h = parseInt(match12[1], 10);
        const m = match12[2];
        const mer = match12[3].toUpperCase();
        if (mer === 'AM' && h === 12) h = 0;
        if (mer === 'PM' && h !== 12) h += 12;
        return `${String(h).padStart(2, '0')}:${m}`;
    }
    // Simple 12-hour without minutes: "8 AM", "5pm"
    const matchSimple = s.match(/^(\d{1,2})\s*(AM|PM)$/i);
    if (matchSimple) {
        let h = parseInt(matchSimple[1], 10);
        const mer = matchSimple[2].toUpperCase();
        if (mer === 'AM' && h === 12) h = 0;
        if (mer === 'PM' && h !== 12) h += 12;
        return `${String(h).padStart(2, '0')}:00`;
    }
    return s;
}

function formatFriendlyDate(dateStr: string, timeStr?: string | null): string {
    try {
        const [y, m, d] = dateStr.split('-').map(Number);
        const targetDate = new Date(y, m - 1, d);
        const dayName = targetDate.toLocaleDateString('en-US', { weekday: 'short' });
        const monthName = targetDate.toLocaleDateString('en-US', { month: 'short' });
        const base = `${dayName}, ${d} ${monthName} ${y}`;
        if (timeStr) {
            return `${base} at ${timeStr} hrs`;
        }
        return base;
    } catch {
        return timeStr ? `${dateStr} at ${timeStr} hrs` : dateStr;
    }
}

async function updateSession(senderPhone: string, data: {
    lastUserMessage?: string;
    lastBotMessage?: string;
    lastDocId?: string | null;
    lastDocIds?: string[];
    lastItem?: any;
    pendingProposal?: any;
}) {
    try {
        await db.collection('user_sessions').doc(senderPhone).set({
            ...data,
            updatedAt: new Date().toISOString()
        }, { merge: true });
    } catch (err) {
        console.warn("⚠️ Failed to update user session:", err);
    }
}

// ==========================================
// NVIDIA NIM PRIMARY LLM WITH GEMINI-3.5-FLASH-LITE FALLBACK
// ==========================================
const NVIDIA_MODEL = 'nvidia/nemotron-3.5-lightning-30b-a3b';
const NVIDIA_URL = 'https://integrate.api.nvidia.com/v1/chat/completions';
const GEMINI_LITE_MODEL = 'gemini-3.5-flash-lite';

async function callNvidiaNim(messages: { role: string; content: string }[]): Promise<string> {
    const apiKey = process.env.NVIDIA_API_KEY;
    if (!apiKey) throw new Error('NVIDIA_API_KEY is not set');
    const res = await fetch(NVIDIA_URL, {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            model: NVIDIA_MODEL,
            messages,
            temperature: 0.2,
            max_tokens: 1024,
            stream: false,
            response_format: { type: 'json_object' },
            chat_template_kwargs: { enable_thinking: false },
        }),
        signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        throw new Error(`NVIDIA NIM ${res.status}: ${errBody.slice(0, 200)}`);
    }
    const data = await res.json();
    return String(data.choices?.[0]?.message?.content || '');
}

/**
 * Extract a raw JSON object from a model's reply.
 * Strips <think>...</think> blocks and markdown code fences, then grabs the first { ... }.
 */
function extractJsonBlock(text: string): string | null {
    let cleaned = text
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .replace(/```(?:json)?\s*\n([\s\S]*?)\n```/gi, '$1')
        .replace(/```([\s\S]*?)```/gi, '$1');
    const match = cleaned.match(/\{[\s\S]*\}/);
    return match ? match[0] : null;
}

/**
 * Single LLM call for the WhatsApp text pipeline.
 * Primary: NVIDIA NIM (nemotron-3.5-lightning-30b-a3b), 10s timeout.
 * Fallback: gemini-3.5-flash-lite (never gemini-3.6-flash by default).
 * Returns { text, provider, aiMs } or null when every provider fails.
 */
async function generateChat(
    messages: { role: string; content: string }[],
    opts?: { temperature?: number; maxOutputTokens?: number }
): Promise<{ text: string; provider: string; aiMs: number } | null> {
    const t0 = Date.now();
    if (process.env.NVIDIA_API_KEY) {
        try {
            const text = await callNvidiaNim(messages);
            if (text) {
                return { text, provider: NVIDIA_MODEL, aiMs: Date.now() - t0 };
            }
        } catch (err) {
            console.warn('⚠️ NVIDIA NIM failed, falling back to gemini-3.5-flash-lite:', (err as Error)?.message?.slice(0, 200));
        }
    }
    try {
        const GEMINI_API_KEY = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.GOOGLE_GENAI_API_KEY;
        if (!GEMINI_API_KEY) throw new Error('No Gemini API key for fallback');
        const genAI = new GoogleGenerativeAI(GEMINI_API_KEY);
        const model = genAI.getGenerativeModel({
            model: GEMINI_LITE_MODEL,
            generationConfig: {
                temperature: opts?.temperature ?? 0.2,
                maxOutputTokens: opts?.maxOutputTokens ?? 1024,
            },
        });
        const contents = messages.map((m) => m.content).join('\n\n');
        const result = await model.generateContent(contents);
        const text = String(result.response.text() || '').trim();
        return { text, provider: GEMINI_LITE_MODEL, aiMs: Date.now() - t0 };
    } catch (err) {
        console.warn('⚠️ Gemini-3.5-flash-lite fallback failed:', (err as Error)?.message?.slice(0, 200));
        return null;
    }
}

/**
 * Capped Firestore context: open tasks + last 30 days of expenses/income.
 * Never loads the full planner_items collection.
 */
async function fetchCappedContext(senderPhone: string, today: string) {
    const t0 = Date.now();
    const variants = getPhoneVariants(senderPhone);
    const variantsOrPhone = variants.length > 0 ? variants : [senderPhone];
    const [taskSnap, financeSnap] = await Promise.all([
        db.collection('planner_items')
            .where('ownerId', 'in', variantsOrPhone)
            .where('type', '==', 'task')
            .get(),
        db.collection('planner_items')
            .where('ownerId', 'in', variantsOrPhone)
            .where('type', 'in', ['expense', 'income'])
            .get(),
    ]);
    const taskDocs = taskSnap.docs.map((d) => d.data());
    const financeDocs = financeSnap.docs.map((d) => d.data());
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    const thirtyDaysAgoStr = thirtyDaysAgo.toISOString().slice(0, 10);
    const pendingTasks = taskDocs
        .filter((i: any) => i.type === 'task' && i.done !== true)
        .slice(0, 20)
        .map((i: any) => ({
            title: i.title,
            dueDate: i.dueDate,
            dueTime: i.dueTime || i.reminderTime,
            category: i.category,
        }));
    const monthlyFinances = financeDocs
        .filter((i: any) => i.date && i.date >= thirtyDaysAgoStr)
        .slice(0, 50)
        .map((i: any) => ({
            type: i.type,
            title: i.title,
            amount: i.amount,
            date: i.date,
            category: i.category,
        }));
    console.log(`⏱ contextMs=${Date.now() - t0} (tasks=${pendingTasks.length}, finances=${monthlyFinances.length})`);
    return { pendingTasks, monthlyFinances };
}

/**
 * Transcribe a WhatsApp voice note binary buffer.
 * Primary: Groq whisper-large-v3-turbo via FormData (when GROQ_API_KEY is set).
 * Fallback: gemini-3.5-flash-lite with inline base64 audio.
 * Returns the transcript, or '' when transcription fails.
 */
async function transcribeWhatsAppAudio(buffer: Buffer, mimeType: string): Promise<string> {
    const t0 = Date.now();
    const cleanMime = mimeType.split(';')[0].trim() || 'audio/ogg';
    const GROQ_KEY = process.env.GROQ_API_KEY;
    if (GROQ_KEY) {
        try {
            const form = new FormData();
            form.set('file', new Blob([new Uint8Array(buffer)], { type: cleanMime }), 'voice.ogg');
            form.set('model', 'whisper-large-v3-turbo');
            const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
                method: 'POST',
                headers: { 'Authorization': `Bearer ${GROQ_KEY}` },
                body: form,
                signal: AbortSignal.timeout(10000),
            });
            if (!res.ok) throw new Error(`Groq ${res.status}`);
            const data = await res.json();
            const transcript = String(data?.text || '').trim();
            console.log(`⏱ transcribeMs=${Date.now() - t0} provider=groq/whisper-large-v3-turbo bytes=${buffer.byteLength}`);
            return transcript;
        } catch (err) {
            console.warn('⚠️ Groq transcription failed, falling back to gemini-3.5-flash-lite:', (err as Error)?.message?.slice(0, 200));
        }
    }
    try {
        const GEMINI_API_KEY = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.GOOGLE_GENAI_API_KEY;
        if (!GEMINI_API_KEY) throw new Error('No Gemini API key for transcription fallback');
        const genAI = new GoogleGenerativeAI(GEMINI_API_KEY);
        const model = genAI.getGenerativeModel({
            model: GEMINI_LITE_MODEL,
            generationConfig: { temperature: 0.0, maxOutputTokens: 2048 },
        });
        const result = await model.generateContent([
            'Transcribe this audio exactly as spoken. Return ONLY the transcript text, no quotes, no explanation, no markdown.',
            { inlineData: { data: buffer.toString('base64'), mimeType: cleanMime } },
        ]);
        const transcript = String(result.response.text() || '').trim();
        console.log(`⏱ transcribeMs=${Date.now() - t0} provider=gemini-3.5-flash-lite bytes=${buffer.byteLength}`);
        return transcript;
    } catch (err) {
        console.log(`⏱ transcribeMs=${Date.now() - t0} provider=failed`);
        return '';
    }
}

// ==========================================
// GENERALIZED ITEM PERSISTENCE ENGINE
// Saves extracted tasks, reminders, and expenses directly to Firestore
// ==========================================
async function persistExtractedItems(
    rawItems: any[], 
    senderPhone: string, 
    today: string, 
    now: Date
): Promise<{ 
    confirmationText: string; 
    lastDocId: string | null;
    lastDocIds: string[];
    lastItem: any; 
    hasTask: boolean;
    savePromises: Promise<any>[];
} | null> {
    const confirmationLines: string[] = [];
    const savePromises: Promise<any>[] = [];
    let lastSavedDocId: string | null = null;
    const savedDocIds: string[] = [];
    let lastSavedItem: any = null;
    let hasTask = false;

    for (const item of rawItems) {
        // --- 1. EXPENSE ---
        if (item.type === 'expense' || item.intent === 'EXPENSE') {
            const rawAmount = String(item.amount || '').replace(/,/g, '');
            const amount = parseFloat(rawAmount);
            if (!isNaN(amount) && amount > 0) {
                const finalCategory = applySmartTags(item.title, item.category);
                const expenseItem = {
                    ownerId: senderPhone,
                    type: 'expense',
                    title: item.title || 'Expense',
                    amount: amount,
                    date: item.date || today,
                    category: finalCategory,
                    tags: [finalCategory],
                    splits: [],
                    origin: 'whatsapp',
                    createdAt: now.toISOString()
                };

                const docRef = db.collection('planner_items').doc();
                savePromises.push(
                    docRef.set(expenseItem).then(() => {
                        console.log(`✅ Saved expense to Firebase: ${expenseItem.title} for ₹${expenseItem.amount}`);
                    })
                );
                confirmationLines.push(`✅ Logged ₹${expenseItem.amount} for ${expenseItem.title} under ${finalCategory}.`);
                lastSavedDocId = docRef.id;
                savedDocIds.push(docRef.id);
                lastSavedItem = expenseItem;
            }
        }
        // --- 2. REMINDER / TASK / EVENT ---
        else if (item.type === 'task' || item.intent === 'REMINDER') {
            if (item.title) {
                const dueDate = item.dueDate || today;
                const dueTime = normalizeTime(item.dueTime);
                const category = item.category || '#General';

                const taskItem = {
                    ownerId: senderPhone,
                    type: 'task',
                    title: item.title,
                    dueDate: dueDate,
                    dueTime: dueTime,
                    reminderTime: normalizeTime(item.reminderTime) || dueTime,
                    endTime: null,
                    category: category,
                    tags: [category],
                    priority: 'P2',
                    done: false,
                    subtasks: [],
                    origin: 'whatsapp',
                    createdAt: now.toISOString()
                };

                // The same thing sent again updates the open task already in the planner instead of adding a second
                const onDay = await db.collection('planner_items').where('ownerId', '==', senderPhone).where('dueDate', '==', dueDate).get().catch(() => null);
                const existing = onDay?.docs.find(d => {
                    const x = d.data();
                    return x.type === 'task' && !x.done && sameTask({ title: String(x.title || ''), dueDate: String(x.dueDate) }, { title: taskItem.title, dueDate });
                });
                let docRef;
                if (existing) {
                    docRef = existing.ref;
                    const x = existing.data();
                    const merged = { title: taskItem.title, dueTime: dueTime ?? x.dueTime ?? null, reminderTime: normalizeTime(item.reminderTime) || dueTime || x.reminderTime || null, updatedAt: now.toISOString() };
                    savePromises.push(docRef.update(merged).then(() => {
                        console.log(`🔄 Updated reminder in Firebase: "${merged.title}" on ${dueDate}`);
                    }));
                    Object.assign(taskItem, x, merged);
                } else {
                    docRef = db.collection('planner_items').doc();
                    savePromises.push(
                        docRef.set(taskItem).then(() => {
                            console.log(`✅ Saved reminder to Firebase: "${taskItem.title}" on ${dueDate} ${dueTime || ''}`);
                        })
                    );
                }
                const dateFormatted = formatFriendlyDate(dueDate, taskItem.dueTime as string | null);
                confirmationLines.push(`${existing ? '🔄 Updated reminder' : '⏰ Added reminder'}: *${taskItem.title}*\n📅 *${dateFormatted}*\n🏷️ ${category}`);
                lastSavedDocId = docRef.id;
                savedDocIds.push(docRef.id);
                lastSavedItem = taskItem;
                hasTask = true;
            }
        }
    }

    if (confirmationLines.length > 0) {
        return {
            confirmationText: confirmationLines.join('\n\n'),
            lastDocId: lastSavedDocId,
            lastDocIds: savedDocIds,
            lastItem: lastSavedItem,
            hasTask,
            savePromises
        };
    }
    return null;
}

// ==========================================
// INTERACTIVE BUTTON CLICKS HANDLER
// Processes button taps: 1h before, keep unchanged, tomorrow, done
// ==========================================
async function processInteractiveMessage(interactive: any, senderPhone: string) {
    if (!interactive) return;
    const { now } = getKolkataDate();

    const buttonReply = interactive.button_reply;
    if (!buttonReply) return;

    const buttonId: string = buttonReply.id || '';
    const buttonTitle: string = buttonReply.title || '';
    console.log(`🔘 Button pressed: "${buttonTitle}" (ID: ${buttonId}) by ${senderPhone}`);

    const [action, docId] = buttonId.split('|');
    if (!docId) {
        console.warn(`⚠️ Interactive button missing docId: ${buttonId}`);
        return;
    }

    try {
        const docRef = db.collection('planner_items').doc(docId);
        const docSnap = await docRef.get().catch(() => null);
        const item = docSnap?.exists ? docSnap.data() : null;
        const itemTitle = item?.title || 'your reminder';

        if (action === '1h_before') {
            let alertTime = "";
            if (item?.dueTime) {
                const [h, m] = item.dueTime.split(':').map(Number);
                let targetHour = h - 1;
                if (targetHour < 0) targetHour = 23;
                alertTime = `${String(targetHour).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
            } else {
                const future = new Date(now.getTime() + 60 * 60 * 1000);
                const pad = (n: number) => String(n).padStart(2, '0');
                alertTime = `${pad(future.getHours())}:${pad(future.getMinutes())}`;
            }

            const confirmMsg = `⏰ Done! I'll remind you 1 hour before (*${alertTime} hrs*) for *${itemTitle}*.`;

            await Promise.all([
                docRef.update({ reminderTime: alertTime }),
                sendWhatsAppTextMessage(senderPhone, confirmMsg)
            ]);

            await updateSession(senderPhone, {
                lastUserMessage: buttonTitle,
                lastBotMessage: confirmMsg,
                lastDocId: docId,
                lastItem: item ? { ...item, reminderTime: alertTime } : undefined
            });
            return;
        }

        if (action === 'keep') {
            const confirmMsg = `✅ Locked in! No changes made to *${itemTitle}*.`;
            await sendWhatsAppTextMessage(senderPhone, confirmMsg);
            await updateSession(senderPhone, {
                lastUserMessage: buttonTitle,
                lastBotMessage: confirmMsg,
                lastDocId: docId
            });
            return;
        }

        if (action === 'tomorrow') {
            const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
            const pad = (n: number) => String(n).padStart(2, '0');
            const tomorrowStr = `${tomorrow.getFullYear()}-${pad(tomorrow.getMonth() + 1)}-${pad(tomorrow.getDate())}`;
            const dateFormatted = formatFriendlyDate(tomorrowStr, item?.dueTime);

            const confirmMsg = `📅 Moved to tomorrow (*${dateFormatted}*) for *${itemTitle}*!`;

            await Promise.all([
                docRef.update({ dueDate: tomorrowStr }),
                sendWhatsAppTextMessage(senderPhone, confirmMsg)
            ]);

            await updateSession(senderPhone, {
                lastUserMessage: buttonTitle,
                lastBotMessage: confirmMsg,
                lastDocId: docId,
                lastItem: item ? { ...item, dueDate: tomorrowStr } : undefined
            });
            return;
        }

        if (action === 'done') {
            const confirmMsg = `✅ Marked as done! Completed *${itemTitle}*.`;
            await Promise.all([
                docRef.update({ done: true }),
                sendWhatsAppTextMessage(senderPhone, confirmMsg)
            ]);

            await updateSession(senderPhone, {
                lastUserMessage: buttonTitle,
                lastBotMessage: confirmMsg,
                lastDocId: docId
            });
            return;
        }
    } catch (err: any) {
        console.error("❌ processInteractiveMessage error:", err);
        await sendWhatsAppTextMessage(senderPhone, "⚠️ Couldn't update that reminder. Please try typing your adjustment!");
    }
}

async function handleConversationalQuery(genAI: GoogleGenerativeAI | null, text: string, senderPhone: string, session?: any) {
    const t0 = Date.now();
    console.log(`Intent: QUERY/CONVERSATION -> Fetching context for "${text.slice(0, 50)}" from ${senderPhone}...`);

    const { today, currentDayName } = getKolkataDate();
    const currentMonth = today.substring(0, 7);

    // Cap the Firestore query: open tasks + last 30 days of expenses/income (not the entire collection)
    const variants = getPhoneVariants(senderPhone);
    const variantsOrPhone = variants.length > 0 ? variants : [senderPhone];

    const [taskSnap, financeSnap] = await Promise.all([
        db.collection('planner_items')
            .where('ownerId', 'in', variantsOrPhone)
            .where('type', '==', 'task')
            .get(),
        db.collection('planner_items')
            .where('ownerId', 'in', variantsOrPhone)
            .where('type', 'in', ['expense', 'income'])
            .get(),
    ]);

    const taskDocs = taskSnap.docs.map(d => d.data());
    const financeDocs = financeSnap.docs.map(d => d.data());

    // 30-day cutoff
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    const thirtyDaysAgoStr = thirtyDaysAgo.toISOString().slice(0, 10);

    // Pending tasks (open only)
    const pendingTasks = taskDocs
        .filter((i: any) => i.type === 'task' && i.done !== true)
        .slice(0, 20)
        .map((i: any) => ({
            title: i.title,
            dueDate: i.dueDate,
            dueTime: i.dueTime || i.reminderTime,
            category: i.category
        }));

    // Last 30 days of expenses/income
    const monthlyFinances = financeDocs
        .filter((i: any) => i.date && i.date >= thirtyDaysAgoStr)
        .slice(0, 50)
        .map((i: any) => ({
            type: i.type,
            title: i.title,
            amount: i.amount,
            date: i.date,
            category: i.category
        }));

    const contextMs = Date.now() - t0;
    console.log(`⏱ contextMs=${contextMs} (tasks=${pendingTasks.length}, finances=${monthlyFinances.length})`);

    const answerPrompt = `You are "Align", a friendly, concise, and intelligent personal assistant on WhatsApp.
Today is: ${today} (${currentDayName}).
User's upcoming tasks & reminders: ${JSON.stringify(pendingTasks)}
User's recent financial transactions (last 30 days): ${JSON.stringify(monthlyFinances)}
${session?.lastBotMessage ? `Your previous reply to the user was: "${session.lastBotMessage}"` : ''}

User message: "${text}"

Instructions:
- If the user is affirming (like "yes", "sure") or replying to your previous message: respond contextually to what you previously said.
- If the user asks about their tasks, schedule, agenda, or reminders: answer directly, punchily, and accurately using their task list.
- If the user asks about their expenses, budget, or spending: answer directly, punchily, and accurately using their transaction data.
- If the user sent a casual greeting: greet them warmly and let them know they can log expenses (e.g., "Spent 200 on lunch"), forward assignments/announcements to add reminders, or ask about their schedule.
Keep the response punchy, helpful, and under 3 sentences. Do not mention JSON or technical details.`;

    let finalAnswer = "";
    if (genAI) {
        const replyT0 = Date.now();
        try {
            const answerResult = await generateWithGemini(genAI, answerPrompt, { temperature: 0.2, maxOutputTokens: 1024 });
            finalAnswer = answerResult.response.text().trim();
            console.log(`⏱ replyMs=${Date.now() - replyT0}`);
        } catch (err) {
            console.warn("⚠️ Gemini query answer failed, generating direct summary:", err);
        }
    }

    if (!finalAnswer) {
        if (/task|schedule|agenda|todo|to-do|reminder/i.test(text)) {
            if (pendingTasks.length === 0) {
                finalAnswer = "🎉 You have no pending tasks on your agenda right now! Everything is caught up.";
            } else {
                const list = pendingTasks.slice(0, 5).map((t: any, idx: number) => `${idx + 1}. ${t.title}${t.dueTime ? ` (${t.dueTime})` : ''}`).join('\n');
                finalAnswer = `📋 *Your Upcoming Tasks:*\n${list}\n\nType any message to add more!`;
            }
        } else if (/spent|expense|spending|cost|money|budget|financ/i.test(text)) {
            const total = monthlyFinances.filter((f: any) => f.type === 'expense').reduce((s: number, f: any) => s + (parseFloat(f.amount) || 0), 0);
            finalAnswer = `💰 *Monthly Spending:* You've spent *₹${total}* this month across ${monthlyFinances.length} transactions.`;
        } else {
            finalAnswer = "👋 Hi! I'm Align. You can log expenses (e.g. *\"Spent 200 on lunch\"*), set reminders (e.g. *\"Remind me at 5pm to study\"*), or check your tasks!";
        }
    }

    if (finalAnswer) {
        const sendT0 = Date.now();
        await Promise.all([
            sendWhatsAppTextMessage(senderPhone, finalAnswer),
            updateSession(senderPhone, {
                lastUserMessage: text,
                lastBotMessage: finalAnswer
            })
        ]);
        console.log(`⏱ sendMs=${Date.now() - sendT0} totalMs=${Date.now() - t0}`);
    }
}

function parseHeuristically(text: string, today: string, now: Date) {
    const pad = (n: number) => String(n).padStart(2, '0');
    const lower = text.trim().toLowerCase();

    // 1. Greeting
    if (/^(hi|hello|hey|hola|namaste|good\s+(morning|afternoon|evening)|start|help)$/i.test(lower)) {
        return {
            intent: "CONVERSATION",
            items: [],
            reply: "👋 Hey there! I'm Align, your personal AI planner and financial assistant.\n\nYou can:\n• Log expenses: *\"Spent 250 on lunch\"*\n• Set reminders: *\"Remind me to call John at 5pm\"*\n• Check schedule: *\"What are my tasks today?\"*"
        };
    }

    // 2. Querying tasks or spending
    if (/(what\s+(is|are)\s+my|show\s+my|list\s+my|my\s+tasks|my\s+schedule|today'?s\s+tasks|pending\s+tasks|how\s+much\s+(have\s+i|did\s+i)\s+spent|my\s+spending|my\s+expenses)/i.test(lower)) {
        return {
            intent: "QUERY",
            items: []
        };
    }

    // 2b. A long forwarded announcement with a date: one task with the right day, time and purpose
    if (text.length > 80) {
        const a = parseAnnouncement(text, today);
        if (a.dueDate) {
            return { intent: "INTAKE", items: [{ type: "task", title: a.title, dueDate: a.dueDate, dueTime: a.dueTime, reminderTime: a.reminderTime, category: "#Personal" }] };
        }
    }

    // 3. Expense detection
    const isExpense = /debited|spent|spend|paid|bought|buy|sent|deducted|cost|bill|food|groceries|coffee|lunch|dinner|uber|auto|swiggy|zomato/i.test(lower);
    const isIncome = /salary|credited|received|bonus|earned|deposit/i.test(lower);
    const amountMatch = text.match(/(?:₹|rs\.?|inr|\$)\s*([\d,]+\.?\d*)/i) || text.match(/([\d,]+\.?\d*)\s*(?:INR|Rs|bucks|dollars)/i) || text.match(/\b(\d+)\s*(?:on|for)\b/i);

    if ((isExpense || isIncome || amountMatch) && amountMatch) {
        const amount = parseFloat(amountMatch[1].replace(/,/g, ''));
        const cleanTitle = text
            .replace(/(?:₹|rs\.?|inr|\$)\s*[\d,]+\.?\d*/gi, '')
            .replace(/[\d,]+\.?\d*\s*(?:INR|Rs|bucks|dollars)/gi, '')
            .replace(/debited|spent|paid|bought|buy|for|at/gi, '')
            .trim() || (isExpense ? 'Expense' : 'Income');

        let category = "#General";
        if (/lunch|dinner|food|coffee|tea|burger|pizza|swiggy|zomato|mess|bhurji|cafe/i.test(text)) category = "#Dining";
        else if (/uber|ola|auto|cab|flight|train|metro|petrol|diesel|fuel/i.test(text)) category = "#Travel";
        else if (/grocery|groceries|milk|instamart|blinkit|zepto/i.test(text)) category = "#Shopping";
        else if (/book|exam|college|course|tuition/i.test(text)) category = "#Academics";
        else if (/rent|wifi|electricity|bill|recharge/i.test(text)) category = "#Bills";

        return {
            intent: "INTAKE",
            items: [{
                type: isIncome ? 'income' : 'expense',
                title: cleanTitle.charAt(0).toUpperCase() + cleanTitle.slice(1),
                amount,
                category
            }]
        };
    }

    // 4. Task / Reminder detection
    let targetDate = today;
    if (/tomorrow/i.test(lower)) {
        const tom = new Date(now.getTime() + 24 * 60 * 60 * 1000);
        targetDate = `${tom.getFullYear()}-${pad(tom.getMonth() + 1)}-${pad(tom.getDate())}`;
    }

    const timeMatch = text.match(/(\d{1,2}(?::\d{2})?)\s*(am|pm)/i);
    let dueTime: string | null = null;
    if (timeMatch) {
        let [hStr, mStr] = timeMatch[1].split(':');
        let h = parseInt(hStr, 10);
        const m = mStr ? mStr.padStart(2, '0') : '00';
        if (timeMatch[2].toLowerCase() === 'pm' && h < 12) h += 12;
        if (timeMatch[2].toLowerCase() === 'am' && h === 12) h = 0;
        dueTime = `${pad(h)}:${m}`;
    }

    const cleanTaskTitle = text
        .replace(/remind\s+me\s+(to\s+)?/gi, '')
        .replace(/tomorrow|today|tonight/gi, '')
        .replace(/at\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?/gi, '')
        .trim();

    return {
        intent: "INTAKE",
        items: [{
            type: "task",
            title: cleanTaskTitle ? (cleanTaskTitle.charAt(0).toUpperCase() + cleanTaskTitle.slice(1)) : text,
            dueDate: targetDate,
            dueTime,
            category: "#Personal"
        }]
    };
}

// ==========================================
// GENERALIZED NATURAL LANGUAGE & MULTI-MESSAGE PROCESSOR
// Reads any message format, decides first what it is, and extracts all details
// ==========================================
async function processTextQuery(text: string, senderPhone: string, replyPrefix?: string) {
    const t0 = Date.now();
    const sendReply = (bodyText: string) =>
        sendWhatsAppTextMessage(senderPhone, replyPrefix ? `${replyPrefix}\n\n${bodyText}` : bodyText);
    try {
        const { now, today, currentTime, currentDayName } = getKolkataDate();

        // 1. Fetch short-term session memory for this user
        console.log('Fetching session for', senderPhone);
const sessionRef = db.collection('user_sessions').doc(senderPhone);
        const sessionSnap = await sessionRef.get().catch((err) => { console.error('DB Error:', err); return null; });
console.log('Session fetched:', !!sessionSnap);
        let session = freshSession(sessionSnap?.exists ? sessionSnap.data() : null, Date.now());
        // The item it last logged may have been deleted in the app since: then there's nothing to follow up on
        if (session?.lastDocId) {
            const last = await db.collection('planner_items').doc(String(session.lastDocId)).get().catch(() => null);
            if (!last || !last.exists || last.data()?.type === 'deleted') session = { ...session, lastDocId: null, lastItem: undefined, lastBotMessage: undefined };
        }

        const trimmedText = text.trim().toLowerCase();

        // ==========================================
        // ZERO-AI FAST PATH: Simple greetings — no Gemini, no Firestore queries
        // ==========================================
        const isGreeting = /^(hi|hello|hey|hola|namaste|good\s+(morning|afternoon|evening)|start|help)$/i.test(trimmedText);
        if (isGreeting) {
            const greetingReply = "👋 Hey there! I'm Align, your personal AI planner and financial assistant.\n\nYou can:\n• Log expenses: *\"Spent 250 on lunch\"*\n• Set reminders: *\"Remind me to call John at 5pm\"*\n• Check schedule: *\"What are my tasks today?\"*";
            const startMs = Date.now();
            await Promise.all([
                sendReply(greetingReply),
                updateSession(senderPhone, { lastUserMessage: text, lastBotMessage: greetingReply })
            ]);
            console.log(`⚡ Greeting fast-path: totalMs=${Date.now() - startMs} provider=none aiMs=0`);
            return;
        }

        // "buy batteries" / "remember to buy milk 60": saved on the Buy later list
        if (looksLikeBuy(text)) {
            const { title, price } = parseBuyText(text);
            await db.collection('planner_items').add({ ownerId: senderPhone, type: 'buy', title, price, done: false, createdDate: today, createdAt: now.toISOString() });
            const confirmText = `🛒 Added *${title}*${price ? ` (₹${price.toLocaleString('en-IN')})` : ''} to your Buy later list. Open Align to set a reminder or a shop.`;
            await sendReply(confirmText);
            await updateSession(senderPhone, { lastUserMessage: text, lastBotMessage: confirmText });
            return;
        }

                // 2. Fast-path: Undo last item or batch ("undo", "undo last", "delete last", "delete all")
        if (/^(undo|undo last|undo all|delete last|delete all|remove last|cancel last)$/i.test(trimmedText)) {
            const ids: string[] = Array.isArray(session?.lastDocIds) && session.lastDocIds.length
                ? session.lastDocIds
                : session?.lastDocId ? [String(session.lastDocId)] : [];
            if (!ids.length) {
                await sendReply("Nothing recent to undo.");
                return;
            }
            await Promise.all(ids.map(id => db.collection('planner_items').doc(String(id)).delete().catch(() => {})));
            const undoMsg = `🗑️ Undid ${ids.length === 1 ? 'that last entry' : `${ids.length} items from your last message`}.`;
            await Promise.all([
                sendReply(undoMsg),
                updateSession(senderPhone, { lastUserMessage: text, lastBotMessage: undoMsg, lastDocId: null, lastDocIds: [], lastItem: null, pendingProposal: null })
            ]);
            return;
        }

                // 2b. Fast-path: Clear/remove all tasks/reminders for a specific day (e.g. "remove all reminders for today")
        const clearMatch = trimmedText.match(/^(?:remove|delete|clear)\s+(?:all\s+)?(?:my\s+)?(?:tasks|reminders|events|schedule)(?:\s+(?:for|on|of))?\s*(today|tomorrow|yesterday|\d{4}-\d{2}-\d{2}|\d{1,2}\s+[a-z]+)?$/i);
        if (clearMatch) {
            const rawWhen = (clearMatch[1] || "today").trim();
            const targetDate = parseNaturalDate(rawWhen, today) || today;
            const variants = getPhoneVariants(senderPhone);
            const snap = await db.collection('planner_items')
                .where('ownerId', 'in', variants.length > 0 ? variants : [senderPhone])
                .where('dueDate', '==', targetDate)
                .get();
            const toDelete = snap.docs.filter(d => d.data()?.type === 'task');
            if (toDelete.length === 0) {
                await sendReply(`No reminders found for *${formatFriendlyDate(targetDate)}*.`);
                return;
            }
            await Promise.all(toDelete.map(d => d.ref.delete()));
            const msg = `🗑️ Removed ${toDelete.length} reminder${toDelete.length === 1 ? '' : 's'} for *${formatFriendlyDate(targetDate)}*.`;
            await Promise.all([
                sendReply(msg),
                updateSession(senderPhone, { lastUserMessage: text, lastBotMessage: msg, lastDocId: null, lastDocIds: [], lastItem: null, pendingProposal: null })
            ]);
            return;
        }

        // 2a. Fast-path: Handle simple affirmations ("yes", "sure", "add it", etc.)
        const isAffirmation = /^(yes|yeah|yep|yup|sure|add it|please add|confirm|ok|okay|do it|plz add|haan|ha|yes please|add)$/i.test(trimmedText);

        if (isAffirmation) {
            // Case A: There is a pending proposal to be added
            if (session?.pendingProposal) {
                const p = session.pendingProposal;
                const result = await persistExtractedItems([p], senderPhone, today, now);
                if (result) {
                    const buttons = (result.hasTask && result.lastDocId) ? [
                        { id: `1h_before|${result.lastDocId}`, title: "Remind 1h before" },
                        { id: `keep|${result.lastDocId}`, title: "Nothing to change" },
                        { id: `tomorrow|${result.lastDocId}`, title: "Tomorrow" }
                    ] : null;

                    await Promise.all([
                        Promise.all(result.savePromises),
                        buttons 
                            ? sendWhatsAppInteractiveButtons(senderPhone, replyPrefix ? `${replyPrefix}\n\n${result.confirmationText}` : result.confirmationText, buttons)
                            : sendReply(result.confirmationText)
                    ]);

                    await updateSession(senderPhone, {
                        lastUserMessage: text,
                        lastBotMessage: result.confirmationText,
                        lastDocId: result.lastDocId,
                        lastDocIds: result.lastDocIds,
                        lastItem: result.lastItem,
                        pendingProposal: null
                    });
                    return;
                }
            }

            // Case B: The last item was already added
            if (session?.lastItem) {
                const item = session.lastItem;
                const dateFormatted = formatFriendlyDate(item.dueDate || item.date || today, item.dueTime);
                const confirmationText = `✅ All set! *${item.title}* is already on your agenda for *${dateFormatted}*. Let me know if you need to change anything!`;

                await sendReply(confirmationText);
                await updateSession(senderPhone, {
                    lastUserMessage: text,
                    lastBotMessage: confirmationText
                });
                return;
            }
        }

        // 2b. Fast-path: "Nothing to change" / "Looks good" / "Keep it" (<100ms response)
        const isNoChange = /^(nothing to change|no changes?|looks good|looks great|all good|keep it|keep as is|perfect|leave it|unchanged|no change needed|nothing)$/i.test(trimmedText);
        if (isNoChange) {
            const title = session?.lastItem?.title || "your reminder";
            const confirmMsg = `✅ Locked in! No changes made to *${title}*.`;
            await sendReply(confirmMsg);
            await updateSession(senderPhone, {
                lastUserMessage: text,
                lastBotMessage: confirmMsg
            });
            return;
        }

        // 2c. Fast-path: "Remind 1h before" / "1 hour before" / "1h before" (<100ms response)
        const isOneHourBefore = /^(remind( me)? )?(1\s*h(ou)?r|one\s*hour)\s*before$/i.test(trimmedText) || 
                               /^(remind\s*1h\s*before|1h\s*before|alert\s*1h\s*before)$/i.test(trimmedText);
        if (isOneHourBefore && session?.lastDocId) {
            const docSnap = await db.collection('planner_items').doc(session.lastDocId).get().catch(() => null);
            const docData = docSnap?.exists ? docSnap.data() : session?.lastItem;
            const itemTitle = docData?.title || 'your reminder';

            let alertTime = "";
            if (docData?.dueTime) {
                const [h, m] = docData.dueTime.split(':').map(Number);
                let targetHour = h - 1;
                if (targetHour < 0) targetHour = 23;
                alertTime = `${String(targetHour).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
            } else {
                const future = new Date(now.getTime() + 60 * 60 * 1000);
                const pad = (n: number) => String(n).padStart(2, '0');
                alertTime = `${pad(future.getHours())}:${pad(future.getMinutes())}`;
            }

            const confirmMsg = `⏰ Done! I'll remind you 1 hour before (*${alertTime} hrs*) for *${itemTitle}*.`;
            await Promise.all([
                db.collection('planner_items').doc(session.lastDocId).update({ reminderTime: alertTime }),
                sendReply(confirmMsg)
            ]);

            await updateSession(senderPhone, {
                lastUserMessage: text,
                lastBotMessage: confirmMsg,
                lastItem: docData ? { ...docData, reminderTime: alertTime } : undefined
            });
            return;
        }

        // 2d. Fast-path: "Tomorrow" / "Push to tomorrow" (<100ms response)
        const isTomorrow = /^(tomorrow|move to tomorrow|push to tomorrow|reschedule to tomorrow|make it tomorrow)$/i.test(trimmedText);
        if (isTomorrow && session?.lastDocId) {
            const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
            const pad = (n: number) => String(n).padStart(2, '0');
            const tomorrowStr = `${tomorrow.getFullYear()}-${pad(tomorrow.getMonth() + 1)}-${pad(tomorrow.getDate())}`;
            const itemTitle = session?.lastItem?.title || 'your reminder';
            const dateFormatted = formatFriendlyDate(tomorrowStr, session?.lastItem?.dueTime);

            const confirmMsg = `📅 Moved to tomorrow (*${dateFormatted}*) for *${itemTitle}*!`;
            await Promise.all([
                db.collection('planner_items').doc(session.lastDocId).update({ dueDate: tomorrowStr }),
                sendReply(confirmMsg)
            ]);

            await updateSession(senderPhone, {
                lastUserMessage: text,
                lastBotMessage: confirmMsg,
                lastItem: session?.lastItem ? { ...session.lastItem, dueDate: tomorrowStr } : undefined
            });
            return;
        }

        // 2e. Fast-path: "Daily summary" / "Wrap up" / "End of day summary" (<100ms response)
        const isDailySummary = /^(daily summary|wrap up|today's summary|todays summary|eod summary|day summary|summarize my day|end of day summary|daily wrap up|daily wrap-up)$/i.test(trimmedText);
        if (isDailySummary) {
            console.log(`🌙 On-demand daily summary requested by ${senderPhone}`);
            await runDailySummaryForUser(senderPhone, { force: true });
            return;
        }

        // 2f. Fast-path: Set or update daily summary time (e.g., "summary time 9am", "set daily summary time to 21:30", "summary time 8:30 pm")
        const summaryTimeMatch = trimmedText.match(/^(?:(?:set|change)\s+)?(?:daily\s+)?summary\s+time\s+(?:to\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
        if (summaryTimeMatch) {
            let hour = parseInt(summaryTimeMatch[1], 10);
            const minute = summaryTimeMatch[2] ? parseInt(summaryTimeMatch[2], 10) : 0;
            const meridiem = summaryTimeMatch[3]?.toLowerCase();

            if (meridiem === 'pm' && hour < 12) hour += 12;
            else if (meridiem === 'am' && hour === 12) hour = 0;

            if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
                const formattedTime = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
                await Promise.all([
                    db.collection('planner_settings').doc(`preferences_${senderPhone}`).set({ dailySummaryTime: formattedTime, dailySummaryEnabled: true }, { merge: true }),
                    db.collection('user_sessions').doc(senderPhone).set({ dailySummaryTime: formattedTime, dailySummaryEnabled: true }, { merge: true })
                ]);
                const displayTime = `${hour % 12 || 12}:${String(minute).padStart(2, '0')} ${hour >= 12 ? 'PM' : 'AM'}`;
                await sendReply(`⏰ Daily summary time set to *${displayTime}* (${formattedTime})! You'll receive your wrap-up then.`);
                return;
            }
        }

        // 2g. Fast-path: Toggle WhatsApp Daily Summary (e.g., "turn on summary", "turn off summary", "disable summary")
        const toggleSummaryMatch = trimmedText.match(/^(turn\s+(?:on|off)|enable|disable)\s+(?:daily\s+)?summary$/i);
        if (toggleSummaryMatch) {
            const action = toggleSummaryMatch[1].toLowerCase();
            const enable = action === 'turn on' || action === 'enable';
            await Promise.all([
                db.collection('planner_settings').doc(`preferences_${senderPhone}`).set({ dailySummaryEnabled: enable }, { merge: true }),
                db.collection('user_sessions').doc(senderPhone).set({ dailySummaryEnabled: enable }, { merge: true })
            ]);
            await sendReply(enable 
                ? `✅ WhatsApp Daily Summary turned *ON*. You will receive your daily spend & task wrap-up!`
                : `⏸️ WhatsApp Daily Summary turned *OFF*. You will no longer receive automated daily summaries.`
            );
            return;
        }

        // 2h. Fast-path: Toggle Auto Push / Task Rollover (e.g., "turn on auto push", "turn off task rollover")
        const toggleAutoPushMatch = trimmedText.match(/^(turn\s+(?:on|off)|enable|disable)\s+(?:auto\s*push|task\s*rollover|rollover)$/i);
        if (toggleAutoPushMatch) {
            const action = toggleAutoPushMatch[1].toLowerCase();
            const enable = action === 'turn on' || action === 'enable';
            await Promise.all([
                db.collection('planner_settings').doc(`preferences_${senderPhone}`).set({ autoPushEnabled: enable }, { merge: true }),
                db.collection('user_sessions').doc(senderPhone).set({ autoPushEnabled: enable }, { merge: true })
            ]);
            await sendReply(enable 
                ? `✅ Task Rollover turned *ON*. Incomplete tasks will automatically advance to tomorrow's agenda at 12:00 AM midnight!`
                : `⏸️ Task Rollover turned *OFF*. Incomplete tasks will stay on their original scheduled date.`
            );
            return;
        }

        // 2i. Fast-path: Bulk Revert / Reschedule Tasks by Date (e.g., "Revert all task of 8 September to 7th September")
        const bulkMoveMatch = trimmedText.match(/^(?:revert|move|shift|reschedule)\s+(?:all\s+)?tasks?(?:\s+(?:of|from)\s+(.+?))?\s+(?:to|back to)\s+(.+)$/i);
        if (bulkMoveMatch) {
            const rawFrom = bulkMoveMatch[1] ? bulkMoveMatch[1].trim() : 'tomorrow';
            const rawTo = bulkMoveMatch[2].trim();

            const fromDateKey = parseNaturalDate(rawFrom, today);
            const toDateKey = parseNaturalDate(rawTo, today);

            if (fromDateKey && toDateKey) {
                if (fromDateKey === toDateKey) {
                    await sendReply(`ℹ️ The source date and target date are the same (*${fromDateKey}*). Tasks are already on that date!`);
                    return;
                }

                // Query all tasks for this user
                const variants = getPhoneVariants(senderPhone);
                const snapshot = await db.collection('planner_items')
                    .where('ownerId', 'in', variants.length > 0 ? variants : [senderPhone])
                    .where('type', '==', 'task')
                    .get();

                const tasksToMove = snapshot.docs.filter(doc => {
                    const data = doc.data();
                    return data.dueDate === fromDateKey || (!data.dueDate && data.date === fromDateKey);
                });

                if (tasksToMove.length === 0) {
                    await sendReply(`ℹ️ No tasks found scheduled on *${rawFrom}* (${fromDateKey}) to move.`);
                    return;
                }

                const batch = db.batch();
                const movedTitles: string[] = [];

                tasksToMove.forEach(doc => {
                    const data = doc.data();
                    movedTitles.push(data.title || 'Untitled Task');
                    batch.update(doc.ref, {
                        dueDate: toDateKey,
                        rolledOverFrom: fromDateKey,
                        updatedAt: new Date().toISOString()
                    });
                });

                await batch.commit();

                const taskLines = movedTitles.slice(0, 8).map(t => `  • ${t}`).join('\n');
                const extraNote = movedTitles.length > 8 ? `\n  _...and ${movedTitles.length - 8} more_` : '';

                const replyMsg = `✅ Moved *${tasksToMove.length} task(s)* from ${fromDateKey} to *${toDateKey}*:\n${taskLines}${extraNote}`;
                await sendReply(replyMsg);

                await updateSession(senderPhone, {
                    lastUserMessage: text,
                    lastBotMessage: replyMsg
                });
                return;
            }
        }

        // 3. Single LLM call: decide intent + extract items + answer, all in one turn.
        // Capped Firestore context (open tasks + last 30 days of expenses) is included so
        // QUERY / CONVERSATION can be answered without a second LLM call.
        const { pendingTasks, monthlyFinances } = await fetchCappedContext(senderPhone, today);

        const prompt = `You are "Align", a friendly, concise, and intelligent personal assistant on WhatsApp.
Today's date is: ${today} (${currentDayName}). Current time is: ${currentTime} (IST).

${session?.lastBotMessage ? `Previous conversation turn:
Align previously said: "${session.lastBotMessage}"` : ''}
${session?.lastItem ? `Last logged item: ${JSON.stringify({ id: session.lastDocId, title: session.lastItem.title, date: session.lastItem.dueDate || session.lastItem.date, time: session.lastItem.dueTime })}` : ''}

User's upcoming tasks & reminders: ${JSON.stringify(pendingTasks)}
User's recent financial transactions (last 30 days): ${JSON.stringify(monthlyFinances)}

Current User message:
"${text}"

YOUR OBJECTIVE:
Read the entire message carefully. People send many diverse types of messages:
- Forwarded announcements, academic assignments, homework, class syllabi, exam schedules with deadlines
- Bank debit SMS, credit card alerts, UPI transaction confirmations, payment receipts
- Flight confirmations, train PNR status, doctor/dental appointments, calendar invites, Zoom meetings
- Bills and invoices with due dates and amounts
- Casual expense notes (e.g. "lunch 250", "auto 50", "coffee 150 rs", "spent 400 on dinner")
- Casual reminders and to-dos (e.g. "remind me to call John at 5pm", "buy groceries tonight")
- Questions about past spending or schedule
- Follow-ups and corrections to the previous message ("actually make it 9am")

DECISION STEP (Decide first what this message is):
1. "INTAKE": The message contains one or more actionable items to save:
   - EXPENSE: Money spent, paid, bought, or debited (past or current transaction).
   - REMINDER / TASK: A future task, deadline, appointment, meeting, flight, or to-do.
   - Note: If a message contains BOTH (e.g. "spent 200 on lunch and remind me to submit PPT on Monday 8am"), extract both into the items array!
   - Never answer that something is "already set" or "already logged": the user may have deleted it. A message with an actionable item is always INTAKE.
   - CRITICAL: When the user forwards an announcement or assignment with a deadline, DO NOT ask if they want to add it. Immediately extract it as a task so it is added directly to their planner!
2. "UPDATE_LAST": The user wants to adjust, reschedule, or correct the previous item (e.g., "actually make it 9am", "make it 500", "change date to tomorrow").
3. "QUERY": The user is asking a question about their schedule, pending tasks, deadlines, reminders, expenses, budget, or financial summary. Answer DIRECTLY using the task and transaction context above, in the "reply" field.
4. "DELETE": The user wants to delete/remove/clear tasks or reminders (by date like today/tomorrow, or by title).
5. "CONVERSATION": Casual greeting, thank you, or general chat with no task, expense, delete, or question. NEVER claim you added, updated, or deleted anything in CONVERSATION. Greet warmly in the "reply" field.

EXTRACTION RULES FOR "INTAKE":
Extract every detected expense or reminder into the "items" array:
- For an expense:
  {
    "type": "expense",
    "title": "Clean vendor or item name (e.g., 'Swiggy', 'Lunch', 'Uber', 'Reliance Fresh')",
    "amount": number (positive numeric amount),
    "category": "#Dining" | "#Travel" | "#Academics" | "#Shopping" | "#Bills" | "#General"
  }
- For a reminder/task:
  {
    "type": "task",
    "title": "Concise title that says the PURPOSE: what it is plus its subject, and the venue in brackets when the message gives one, max 80 characters (e.g., 'Submit CRM Case Study PPT on Moodle', 'Dentist appointment', 'Lecture: Product Strategy in Technology M&A (CLT Hall)'). Never paste the whole message.",
    "dueDate": "YYYY-MM-DD", // A date written in the message always wins, including its year ('15th October, 2026' is '2026-10-15'); resolve relative dates like 'tomorrow', 'Monday', '07th September' relative to today (${today}, ${currentDayName}); only default to '${today}' when the message gives no date at all. Ignore phone numbers, email addresses, links and rules or warnings when picking the date and time.
    "dueTime": "HH:mm" | null, // 24-hour format e.g. '08:00', '16:30' or null if no time specified. Note: '08.00 hrs' is '08:00'. For an event this is when it STARTS.
    "reminderTime": "HH:mm" | null, // only if the message asks you to be there / mark attendance / report EARLIER than the start (e.g. 'attendance at 1:40 PM' for a 1:50 PM lecture gives '13:40'); otherwise null
    "category": "#Academics" | "#Work" | "#Personal" | "#Health" | "#Bills" | "#Travel" | "#General"
  }

EXTRACTION RULES FOR "UPDATE_LAST":
- "dueDate": "YYYY-MM-DD" or null if unchanged.
- "dueTime": "HH:mm" or null if unchanged.
- "title": string or null if unchanged.
- "reply": Natural confirmation message (e.g. "Updated time to 09:00 hrs!").

Respond ONLY with a valid raw JSON object. Do not include markdown formatting or backticks.
Format:
{
  "intent": "INTAKE" | "UPDATE_LAST" | "QUERY" | "DELETE" | "CONVERSATION",
  "items": [ ... ], // Array of extracted expenses and/or tasks (empty if not INTAKE)
  "update": { "dueDate": "...", "dueTime": "...", "title": "...", "reply": "..." }, // only for UPDATE_LAST
  "reply": "string" // your direct answer for QUERY / CONVERSATION, or confirmation for UPDATE_LAST
}`;
        const aiT0 = Date.now();
        let provider = 'none';
        let aiMs = 0;
        let parsed: any = null;
        const llm = await generateChat([{ role: 'user', content: prompt }], { temperature: 0.0, maxOutputTokens: 900 });
        if (llm) {
            provider = llm.provider;
            aiMs = llm.aiMs;
            const rawJson = extractJsonBlock(llm.text);
            if (rawJson) {
                try { parsed = JSON.parse(rawJson); } catch { parsed = null; }
            }
            if (!parsed) {
                console.warn("⚠️ AI parse failed, using fallback heuristics. Raw output:", llm.text.slice(0, 200));
                parsed = parseHeuristically(text, today, now);
            }
        }

        // A. Handle INTAKE (Reminders, Tasks, Expenses - Single or Multiple)
        const itemsToProcess: any[] = [];
        if (Array.isArray(parsed?.items) && parsed.items.length > 0) {
            itemsToProcess.push(...parsed.items);
        } else if (parsed?.intent === 'REMINDER' || parsed?.type === 'task') {
            itemsToProcess.push({ ...parsed, type: 'task' });
        } else if (parsed?.intent === 'EXPENSE' || parsed?.type === 'expense') {
            itemsToProcess.push({ ...parsed, type: 'expense' });
        }

        if (itemsToProcess.length > 0) {
            const saved = await persistExtractedItems(itemsToProcess, senderPhone, today, now);
            if (saved) {
                const buttons = (saved.hasTask && saved.lastDocId) ? [
                    { id: `1h_before|${saved.lastDocId}`, title: "Remind 1h before" },
                    { id: `keep|${saved.lastDocId}`, title: "Nothing to change" },
                    { id: `tomorrow|${saved.lastDocId}`, title: "Tomorrow" }
                ] : null;

                // Concurrent Firestore batch save + WhatsApp message dispatch
                await Promise.all([
                    Promise.all(saved.savePromises),
                    buttons 
                        ? sendWhatsAppInteractiveButtons(senderPhone, replyPrefix ? `${replyPrefix}\n\n${saved.confirmationText}` : saved.confirmationText, buttons)
                        : sendReply(saved.confirmationText)
                ]);

                await updateSession(senderPhone, {
                    lastUserMessage: text,
                    lastBotMessage: saved.confirmationText,
                    lastDocId: saved.lastDocId,
                    lastDocIds: saved.lastDocIds,
                    lastItem: saved.lastItem,
                    pendingProposal: null
                });
                console.log(`⏱ aiMs=${aiMs} provider=${provider} totalMs=${Date.now() - t0}`);
                return;
            }
        }
        // A2. Handle DELETE (natural-language delete by date or title)
        if (parsed?.intent === 'DELETE') {
            const variants = getPhoneVariants(senderPhone);
            const snap = await db.collection('planner_items')
                .where('ownerId', 'in', variants.length > 0 ? variants : [senderPhone])
                .get();
            const targetDate = parsed.dueDate ? (parseNaturalDate(String(parsed.dueDate), today) || String(parsed.dueDate)) : null;
            const titleQuery = parsed.title ? String(parsed.title).trim().toLowerCase() : null;
            const toDelete = snap.docs.filter(d => {
                const x = d.data();
                if (x?.type !== 'task') return false;
                if (targetDate && x.dueDate !== targetDate) return false;
                if (titleQuery && !String(x.title || '').toLowerCase().includes(titleQuery)) return false;
                return Boolean(targetDate || titleQuery);
            });
            if (toDelete.length === 0) {
                await sendReply("Couldn't find any matching reminders to remove.");
                console.log(`⏱ aiMs=${aiMs} provider=${provider} totalMs=${Date.now() - t0}`);
                return;
            }
            await Promise.all(toDelete.map(d => d.ref.delete()));
            const msg = `🗑️ Removed ${toDelete.length} reminder${toDelete.length === 1 ? '' : 's'}${targetDate ? ` for *${formatFriendlyDate(targetDate)}*` : ''}.`;
            await Promise.all([
                sendReply(msg),
                updateSession(senderPhone, { lastUserMessage: text, lastBotMessage: msg, lastDocId: null, lastDocIds: [], lastItem: null, pendingProposal: null })
            ]);
            console.log(`⏱ aiMs=${aiMs} provider=${provider} totalMs=${Date.now() - t0}`);
            return;
        }

        // B. Handle UPDATE_LAST (Corrections/Rescheduling)
        const updateData = parsed?.update || parsed;
        if (parsed?.intent === 'UPDATE_LAST' && session?.lastDocId) {
            const updates: any = {};
            if (updateData.dueDate) updates.dueDate = updateData.dueDate;
            if (updateData.dueTime) {
                const normTime = normalizeTime(updateData.dueTime);
                updates.dueTime = normTime;
                updates.reminderTime = normTime;
            }
            if (updateData.title) updates.title = updateData.title;

            if (Object.keys(updates).length > 0) {
                await db.collection('planner_items').doc(session.lastDocId).update(updates);
                console.log(`✅ Updated doc ${session.lastDocId} with:`, updates);
            }

            const replyMsg = updateData.reply || parsed?.reply || "✅ Updated!";
            await sendReply(replyMsg);

            await updateSession(senderPhone, {
                lastUserMessage: text,
                lastBotMessage: replyMsg,
                lastItem: { ...session.lastItem, ...updates }
            });
            console.log(`⏱ aiMs=${aiMs} provider=${provider} totalMs=${Date.now() - t0}`);
            return;
        }

        // C. Handle QUERY or CONVERSATION or FALLBACK — answered by the SAME LLM call via parsed.reply
        let finalAnswer = parsed?.reply || null;
        if (!finalAnswer) {
            if (/task|schedule|agenda|todo|to-do|reminder/i.test(text)) {
                if (pendingTasks.length === 0) {
                    finalAnswer = "🎉 You have no pending tasks on your agenda right now! Everything is caught up.";
                } else {
                    const list = pendingTasks.slice(0, 5).map((t: any, idx: number) => `${idx + 1}. ${t.title}${t.dueTime ? ` (${t.dueTime})` : ''}`).join('\n');
                    finalAnswer = `📋 *Your Upcoming Tasks:*\n${list}\n\nType any message to add more!`;
                }
            } else if (/spent|expense|spending|cost|money|budget|financ/i.test(text)) {
                const total = monthlyFinances.filter((f: any) => f.type === 'expense').reduce((s: number, f: any) => s + (parseFloat(f.amount) || 0), 0);
                finalAnswer = `💰 *Monthly Spending:* You've spent *₹${total}* this month across ${monthlyFinances.length} transactions.`;
            } else {
                finalAnswer = "👋 Hi! I'm Align. You can log expenses (e.g. *\"Spent 200 on lunch\"*), set reminders (e.g. *\"Remind me at 5pm to study\"*), or check your tasks!";
            }
        }

        await sendReply(finalAnswer);
        await updateSession(senderPhone, {
            lastUserMessage: text,
            lastBotMessage: finalAnswer
        });
        console.log(`⏱ aiMs=${aiMs} provider=${provider} totalMs=${Date.now() - t0}`);

    } catch (err: any) {
        console.error("❌ processTextQuery failure:", err);
        const isQuota = err?.status === 429 || err?.message?.includes("429") || err?.message?.includes("Quota exceeded") || err?.message?.includes("RESOURCE_EXHAUSTED");
        const replyMsg = isQuota
            ? "⏳ I'm experiencing high AI traffic right now. Please try again in 30-60 seconds, or use direct commands like 'what are my tasks today' or 'bought coffee 50'!"
            : "⚠️ Sorry, I had trouble processing that right now. Please try again in a moment!";
        await sendReply(replyMsg);
    }
}

// ==========================================
// 5. META API AUDIO / VOICE NOTE PROCESSOR (Single-Pass Multimodal)
// ==========================================
async function processAudioMessage(message: any, senderPhone: string) {
    const t0 = Date.now();
    if (!API_TOKEN) throw new Error("Missing Meta API Token");
    const audio = message.audio || {};
    const audioId = audio.id;
    if (!audioId) {
        console.log(`🎙️ Voice note from ${senderPhone} with no audio id`);
        await sendWhatsAppTextMessage(senderPhone, "Couldn't hear that voice note clearly. Try sending it again or typing it.");
        return;
    }

    try {
        let downloadUrl: string | null = null;
        if (audio.url) {
            downloadUrl = audio.url;
        } else {
            const metaRes = await fetch(`https://graph.facebook.com/v21.0/${audioId}`, {
                headers: { 'Authorization': `Bearer ${API_TOKEN}` },
                signal: AbortSignal.timeout(10000),
            });
            if (!metaRes.ok) throw new Error("Failed to get audio URL from Meta");
            const meta = await metaRes.json();
            downloadUrl = meta.url || null;
        }
        if (!downloadUrl) throw new Error("No audio download URL");

        const audioRes = await fetch(downloadUrl, {
            headers: { 'Authorization': `Bearer ${API_TOKEN}` },
            signal: AbortSignal.timeout(10000),
        });
        if (!audioRes.ok) throw new Error("Failed to download audio binary");
        const buffer = Buffer.from(await audioRes.arrayBuffer());
        const cleanMimeType = (audio.mime_type || 'audio/ogg').split(';')[0].trim();

        console.log(`🎙️ Audio downloaded from ${senderPhone} (${buffer.byteLength} bytes, ${cleanMimeType})`);

        const transcript = await transcribeWhatsAppAudio(buffer, cleanMimeType);
        if (!transcript) {
            await sendWhatsAppTextMessage(senderPhone, "Couldn't hear that voice note clearly. Try sending it again or typing it.");
            console.log(`⏱ totalMs=${Date.now() - t0} provider=voice`);
            return;
        }

        console.log(`🎤 Voice transcript from ${senderPhone}: "${transcript}"`);
        // Pass the transcript into the exact same text-handling pipeline as a typed
        // message, and show what was heard at the top of the WhatsApp reply.
        await processTextQuery(transcript, senderPhone, `🎤 "${transcript}"`);
        console.log(`⏱ totalMs=${Date.now() - t0} provider=voice`);
    } catch (err: any) {
        console.error("❌ processAudioMessage error:", err);
        await sendWhatsAppTextMessage(senderPhone, "Couldn't hear that voice note clearly. Try sending it again or typing it.");
    }
}
