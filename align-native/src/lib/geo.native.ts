import * as Location from 'expo-location';
import type { LatLng } from '@/lib/places';

/**
 * The phone's location in the Android app, asked for only when you tap "Use my location" on a transaction
 * (while-in-use permission; nothing runs in the background).
 */
export const geoSupported = () => true;

export async function getPosition(): Promise<LatLng> {
  const perm = await Location.requestForegroundPermissionsAsync();
  if (perm.status !== 'granted') throw new Error('Location is off for Align. Allow it in your phone’s settings, then try again.');
  try {
    const p = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
    return { lat: p.coords.latitude, lng: p.coords.longitude };
  } catch {
    throw new Error('Couldn’t get your location. Check that Location is on and try again.');
  }
}

/**
 * The same for automatic pinning, which must never get in the way: no "turn on Location" pop-up, and permission is asked
 * for only with `ask`, only the first time ever. Null when it can't be known quietly.
 */
export async function quietPosition(ask: boolean): Promise<LatLng | null> {
  let perm = await Location.getForegroundPermissionsAsync();
  if (perm.status === 'undetermined' && ask) perm = await Location.requestForegroundPermissionsAsync();
  if (perm.status !== 'granted' || !(await Location.hasServicesEnabledAsync())) return null;
  const p = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced, mayShowUserSettingsDialog: false });
  return { lat: p.coords.latitude, lng: p.coords.longitude };
}
