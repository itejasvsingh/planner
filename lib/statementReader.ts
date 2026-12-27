import { syncGmail } from './gmail';

/**
 * Opens new statements with the saved passwords, within what's left of a request started at `started`. If Gmail is
 * already being checked (opening the app does that), it waits for that check instead of giving up until the next one.
 */
export async function readInBackground(phone: string, started: number) {
  try {
    for (;;) {
      const r = await syncGmail(phone, started + 55_000, { statements: 30, only: 'statements' });
      if (!r.busy || Date.now() - started > 35_000) return;
      await new Promise((done) => setTimeout(done, 4_000));
    }
  } catch (e) {
    console.warn('Background statement read:', (e as Error).message);
  }
}
