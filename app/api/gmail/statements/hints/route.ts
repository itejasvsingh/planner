import { after, NextRequest, NextResponse } from 'next/server';
import { FieldPath } from 'firebase-admin/firestore';
import { requestUser } from '../../../../../lib/requestUser';
import { db, FieldValue } from '../../../../../lib/firebase';
import { open, seal } from '../../../../../lib/secretBox';
import { isPan, parseDob } from '../../../../../lib/statementPasswordCandidates';
import { retryLockedStatements } from '../../../../../lib/gmail';
import { readInBackground } from '../../../../../lib/statementReader';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

type HintKey = 'fullName' | 'dob' | 'pan';
type HintsPayload = {
  fullName?: string | null;
  dob?: string | null;
  pan?: string | null;
  clear?: boolean;
  /** Try the locked statements again with the details already saved */
  retry?: boolean;
};

function normalizeField(val: unknown, maxLen: number): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed ? trimmed.slice(0, maxLen) : null;
}

function safeOpen(sealed?: string): string | null {
  if (!sealed) return null;
  try {
    return open(sealed);
  } catch {
    return null;
  }
}

function maskHints(hints: Partial<Record<HintKey, string>>) {
  const name = safeOpen(hints.fullName);
  const dob = safeOpen(hints.dob);
  const pan = safeOpen(hints.pan);

  const preview: Partial<Record<HintKey, string>> = {};
  if (name) {
    preview.fullName = name.length <= 2 ? '***' : `${name.slice(0, 3)}***`;
  }
  if (dob) {
    const digits = dob.replace(/\D/g, '');
    preview.dob =
      digits.length === 8 && /^(19|20)/.test(digits)
        ? `${digits.slice(0, 4)}-**-**`
        : digits.length >= 4
          ? `**/**/${digits.slice(-4)}`
          : '****';
  }
  if (pan) {
    const u = pan.toUpperCase();
    preview.pan = u.length >= 4 ? `${u.slice(0, 2)}***${u.slice(-2)}` : '***';
  }
  return preview;
}

function formatStatus(data: Record<string, any> | undefined) {
  const hints = (data?.statementHints || {}) as Partial<Record<HintKey, string>>;
  const generatorLast = data?.statementGeneratorLast;
  return {
    hasHints: Boolean(hints.fullName || hints.dob || hints.pan),
    fields: {
      fullName: Boolean(hints.fullName),
      dob: Boolean(hints.dob),
      pan: Boolean(hints.pan),
    },
    preview: maskHints(hints),
    lastGeneratorRun: generatorLast
      ? {
          used: Boolean(generatorLast.used),
          triedCount: Number(generatorLast.triedCount ?? 0),
          result: generatorLast.result as 'unlocked' | 'missed' | 'not_needed',
          ...(generatorLast.at ? { at: Number(generatorLast.at) } : {}),
        }
      : undefined,
  };
}

async function cleanupDottedLegacyFields(ref: FirebaseFirestore.DocumentReference) {
  await ref
    .update(
      new FieldPath('statementHints.fullName'),
      FieldValue.delete(),
      new FieldPath('statementHints.dob'),
      FieldValue.delete(),
      new FieldPath('statementHints.pan'),
      FieldValue.delete()
    )
    .catch(() => {});
}

export async function GET(req: NextRequest) {
  const user = await requestUser(req);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  try {
    const snap = await db.collection('gmail_links').doc(user.phone).get();
    return NextResponse.json(formatStatus(snap.data()));
  } catch (e) {
    console.warn('GET statement hints failed:', (e as Error).message);
    return NextResponse.json({ error: 'Could not load statement hints.' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const user = await requestUser(req);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  let body: HintsPayload = {};
  try {
    body = (await req.json()) as HintsPayload;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const ref = db.collection('gmail_links').doc(user.phone);

  try {
    // Never create the link document here: its existence means Gmail is connected
    const snap = await ref.get();
    if (!snap.exists) return NextResponse.json({ error: 'Connect Gmail first.' }, { status: 409 });

    if (body.clear) {
      await ref.set({ statementHints: FieldValue.delete() }, { merge: true });
      await cleanupDottedLegacyFields(ref);
      const cleared = await ref.get();
      return NextResponse.json({ ok: true, ...formatStatus(cleared.data()) });
    }

    if (body.retry) {
      await retryLockedStatements(user.phone);
      const started = Date.now();
      after(() => readInBackground(user.phone, started));
      return NextResponse.json({ ok: true, ...formatStatus(snap.data()) });
    }

    const fullName = normalizeField(body.fullName, 120);
    const dob = normalizeField(body.dob, 32);
    const pan = normalizeField(body.pan, 16)?.toUpperCase() || null;

    if (!fullName && !dob && !pan) {
      return NextResponse.json({ error: 'Type at least one of them.' }, { status: 400 });
    }
    if (dob && !parseDob(dob)) return NextResponse.json({ error: 'Type the date of birth as DD/MM/YYYY, e.g. 14/05/1998.' }, { status: 400 });
    if (pan && !isPan(pan)) return NextResponse.json({ error: 'A PAN looks like ABCDE1234F.' }, { status: 400 });

    const existing = (snap.data()?.statementHints || {}) as Partial<Record<HintKey, string>>;
    const nextHints: Partial<Record<HintKey, string>> = { ...existing };

    if (fullName) nextHints.fullName = seal(fullName);
    if (dob) nextHints.dob = seal(dob);
    if (pan) nextHints.pan = seal(pan);

    await ref.set(
      {
        statementHints: nextHints,
      },
      { merge: true }
    );
    await cleanupDottedLegacyFields(ref);
    await retryLockedStatements(user.phone);

    // Try the locked statements with these straight away
    const started = Date.now();
    after(() => readInBackground(user.phone, started));
    const updated = await ref.get();
    return NextResponse.json({ ok: true, ...formatStatus(updated.data()) });
  } catch (e) {
    console.warn('POST statement hints failed:', (e as Error).message);
    return NextResponse.json({ error: 'Could not save statement hints.' }, { status: 500 });
  }
}
