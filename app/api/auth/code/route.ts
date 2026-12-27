import { NextResponse } from 'next/server';
import { startPhoneLink } from '../../../../lib/phoneAuth';
import { requestUser } from '../../../../lib/requestUser';

export const dynamic = 'force-dynamic';

/** Sends a WhatsApp code to a number the signed-in person wants to add to their account. Body: { phone }. */
export async function POST(req: Request) {
  if (!(await requestUser(req))) {
    return NextResponse.json({ status: 'error', message: 'WhatsApp sign-in has ended. Sign in with your email, then add your number in Settings.' }, { status: 401 });
  }
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const forwardedFor = req.headers.get('x-forwarded-for');
  const ip = forwardedFor ? forwardedFor.split(',')[0].trim() : req.headers.get('x-real-ip') || 'unknown';
  const result = await startPhoneLink(String(body.phone || ''), ip);
  if (result.status === 'error') return NextResponse.json({ status: 'error', message: result.message }, { status: result.http });
  return NextResponse.json(result);
}
