/**
 * The customer's current city and coordinates, for biasing address search.
 *
 * Address suggestions used to come back in Google's raw order, so someone in
 * Ujjain typing a common street name saw results from across India before their
 * own city. Every search box now shares one answer to "where is this person",
 * resolved once per app run rather than per keystroke.
 *
 * Cached in AsyncStorage so the first search after a cold start is already
 * biased instead of waiting on GPS, and refreshed in the background.
 */

import { useEffect, useState } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";

const KEY = "pw_current_city_v1";
/** A city does not change often; a stale bias is still better than none. */
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

export type CurrentPlace = {
  city?: string;
  lat?: number;
  lon?: number;
};

let inFlight: Promise<CurrentPlace> | null = null;
let memo: CurrentPlace | null = null;

const resolve = async (): Promise<CurrentPlace> => {
  try {
    const Location = await import("expo-location");
    const { status } = await Location.getForegroundPermissionsAsync();
    // Deliberately does not prompt: biasing search is not worth a permission
    // dialog the customer did not ask for. If they granted it elsewhere we use it.
    if (status !== "granted") return {};

    const pos =
      (await Location.getLastKnownPositionAsync({ maxAge: 30 * 60 * 1000 })) ??
      (await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Low }));
    if (!pos) return {};

    const place: CurrentPlace = {
      lat: pos.coords.latitude,
      lon: pos.coords.longitude,
    };

    try {
      const { getAddressDetails } = await import("../services/addressService");
      const d = await getAddressDetails(place.lat!, place.lon!);
      if (d?.city) place.city = d.city;
    } catch {
      // Coordinates alone still give Google a proximity bias.
    }

    await AsyncStorage.setItem(
      KEY,
      JSON.stringify({ ...place, at: Date.now() })
    ).catch(() => {});
    return place;
  } catch {
    return {};
  }
};

/** Shared across callers so ten search boxes do not trigger ten GPS reads. */
export const getCurrentPlace = async (): Promise<CurrentPlace> => {
  if (memo) return memo;

  try {
    const raw = await AsyncStorage.getItem(KEY);
    if (raw) {
      const saved = JSON.parse(raw);
      if (saved?.at && Date.now() - saved.at < MAX_AGE_MS) {
        memo = { city: saved.city, lat: saved.lat, lon: saved.lon };
        // Refresh behind the scenes; the cached answer is good enough to use now.
        void resolve().then((fresh) => {
          if (fresh.city || fresh.lat != null) memo = fresh;
        });
        return memo;
      }
    }
  } catch {
    /* fall through to a live lookup */
  }

  if (!inFlight) {
    inFlight = resolve().finally(() => {
      inFlight = null;
    });
  }
  memo = await inFlight;
  return memo;
};

export function useCurrentCity(): CurrentPlace {
  const [place, setPlace] = useState<CurrentPlace>(memo ?? {});

  useEffect(() => {
    let cancelled = false;
    getCurrentPlace().then((p) => {
      if (!cancelled) setPlace(p);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return place;
}
