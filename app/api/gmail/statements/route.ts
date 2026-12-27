import { after, NextResponse } from 'next/server';
import { requestUser } from '../../../../lib/requestUser';
import { db } from '../../../../lib/firebase';
import { BANKS, bankNameById } from '../../../../lib/bankSenders';
import { kindsFor, setStatementPassword, statementGroups, statementMonthsOf, statementSince, STATEMENT_MONTHS } from '../../../../lib/statementAuto';
import { readInBackground } from '../../../../lib/statementReader';
import { checkStatementPassword, verifySavedPasswords } from '../../../../lib/gmail';
import { setBankCardsClosed, statementRecords } from '../../../../lib/moneyAccounts';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * Statements found in Gmail, as two lists (bank accounts, credit cards), one row per bank: how many, whether
 * they need a password, and whether one is saved (never the password itself).
 */
export async function GET(req: Request) {
  const user = await requestUser(req);
  if (!user) return NextResponse.json({ error: 'Sign in first.' }, { status: 401 });
  const link = (await db.collection('gmail_links').doc(user.phone).get()).data();
  if (!link) return NextResponse.json({ accounts: [], cards: [], searched: false, read: [] });
  // The statements Align has opened in the window, for the Wallet summary (amounts are worked out in the app)
  const read = await statementRecords(user.phone, statementSince(statementMonthsOf(link))).catch(() => []);
  // Passwords saved but not yet proven are tried in the background; the list shows the result on its next refresh
  const unproven = Object.values((link.statementPasswords || {}) as Record<string, { verified?: boolean }>).some((p) => p && !p.verified);
  if (unproven) after(() => verifySavedPasswords(user.phone).then(() => undefined).catch(() => undefined));
  const second = link.hasSecond ? (await db.collection('gmail_links').doc(user.phone).collection('mailboxes').doc('second').get()).data() : null;
  return NextResponse.json({ left: Number(link.statementsLeft || 0) + Number(second?.statementsLeft || 0), ...statementGroups(link, !user.phone.startsWith('910')), searched: Array.isArray(link.statementIndex), searchedAt: link.statementIndexAt || null, read });
}

/** Body: { bank, kind: 'account' | 'card', password: string | null }. Saves the PDF password (sealed), or removes it. */
export async function POST(req: Request) {
  const user = await requestUser(req);
  if (!user) return NextResponse.json({ error: 'Sign in first.' }, { status: 401 });
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  // { closeCards: bankId, closed: boolean }: every credit card from that bank is closed (or open again)
  if (typeof body.closeCards === 'string') {
    const bankId = body.closeCards;
    if (!BANKS.some((b) => b.id === bankId) && !/^in_[a-z0-9-]{1,40}$/.test(bankId)) return NextResponse.json({ error: 'Unknown bank.' }, { status: 400 });
    const exists = (await db.collection('gmail_links').doc(user.phone).get()).exists;
    if (!exists) return NextResponse.json({ error: 'Connect Gmail first.' }, { status: 409 });
    await setBankCardsClosed(user.phone, bankId, body.closed !== false);
    return NextResponse.json({ ok: true, bank: bankId, closed: body.closed !== false });
  }
  // { more: true }: there are statements the last check didn't get to
  if (body.more === true) {
    const started = Date.now();
    after(() => readInBackground(user.phone, started));
    return NextResponse.json({ ok: true, reading: true });
  }
  // { months: 3 | 6 | 12 }: how far back statements are read (3 unless the user asks for more)
  if (body.months !== undefined) {
    const months = Number(body.months);
    if (!STATEMENT_MONTHS.includes(months)) return NextResponse.json({ error: 'Choose 3, 6 or 12 months.' }, { status: 400 });
    const ref = db.collection('gmail_links').doc(user.phone);
    const link = await ref.get();
    if (!link.exists) return NextResponse.json({ error: 'Connect Gmail first.' }, { status: 409 });
    await ref.update({ statementMonths: months });
    const started = Date.now();
    after(() => readInBackground(user.phone, started));
    return NextResponse.json({ ok: true, months });
  }
  // A listed bank, or a .bank.in one Align found by its address
  const id = typeof body.bank === 'string' ? body.bank : '';
  const bank = BANKS.find((b) => b.id === id) || (/^in_[a-z0-9-]{1,40}$/.test(id) ? { id, name: bankNameById(id) } : null);
  if (!bank) return NextResponse.json({ error: 'Unknown bank.' }, { status: 400 });
  const kind = body.kind === 'card' ? 'card' : 'account';
  if (!kindsFor(bank.id).includes(kind)) return NextResponse.json({ error: `${bank.name} only sends card statements.` }, { status: 400 });
  const password = typeof body.password === 'string' ? body.password.trim() : null;
  if (password !== null && (password.length < 1 || password.length > 64)) return NextResponse.json({ error: 'Enter the password (up to 64 characters).' }, { status: 400 });
  const link = await db.collection('gmail_links').doc(user.phone).get();
  if (!link.exists) return NextResponse.json({ error: 'Connect Gmail first.' }, { status: 409 });
  // A password is only called saved once it has opened one of that bank's statements; a wrong one isn't kept
  const check = password ? await checkStatementPassword(user.phone, bank.id, kind, password) : 'unknown';
  if (check === 'wrong') {
    return NextResponse.json({
      error: `That password didn’t open your latest ${bank.name} ${kind === 'card' ? 'credit card' : 'account'} statement. Check how the bank’s email says it’s made (often part of your name and date of birth) and try again.`,
      wrongPassword: true,
    }, { status: 422 });
  }
  await setStatementPassword(user.phone, bank.id, password, kind, check === 'ok');
  // Read the statements waiting for this password in the background; the app refreshes its lists shortly
  if (password) {
    const started = Date.now();
    after(() => readInBackground(user.phone, started));
  }
  // verified: it opened a statement; false: kept, but there was no statement in Gmail to try it on yet
  return NextResponse.json({ ok: true, bank: bank.id, kind, hasPassword: !!password, verified: check === 'ok', reading: !!password });
}
