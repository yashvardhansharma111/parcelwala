/**
 * Google Places / Geocoding — Swiggy-grade address accuracy for India
 * Requires: Places API + Geocoding API enabled on the Google Cloud key
 * Set GOOGLE_MAPS_API_KEY in backend .env (server key, not Android-only)
 */

import axios from "axios";
import { cacheService } from "./cacheService";
import { ENV } from "../config/env";

export type PlaceSuggestion = {
  displayName: string;
  placeId?: string;
  coordinates?: { lat: number; lon: number };
  address: {
    name: string;
    street?: string;
    houseNumber?: string;
    city?: string;
    state?: string;
    postcode?: string;
    country?: string;
  };
  source: "google";
};

export type IndiaCitySuggestion = {
  id: string;
  name: string;
  state?: string;
  country?: string;
  lat?: number;
  lon?: number;
  placeId?: string;
};

const getKey = () =>
  process.env.GOOGLE_MAPS_API_KEY ||
  process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY ||
  (ENV as any).GOOGLE_MAPS_API_KEY ||
  "";

export const isGooglePlacesConfigured = (): boolean => !!getKey().trim();

/**
 * Address autocomplete (India)
 */
export const googleAddressAutocomplete = async (
  query: string,
  limit: number = 8,
  city?: string,
  /** Where the customer is, used to bias results towards their own city. */
  origin?: { lat: number; lon: number }
): Promise<PlaceSuggestion[]> => {
  const key = getKey();
  if (!key) return [];

  // The query is sent as typed. It used to have the city appended
  // (`"${query} ${city}"`), which filters rather than ranks: searching for a
  // landmark in another city returned nothing, because the city name was part
  // of the text being matched. Local-first is a ranking job, not a filter.
  const q = query.trim();
  if (q.length < 2) return [];

  const cacheKey = `gplace:ac:${q}:${limit}:${city || ""}:${
    origin ? `${origin.lat.toFixed(2)},${origin.lon.toFixed(2)}` : ""
  }`;
  const cached = cacheService.get<PlaceSuggestion[]>(cacheKey);
  if (cached) return cached;

  const { data } = await axios.get(
    "https://maps.googleapis.com/maps/api/place/autocomplete/json",
    {
      params: {
        input: q,
        key,
        components: "country:in",
        language: "en",
        // Proximity bias, deliberately without strictbounds: nearby results
        // rank first, but somewhere further away is still reachable.
        ...(origin
          ? { location: `${origin.lat},${origin.lon}`, radius: 30000, origin: `${origin.lat},${origin.lon}` }
          : {}),
      },
      timeout: 8000,
    }
  );

  if (data.status !== "OK" && data.status !== "ZERO_RESULTS") {
    console.warn("[GooglePlaces] autocomplete status:", data.status, data.error_message);
    return [];
  }

  // Google's proximity bias is a hint, not an ordering guarantee, so the
  // customer's own city is pulled to the top explicitly. Stable within each
  // group, so Google's relevance order is otherwise preserved.
  const wanted = (city || "").trim().toLowerCase();
  const ranked = [...(data.predictions || [])];
  if (wanted) {
    const inCity = (p: any) =>
      String(p.description || "").toLowerCase().includes(wanted) ? 0 : 1;
    ranked.sort((a, b) => inCity(a) - inCity(b));
  }

  const predictions = ranked.slice(0, limit);
  const results: PlaceSuggestion[] = predictions.map((p: any) => {
    const main = p.structured_formatting?.main_text || p.description || "";
    const secondary = p.structured_formatting?.secondary_text || "";
    const terms = p.terms || [];
    const cityGuess =
      terms.length >= 2 ? terms[terms.length - 2]?.value : undefined;
    const stateGuess =
      terms.length >= 3 ? terms[terms.length - 1]?.value : undefined;

    return {
      displayName: p.description,
      placeId: p.place_id,
      address: {
        name: main,
        city: cityGuess,
        state: secondary.includes(",") ? secondary.split(",")[0]?.trim() : stateGuess,
        country: "India",
      },
      source: "google" as const,
    };
  });

  cacheService.set(cacheKey, results, 300);
  return results;
};

/**
 * City autocomplete (India) — types=(cities)
 */
export const googleCityAutocomplete = async (
  query: string,
  limit: number = 10
): Promise<IndiaCitySuggestion[]> => {
  const key = getKey();
  if (!key) return [];

  const q = query.trim();
  if (q.length < 2) return [];

  const cacheKey = `gplace:city:${q}:${limit}`;
  const cached = cacheService.get<IndiaCitySuggestion[]>(cacheKey);
  if (cached) return cached;

  const { data } = await axios.get(
    "https://maps.googleapis.com/maps/api/place/autocomplete/json",
    {
      params: {
        input: q,
        key,
        types: "(cities)",
        components: "country:in",
        language: "en",
      },
      timeout: 8000,
    }
  );

  if (data.status !== "OK" && data.status !== "ZERO_RESULTS") {
    console.warn("[GooglePlaces] city status:", data.status, data.error_message);
    return [];
  }

  const results: IndiaCitySuggestion[] = (data.predictions || [])
    .slice(0, limit)
    .map((p: any) => {
      const name = p.structured_formatting?.main_text || p.description;
      const secondary = p.structured_formatting?.secondary_text || "";
      const state = secondary.split(",")[0]?.trim() || undefined;
      return {
        id: p.place_id || name,
        name,
        state,
        country: "India",
        placeId: p.place_id,
      };
    });

  cacheService.set(cacheKey, results, 600);
  return results;
};

/**
 * Place details → full address + lat/lon
 */
export const googlePlaceDetails = async (
  placeId: string
): Promise<{
  displayName: string;
  coordinates: { lat: number; lon: number };
  address: {
    name: string;
    street?: string;
    houseNumber?: string;
    city?: string;
    state?: string;
    postcode?: string;
    country?: string;
  };
} | null> => {
  const key = getKey();
  if (!key || !placeId) return null;

  const cacheKey = `gplace:details:${placeId}`;
  const cached = cacheService.get<any>(cacheKey);
  if (cached) return cached;

  const { data } = await axios.get(
    "https://maps.googleapis.com/maps/api/place/details/json",
    {
      params: {
        place_id: placeId,
        key,
        fields: "geometry,formatted_address,address_component,name",
        language: "en",
      },
      timeout: 8000,
    }
  );

  if (data.status !== "OK" || !data.result) {
    console.warn("[GooglePlaces] details status:", data.status, data.error_message);
    return null;
  }

  const r = data.result;
  const comps: any[] = r.address_components || [];
  const find = (...types: string[]) =>
    comps.find((c) => types.some((t) => c.types?.includes(t)))?.long_name;

  const result = {
    displayName: r.formatted_address || r.name || "",
    coordinates: {
      lat: r.geometry.location.lat,
      lon: r.geometry.location.lng,
    },
    address: {
      name: r.name || find("premise", "point_of_interest") || "",
      houseNumber: find("street_number"),
      street: find("route"),
      city:
        find("locality") ||
        find("administrative_area_level_2") ||
        find("sublocality"),
      state: find("administrative_area_level_1"),
      postcode: find("postal_code"),
      country: find("country") || "India",
    },
  };

  cacheService.set(cacheKey, result, 3600);
  return result;
};

/**
 * Reverse geocode (GPS → address)
 */
export const googleReverseGeocode = async (
  lat: number,
  lon: number
): Promise<{
  name: string;
  houseNumber?: string;
  street?: string;
  address: string;
  city: string;
  state: string;
  pincode: string;
  landmark?: string;
  coordinates: { lat: number; lon: number };
} | null> => {
  const key = getKey();
  if (!key) return null;

  const cacheKey = `gplace:rev:${lat.toFixed(5)}:${lon.toFixed(5)}`;
  const cached = cacheService.get<any>(cacheKey);
  if (cached) return cached;

  const { data } = await axios.get(
    "https://maps.googleapis.com/maps/api/geocode/json",
    {
      params: {
        latlng: `${lat},${lon}`,
        key,
        language: "en",
        result_type: "street_address|premise|route|sublocality|locality",
      },
      timeout: 8000,
    }
  );

  if (data.status !== "OK" || !data.results?.[0]) {
    console.warn("[GooglePlaces] reverse status:", data.status, data.error_message);
    return null;
  }

  const r = data.results[0];
  const comps: any[] = r.address_components || [];
  const find = (...types: string[]) =>
    comps.find((c) => types.some((t) => c.types?.includes(t)))?.long_name;

  const result = {
    name: find("premise", "point_of_interest") || r.formatted_address.split(",")[0],
    houseNumber: find("street_number"),
    street: find("route"),
    address: r.formatted_address,
    city:
      find("locality") ||
      find("administrative_area_level_2") ||
      find("sublocality") ||
      "",
    state: find("administrative_area_level_1") || "",
    pincode: find("postal_code") || "",
    coordinates: { lat, lon },
  };

  cacheService.set(cacheKey, result, 600);
  return result;
};
