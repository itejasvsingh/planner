import { useSyncExternalStore } from 'react';
import type { NativeScrollEvent, NativeSyntheticEvent } from 'react-native';

// Shared between the tab screens (which scroll) and the QuickAddBar (rendered once in the tabs layout)
let collapsed = false;
let lastY = 0;
const listeners = new Set<() => void>();

function setCollapsed(next: boolean) {
  if (next === collapsed) return;
  collapsed = next;
  listeners.forEach((l) => l());
}

export function useQuickAddCollapsed() {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => collapsed,
    () => collapsed,
  );
}

export function expandQuickAdd() {
  lastY = 0;
  setCollapsed(false);
}

/** onScroll for tab screens: shrink the quick-add bar while scrolling down, restore on scroll up or near the top. */
export function collapseQuickAddOnScroll(e: NativeSyntheticEvent<NativeScrollEvent>) {
  const y = e.nativeEvent.contentOffset.y;
  const dy = y - lastY;
  lastY = y;
  if (y < 40) setCollapsed(false);
  else if (dy > 6) setCollapsed(true);
  else if (dy < -6) setCollapsed(false);
}

/** "Added Chai ₹40 · Undo", shown above the quick-add bar whichever screen it was added from. */
export type AddedNotice = { text: string; /** What Undo takes back; none = no Undo */ ids: string[]; /** Another button instead of Undo */ action?: { label: string; run: () => void }; /** The typed entry a match is about */ about?: string };
let notice: AddedNotice | null = null;
const noticeListeners = new Set<() => void>();
const undone = new Set<string>();

export function showAdded(next: AddedNotice | null) {
  // Matched to the bank's message before "Added …" could show: that says more
  if (next && !next.about && notice?.about && next.ids.includes(notice.about)) return;
  notice = next;
  noticeListeners.forEach((l) => l());
}

export function useAddedNotice() {
  return useSyncExternalStore(
    (cb) => {
      noticeListeners.add(cb);
      return () => noticeListeners.delete(cb);
    },
    () => notice,
    () => notice,
  );
}

export const markUndone = (id: string) => void undone.add(id);

/** Pins an expense that was saved before the phone knew where it was. Not one that was taken back meanwhile. */
export async function pinLater(
  ids: string[],
  pin: Promise<{ place: { lat: number; lng: number }; placeName?: string } | null>,
  update: (id: string, patch: { place: { lat: number; lng: number }; placeName?: string }, opts: { quiet: true }) => unknown,
) {
  const at = await pin.catch(() => null);
  if (at) for (const id of ids) if (!undone.has(id)) void update(id, { place: at.place, ...(at.placeName ? { placeName: at.placeName } : {}) }, { quiet: true });
}
