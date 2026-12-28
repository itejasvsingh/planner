import { merchantKey } from './merchant-key';

/**
 * The one-tap buttons under the amount on the add screen: what you add by hand most, best match for this time of day
 * first. Payments Align records by itself (SMS, email, statements) are left out: adding them again would count them twice.
 * Pure (tests/quick-picks.test.cjs).
 */
export type QuickPick = { title: string; category: string };

type Item = {
  type?: string; title?: string; category?: string; date?: string | null; createdAt?: unknown; source?: string; autoDetected?: boolean;
  excluded?: boolean; isRecurring?: boolean; isGeneratedRecurring?: boolean; recurringParentId?: string;
};

const AUTOMATIC = new Set(['sms', 'email', 'gmail', 'statement']);
const DAY = 86_400_000;

/** Until there are enough of your own: the usual things at this hour. */
function starters(hour: number): QuickPick[] {
  const food = (title: string) => ({ title, category: 'Food & Dining' });
  const meal = hour >= 5 && hour < 11 ? food('Breakfast') : hour >= 11 && hour < 16 ? food('Lunch') : hour >= 16 && hour < 19 ? food('Snacks') : food('Dinner');
  return [meal, food('Chai'), { title: 'Auto', category: 'Transport' }, { title: 'Groceries', category: 'Groceries' }, { title: 'Petrol', category: 'Transport' }, { title: 'Medicine', category: 'Health' }];
}

function madeAt(createdAt: unknown): number | null {
  const t = createdAt as { seconds?: number; toMillis?: () => number } | string | number | null | undefined;
  if (!t) return null;
  const ms = typeof t === 'string' || typeof t === 'number' ? new Date(t).getTime() : typeof t.toMillis === 'function' ? t.toMillis() : typeof t.seconds === 'number' ? t.seconds * 1000 : NaN;
  return Number.isFinite(ms) ? ms : null;
}

export function quickPicks(items: Item[], now: Date = new Date(), max = 8): QuickPick[] {
  const groups = new Map<string, { title: string; category: string; latest: number; count: number; score: number }>();
  for (const i of items) {
    if (i.type !== 'expense' || i.excluded || i.autoDetected || AUTOMATIC.has(String(i.source || '')) || i.isRecurring || i.isGeneratedRecurring || i.recurringParentId) continue;
    const title = String(i.title || '').trim();
    const key = merchantKey(title);
    if (!key || title.length > 24) continue;
    const day = i.date ? new Date(`${i.date}T12:00:00`).getTime() : NaN;
    const age = (now.getTime() - day) / DAY;
    if (!(age > -1.5 && age < 90)) continue;
    const at = madeAt(i.createdAt);
    let weight = 0.5 ** (Math.max(0, age) / 21);
    // When it was added counts only if that was the day it was spent
    if (at !== null && Math.abs(at - day) < DAY / 2 + 1) {
      const gap = Math.abs(new Date(at).getHours() - now.getHours());
      const apart = Math.min(gap, 24 - gap);
      weight *= apart <= 2 ? 2 : apart <= 4 ? 1.3 : 1;
    }
    const g = groups.get(key) || { title, category: String(i.category || 'Other'), latest: -Infinity, count: 0, score: 0 };
    const when = at ?? day;
    if (when > g.latest) { g.latest = when; g.title = title; g.category = String(i.category || 'Other'); }
    g.count += 1;
    g.score += weight;
    groups.set(key, g);
  }
  // Once isn't a habit
  const own = [...groups.values()].filter((g) => g.count > 1).sort((a, b) => b.score - a.score).map(({ title, category }) => ({ title, category }));
  const seen = new Set(own.map((p) => merchantKey(p.title)));
  return [...own, ...starters(now.getHours()).filter((p) => !seen.has(merchantKey(p.title)))].slice(0, max);
}
