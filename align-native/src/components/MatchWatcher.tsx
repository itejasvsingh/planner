import { useEffect, useMemo } from 'react';
import { usePhone } from '@/lib/phone-context';
import { usePlannerItems } from '@/lib/use-planner-items';
import { showAdded } from '@/lib/quick-add-state';
import { matchTyped } from '@/lib/typed-match';

const SOURCE: Record<string, string> = { sms: 'SMS', email: 'email', gmail: 'email', statement: 'statement' };

/**
 * Counts a payment once when you typed it and the bank's message was already here (or both arrived together). The server
 * does the same for messages that come after what you typed (lib/recordTransaction.ts). Waits for the server's list, so a
 * stale copy on this phone never decides. Pairs only you can tell apart are asked about in Money (ReviewSheet).
 */
export default function MatchWatcher() {
  const { phone } = usePhone();
  const { items, synced, joinMatched, separateMatched } = usePlannerItems(phone);
  const pairs = useMemo(() => (synced ? matchTyped(items).sure : []), [items, synced]);

  useEffect(() => {
    if (!pairs.length) return;
    void joinMatched(pairs);
    const [{ typed, bank }] = pairs;
    if (pairs.length > 1) showAdded({ ids: [], text: `${pairs.length} payments you typed matched your bank’s messages, so each counts once` });
    else {
      showAdded({
        ids: [],
        about: typed.id,
        text: `${typed.title} matched your ${bank.bankName ? `${bank.bankName} ` : 'bank’s '}${SOURCE[String(bank.source)] || 'message'} (${bank.title}), so it counts once`,
        action: { label: 'Keep both', run: () => void separateMatched(typed.id) },
      });
    }
  }, [pairs, joinMatched, separateMatched]);

  return null;
}
