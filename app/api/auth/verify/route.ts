import { NextResponse } from 'next/server';
import { verifyPhoneLink } from '../../../../lib/phoneAuth';

export const dynamic = 'force-dynamic';

/** Adds a WhatsApp number to the signed-in account (Authorization: Bearer). Body: { phone, code }. Never signs anyone in. */
export async function POST(req: Request) {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const auth = req.headers.get('authorization');
  const result = await verifyPhoneLink(String(body.phone || ''), String(body.code || ''), auth?.startsWith('Bearer ') ? auth.slice(7) : undefined);
  if (result.status === 'error') return NextResponse.json({ status: 'error', message: result.message }, { status: result.http });
  return NextResponse.json(result);
}
