import AsyncStorage from '@react-native-async-storage/async-storage';

/** "Forgot PIN" was tapped: once the emailed code signs the person in, they go straight to choosing a new PIN. */
const KEY = 'pendingPinReset';

let pending = false;
let loaded = false;

export async function loadPendingPinReset(): Promise<boolean> {
  if (loaded) return pending;
  try {
    pending = (await AsyncStorage.getItem(KEY)) === 'true';
  } catch {
    pending = false;
  }
  loaded = true;
  return pending;
}

export function isPendingPinResetSync(): boolean {
  return pending;
}

export async function setPendingPinReset(next: boolean): Promise<void> {
  pending = next;
  loaded = true;
  try {
    if (next) await AsyncStorage.setItem(KEY, 'true');
    else await AsyncStorage.removeItem(KEY);
  } catch { /* kept in memory */ }
}
