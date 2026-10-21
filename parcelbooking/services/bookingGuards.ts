/**
 * Pre-booking checks shared by both booking flows.
 *
 * These live here rather than in a screen because there are two entry points
 * (hyperlocal and intercity) and having the rules in one of them is how they
 * silently diverged before. Both the server re-checks everything at creation —
 * these exist so the customer finds out before filling in the rest of the form.
 */

import * as Location from "expo-location";
import { checkServiceability } from "./addressService";
import { haversineMeters } from "../utils/distance";
import type { SenderLocation } from "../store/bookingDraftStore";

/** Distance past which the pickup is clearly not where the customer is standing.
 *
 *  This is NOT a limit. Booking a pickup in another city is legitimate — sending
 *  a parcel from your home town while travelling, or arranging one for family —
 *  so nothing here blocks a booking. The threshold only decides whether to ask
 *  "is this the right address?", which catches a mis-tapped autocomplete result.
 *  Keep in sync with REMOTE_PICKUP_M in the backend's bookingService.ts. */
export const PICKUP_RADIUS_M = 200;

/** Cap on how much slack a reported GPS accuracy can buy. */
const MAX_ACCURACY_ALLOWANCE_M = 150;

export type Coords = { lat: number; lon: number };

export type SenderCheck = {
  /** Best-effort GPS fix, or null when it was denied or unavailable. */
  fix: SenderLocation | null;
  /** Metres from the customer to the pickup point; null without a fix. */
  distanceM: number | null;
  /** True when the customer is plainly not at the pickup. A prompt, not an error. */
  farFromPickup: boolean;
};

/**
 * Measure how far the customer is from the pickup point.
 *
 * GPS is best-effort. It used to be mandatory and a denied permission blocked
 * booking outright, which is the wrong trade now that out-of-town pickups are
 * allowed: no fix simply means we cannot tell, so we say nothing and let the
 * booking through. The fix is still returned when available because the server
 * records it for fraud review.
 *
 * The phone's own accuracy widens the allowance so an honest ±70m indoor fix
 * doesn't prompt someone who really is standing in the right place.
 */
export const checkSenderAtPickup = async (coords: Coords): Promise<SenderCheck> => {
  const none: SenderCheck = { fix: null, distanceM: null, farFromPickup: false };

  let pos;
  try {
    const { status } = await Location.requestForegroundPermissionsAsync();
    if (status !== "granted") return none;

    // A cached fix first. getCurrentPositionAsync with High accuracy can sit for
    // 5-15s waiting on satellites, and the customer sees a dead Continue button
    // the whole time. Since this result only decides whether to show a prompt,
    // last-known is plenty — and the whole thing is capped so a cold GPS can
    // never hold up the booking.
    pos = await Location.getLastKnownPositionAsync({ maxAge: 5 * 60 * 1000 });
    if (!pos) {
      pos = await Promise.race([
        Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
      ]);
    }
    if (!pos) return none;
  } catch {
    return none;
  }

  const fix: SenderLocation = {
    lat: pos.coords.latitude,
    lon: pos.coords.longitude,
    accuracyM: pos.coords.accuracy ?? undefined,
  };

  const allowanceM =
    PICKUP_RADIUS_M + Math.min(pos.coords.accuracy ?? 0, MAX_ACCURACY_ALLOWANCE_M);
  const distanceM = haversineMeters(fix.lat, fix.lon, coords.lat, coords.lon);

  return { fix, distanceM, farFromPickup: distanceM > allowanceM };
};

/** "34.5 km" / "450 m" — raw metres read as noise at any real distance. */
export const formatDistance = (metres: number): string =>
  metres >= 1000 ? `${(metres / 1000).toFixed(1)} km` : `${Math.round(metres)} m`;

/**
 * Returns the first point outside the service area, or null if all are fine.
 * A failed lookup counts as serviceable — the server makes the binding call, so a
 * network blip here must not block a legitimate booking.
 */
export const firstUnserviceable = async (
  serviceType: string | undefined,
  ...points: { label: string; coords: Coords | null; city?: string }[]
): Promise<{ label: string; blockedBy?: string } | null> => {
  // Checked together, not in sequence: these are independent network round trips
  // and running them back to back doubled the wait on the Continue button. The
  // "first" in the name still holds — results are read in argument order, so
  // pickup is still reported before drop.
  const results = await Promise.all(
    points.map(async (p) => {
      if (!p.coords) return null;
      try {
        const res = await checkServiceability(
          p.coords.lat,
          p.coords.lon,
          serviceType,
          p.city
        );
        return res.serviceable ? null : { label: p.label, blockedBy: res.blockedBy };
      } catch {
        return null; // a network blip must not block a legitimate booking
      }
    })
  );
  return results.find(Boolean) ?? null;
};

/** Message shown when a pickup or drop falls outside the service area. */
export const unserviceableMessage = (out: { label: string; blockedBy?: string }) =>
  out.blockedBy
    ? `We don't deliver in ${out.blockedBy}. Please pick a different ${out.label} address.`
    : `Sorry, we don't serve this ${out.label} location yet. Please choose an address inside our service area.`;
