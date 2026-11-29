import { NextResponse } from 'next/server';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { consumeRateLimit } from '../../../../lib/rateLimit';
import { requestUser } from '../../../../lib/requestUser';

export const dynamic = 'force-dynamic';

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': process.env.ALLOWED_ORIGIN || 'https://alignplanner.vercel.app',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  };
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: corsHeaders() });
}

function todayIST() {
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function normalizeScheduleDate(raw: unknown, fallback: string): string {
  const s = String(raw || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
  return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : fallback;
}

export async function POST(req: Request) {
  try {
    const user = await requestUser(req);
    if (!user) return NextResponse.json({ error: 'Sign in first.' }, { status: 401, headers: corsHeaders() });

    const ip = req.headers.get('x-forwarded-for')?.split(',')[0].trim() || req.headers.get('x-real-ip') || 'unknown-ip';
    const allowed = await consumeRateLimit(`parse_image_${user.phone || ip}`, 30, 60 * 60 * 1000).catch(() => true);
    if (!allowed) {
      return NextResponse.json({ error: 'Rate limit exceeded. Try again later.' }, { status: 429, headers: corsHeaders() });
    }

    const body = await req.json().catch(() => ({}));
    const rawBase64 = typeof body.imageBase64 === 'string' ? body.imageBase64 : '';
    const base64 = rawBase64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '').trim();
    if (!base64 || base64.length > 10_000_000) {
      return NextResponse.json({ error: 'A valid image (under 7 MB) is required.' }, { status: 400, headers: corsHeaders() });
    }
    const mimeType = typeof body.mimeType === 'string' && body.mimeType.startsWith('image/') ? body.mimeType : 'image/jpeg';

    const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.GOOGLE_GENAI_API_KEY;
    if (!apiKey) {
      return NextResponse.json({ error: 'AI service not configured.' }, { status: 500, headers: corsHeaders() });
    }

    const today = todayIST();
    const prompt = `You are an assistant for a personal planner & expense tracker. Today is ${today}.
Analyze this image. It may be EITHER:
1. A schedule, timetable, calendar, or event table (e.g. exam/placement drive dates, meetings, appointments) -> extract ALL rows/events as tasks.
2. A receipt/bill/payment screenshot -> extract ONE expense.

Respond ONLY with a valid, raw JSON object (no markdown, no backticks):
- For a schedule/event list/table:
  {"kind":"schedule","tasks":[{"title":"Event name (include status like Confirmed/Tentative if shown)","dueDate":"YYYY-MM-DD","dueTime":null}]}
  Convert dates like DD-MM-YYYY or DD/MM/YYYY strictly to YYYY-MM-DD. Include every row.
- For a receipt/expense:
  {"kind":"expense","title":"Vendor Name","amount":125.50,"category":"Food & Dining"}
  Category must be one of: Food & Dining, Groceries, Transport, Shopping, Bills & Recharge, Home & Help, Health, Education, Entertainment, Gifts, Other.`;

    const genAI = new GoogleGenerativeAI(apiKey);
    const model = genAI.getGenerativeModel({
      model: 'gemini-2.5-flash',
      generationConfig: { temperature: 0.0, maxOutputTokens: 2048, thinkingConfig: { thinkingBudget: 0 } } as any,
    });
    const result = await model.generateContent([prompt, { inlineData: { data: base64, mimeType } }]);
    const responseText = result.response.text();
    const match = responseText.match(/\{[\s\S]*\}/);
    const parsed = match ? JSON.parse(match[0]) : null;

    if (parsed?.kind === 'schedule' && Array.isArray(parsed.tasks) && parsed.tasks.length > 0) {
      const tasks = parsed.tasks
        .filter((t: any) => t && t.title)
        .map((t: any) => ({
          title: String(t.title).trim(),
          dueDate: normalizeScheduleDate(t.dueDate, today),
          dueTime: typeof t.dueTime === 'string' && /^\d{2}:\d{2}$/.test(t.dueTime) ? t.dueTime : null,
        }));
      if (tasks.length > 0) {
        return NextResponse.json({ kind: 'schedule', tasks }, { headers: corsHeaders() });
      }
    }

    if (parsed && Number(parsed.amount) > 0) {
      return NextResponse.json({
        kind: 'expense',
        expense: {
          title: String(parsed.title || 'Expense').trim(),
          amount: Number(parsed.amount),
          category: String(parsed.category || 'Other'),
          date: today,
        },
      }, { headers: corsHeaders() });
    }

    return NextResponse.json({ error: "Couldn't read a schedule or expense from this image." }, { status: 422, headers: corsHeaders() });
  } catch (err: any) {
    console.error('/api/parse/image error:', err);
    return NextResponse.json({ error: err?.message || 'Failed to read image' }, { status: 500, headers: corsHeaders() });
  }
}
