import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import { clearPin, setSecurityEnabled } from '@/lib/auth';
import { withTimeout } from '@/lib/outbox-core';
import { settleOutbox } from '@/lib/outbox';
import { revokeSmsToken } from '@/lib/sms-import';
import { cardsCacheKey, forgetCards } from '@/lib/cards-store';
import { forgetHoldings, holdingsCacheKey } from '@/lib/holdings-store';
import { forgetItems } from '@/lib/use-planner-items';
import { itemsCacheKey, removeItem } from '@/lib/storage';
import { disablePush } from '@/lib/web-push';

/**
 * What logging out leaves on the phone: nothing of the account. Called while still signed in. Bank SMS stop being read
 * (they'd go on being filed under the old account), reminders and web notifications stop, the app lock goes, and saved
 * copies are deleted. Changes the server hasn't received yet are sent first; if there's no connection they stay on the
 * phone, only for this account, and go out when it signs in again.
 */
export async function clearDevice(phone: string | null) {
  if (phone) {
    const sent = await withTimeout(settleOutbox(phone), 6000, false);
    await withTimeout(revokeSmsToken().then(() => true), 5000, false).catch(() => false);
    if (Platform.OS === 'web') await withTimeout(disablePush().then(() => true), 5000, false).catch(() => false);
    if (sent) await removeItem(itemsCacheKey(phone));
    await removeItem(cardsCacheKey(phone));
    await removeItem(holdingsCacheKey(phone));
    forgetItems(phone);
    forgetCards();
    forgetHoldings();
  }
  if (Platform.OS !== 'web') await Notifications.cancelAllScheduledNotificationsAsync().catch(() => {});
  await clearPin();
  await setSecurityEnabled(false);
}
