import { NextResponse } from 'next/server';
import { requestUser } from '../../../../lib/requestUser';
import { disconnect, linkStatus } from '../../../../lib/gmail';

export const dynamic = 'force-dynamic';

/** Revokes Align's Gmail access at Google and deletes the stored key. Body: { which: 'first' | 'second' }, or nothing for all. */
export async function POST(req: Request) {
  const user = await requestUser(req);
  if (!user) return NextResponse.json({ error: 'Sign in first.' }, { status: 401 });
  const { which } = await req.json().catch(() => ({} as Record<string, unknown>));
  await disconnect(user.phone, which === 'first' || which === 'second' ? which : 'all');
  return NextResponse.json(await linkStatus(user.phone));
}
