import { NextRequest, NextResponse } from 'next/server';
import { requestUser } from '../../../../lib/requestUser';
import { db, FieldValue } from '../../../../lib/firebase';
import { seal } from '../../../../lib/secretBox';

type HintsPayload = {
  fullName?: string | null;
  dob?: string | null;
  pan?: string | null;
  clear?: boolean;
};

function normalizeField(val: unknown, maxLen: number): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLen);
}

export async function GET(req: NextRequest) {
  const user = await requestUser(req);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const snap = await db.collection('gmail_links').doc(user.phone).get();
  const hints = (snap.data()?.statementHints || {}) as Record<string, string>;
  const generatorLast = snap.data()?.statementGeneratorLast;

  return NextResponse.json({
    hasHints: Boolean(hints.fullName || hints.dob || hints.pan),
    fields: {
      fullName: Boolean(hints.fullName),
      dob: Boolean(hints.dob),
      pan: Boolean(hints.pan),
    },
    lastGeneratorRun: generatorLast
      ? {
          used: generatorLast.used,
          triedCount: generatorLast.triedCount,
          result: generatorLast.result,
          at: generatorLast.at,
        }
      : undefined,
  });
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

  if (body.clear) {
    await ref.set({ statementHints: FieldValue.delete() }, { merge: true });
    return NextResponse.json({
      ok: true,
      hasHints: false,
      fields: { fullName: false, dob: false, pan: false },
    });
  }

  const fullName = normalizeField(body.fullName, 120);
  const dob = normalizeField(body.dob, 32);
  const pan = normalizeField(body.pan, 16)?.toUpperCase() || null;

  const patch: Record<string, unknown> = {};
  const setOrDelete = (key: 'fullName' | 'dob' | 'pan', value: string | null) => {
    patch[`statementHints.${key}`] = value ? seal(value) : FieldValue.delete();
  };

  setOrDelete('fullName', fullName);
  setOrDelete('dob', dob);
  setOrDelete('pan', pan);

  await ref.set(patch, { merge: true });

  return NextResponse.json({
    ok: true,
    hasHints: Boolean(fullName || dob || pan),
    fields: {
      fullName: Boolean(fullName),
      dob: Boolean(dob),
      pan: Boolean(pan),
    },
  });
}