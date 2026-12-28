import { geoSupported, quietPosition } from '@/lib/geo';
import { autoPinEnabled, nearestSaved } from '@/lib/places-store';
import type { LatLng } from '@/lib/places';

/**
 * Where you are right now, for pinning a new expense. Never throws: with automatic pinning off, no location
 * permission, or no fix it resolves to null and the expense is simply saved without a place (add or change it later).
 * Nothing pops up over the form; `ask` (once the expense is saved) lets the phone ask for permission, the first time only.
 */
export async function autoPlace(ask = false): Promise<{ place: LatLng; placeName?: string } | null> {
  try {
    if (!geoSupported() || !(await autoPinEnabled())) return null;
    const place = await quietPosition(ask);
    if (!place) return null;
    const near = await nearestSaved(place);
    return near ? { place, placeName: near.name } : { place };
  } catch {
    return null;
  }
}

/** After saving: the place found meanwhile, or found now if the phone still has to ask for permission. */
export const placeAfterSaving = (found: ReturnType<typeof autoPlace>) => found.then((r) => r || autoPlace(true));
