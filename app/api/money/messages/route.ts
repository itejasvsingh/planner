import { NextResponse } from 'next/server';
import { requestUser } from '../../../../lib/requestUser';
import { addSkipped, listMessages } from '../../../../lib/messageLog';

export const dynamic = 'force-dynamic';

/** What Align made of your SMS and Gmail money messages (last 30 days). */
export async function GET(req: Request) {
  const user = await requestUser(req);
  if (!user) return NextResponse.json({ error: 'Sign in first.' }, { status: 401 });
  return NextResponse.json({ items: await listMessages(user.phone) });
}

/** Body: { add: id }: a message skipped as an ad was a payment, so record it. */
export async function POST(req: Request) {
  const user = await requestUser(req);
  if (!user) return NextResponse.json({ error: 'Sign in first.' }, { status: 401 });
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  if (typeof body.add !== 'string' || !/^[a-f0-9]{24}$/.test(body.add)) return NextResponse.json({ error: 'Which message?' }, { status: 400 });
  const outcome = await addSkipped(user.phone, body.add);
  if (outcome === 'missing') return NextResponse.json({ error: 'That message is no longer in the log.' }, { status: 404 });
  return NextResponse.json({ outcome });
}
