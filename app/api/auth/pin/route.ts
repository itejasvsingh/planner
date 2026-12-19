import { NextResponse } from 'next/server';
import { setAccountPin, verifyPinLogin } from '../../../../lib/phoneAuth';

export const dynamic = 'force-dynamic';

/**
 * Verifies a fallback login PIN ({ phone, pin }) and returns a Firebase custom token,
 * or sets/updates the caller's PIN when called authenticated with { pin } only.
 */
export async function POST(req: Request) {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const auth = req.headers.get('authorization');
  const idToken = auth?.startsWith('Bearer ') ? auth.slice(7) : undefined;

  if (idToken && !body.phone) {
    const result = await setAccountPin(idToken, String(body.pin || ''));
    if (result.status === 'error') return NextResponse.json({ status: 'error', message: result.message }, { status: result.http });
    return NextResponse.json(result);
  }

  const result = await verifyPinLogin(String(body.phone || ''), String(body.pin || ''), idToken);
  if (result.status === 'error') return NextResponse.json({ status: 'error', message: result.message }, { status: result.http });
  return NextResponse.json(result);
}
