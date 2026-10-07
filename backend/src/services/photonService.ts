/**
 * Photon Service
 * Address autocomplete using Photon API + optional static addresses
 * Biased by selected city (no longer locked to Ratlam only)
 */

import axios from "axios";
import { cacheService } from "./cacheService";
import * as fs from "fs";
import * as path from "path";

interface PhotonFeature {
  geometry: {
    coordinates: [number, number];
    type: string;
  };
  properties: {
    name: string;
    country?: string;
    state?: string;
    city?: string;
    postcode?: string;
    street?: string;
    road?: string;
    housenumber?: string;
    osm_key?: string;
    osm_value?: string;
  };
  type: string;
}

interface PhotonResponse {
  features: PhotonFeature[];
}

interface AutocompleteSuggestion {
  displayName: string;
  coordinates: {
    lat: number;
    lon: number;
  };
  address: {
    name: string;
    street?: string;
    houseNumber?: string;
    city?: string;
    state?: string;
    postcode?: string;
    country?: string;
  };
  source?: "static" | "photon" | "nominatim";
}

interface StaticAddress {
  city: string;
  address: string;
  addressType: string;
  title: string;
  latitude: number;
  longitude: number;
  placeId?: string;
  placeIdProvider?: string;
}

/** Approximate city centers for Photon location bias */
const CITY_CENTERS: Record<string, { lat: number; lon: number }> = {
  ratlam: { lat: 23.3315, lon: 75.0369 },
  jaora: { lat: 23.6373, lon: 75.1271 },
  indore: { lat: 22.7196, lon: 75.8577 },
  ujjain: { lat: 23.1765, lon: 75.7885 },
  mandsaur: { lat: 24.0734, lon: 75.0699 },
  neemuch: { lat: 24.4738, lon: 74.874 },
};

const loadStaticAddresses = (): StaticAddress[] => {
  try {
    const possiblePaths = [
      path.join(__dirname, "../../data/ratlam-addresses.json"),
      path.join(process.cwd(), "data/ratlam-addresses.json"),
      path.join(process.cwd(), "backend/data/ratlam-addresses.json"),
      path.join(__dirname, "../data/ratlam-addresses.json"),
    ];

    for (const filePath of possiblePaths) {
      try {
        if (fs.existsSync(filePath)) {
          const fileContent = fs.readFileSync(filePath, "utf-8");
          return JSON.parse(fileContent) as StaticAddress[];
        }
      } catch {
        /* try next */
      }
    }

    console.warn("Static addresses file not found. Using Photon API only.");
    return [];
  } catch (error: any) {
    console.error("Error loading static addresses:", error.message);
    return [];
  }
};

const searchStaticAddresses = (
  query: string,
  staticAddresses: StaticAddress[],
  limit: number = 5,
  city?: string
): AutocompleteSuggestion[] => {
  const cityLower = city?.trim().toLowerCase();
  const scoped = cityLower
    ? staticAddresses.filter((a) => a.city?.toLowerCase().includes(cityLower))
    : staticAddresses;

  if (!query || query.trim().length === 0) {
    return scoped.slice(0, limit).map((addr) => ({
      displayName: addr.address,
      coordinates: { lat: addr.latitude, lon: addr.longitude },
      address: {
        name: addr.title || addr.address.split(",")[0] || "",
        city: addr.city,
        state: "Madhya Pradesh",
        postcode: "",
      },
      source: "static" as const,
    }));
  }

  const queryLower = query.toLowerCase().trim();
  const matches: { address: StaticAddress; score: number }[] = [];

  for (const addr of scoped) {
    let score = 0;
    const titleLower = (addr.title || "").toLowerCase();
    const addressLower = addr.address.toLowerCase();

    if (titleLower.includes(queryLower)) score += 100;
    else if (titleLower.startsWith(queryLower)) score += 80;
    if (addressLower.includes(queryLower)) score += 50;

    const queryWords = queryLower.split(/\s+/);
    queryWords.forEach((word) => {
      if (titleLower.includes(word)) score += 20;
      if (addressLower.includes(word)) score += 10;
    });

    if (score > 0) matches.push({ address: addr, score });
  }

  return matches
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((match) => ({
      displayName: match.address.address,
      coordinates: {
        lat: match.address.latitude,
        lon: match.address.longitude,
      },
      address: {
        name: match.address.title || match.address.address.split(",")[0] || "",
        city: match.address.city,
        state: "Madhya Pradesh",
        postcode: "",
      },
      source: "static" as const,
    }));
};

const matchesCity = (feature: PhotonFeature, city?: string): boolean => {
  if (!city?.trim()) return true;
  const cityLower = city.trim().toLowerCase();
  const props = feature.properties;
  const hay = [
    props.city,
    props.state,
    props.name,
    props.street,
    props.road,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return hay.includes(cityLower);
};

/**
 * Get address autocomplete suggestions, optionally biased to a service city
 */
export const getAutocompleteSuggestions = async (
  query: string,
  limit: number = 5,
  city?: string
): Promise<AutocompleteSuggestion[]> => {
  try {
    const cityKey = city?.trim() || "";
    const cacheKey = `photon:${query}:${limit}:${cityKey}`;
    const cached = cacheService.get<AutocompleteSuggestion[]>(cacheKey);
    if (cached) return cached;

    if (!query || query.trim().length === 0) {
      const staticAddresses = loadStaticAddresses();
      return searchStaticAddresses("", staticAddresses, limit, city);
    }

    const staticAddresses = loadStaticAddresses();
    const staticResults = searchStaticAddresses(
      query,
      staticAddresses,
      limit,
      city
    );

    const remainingLimit = Math.max(0, limit - staticResults.length);
    let photonResults: AutocompleteSuggestion[] = [];

    if (remainingLimit > 0) {
      try {
        const queryWithCity = cityKey
          ? `${query.trim()} ${cityKey}`
          : query.trim();

        const center = cityKey
          ? CITY_CENTERS[cityKey.toLowerCase()]
          : undefined;

        const params: Record<string, string> = {
          q: queryWithCity,
          limit: String(Math.max(remainingLimit * 4, 10)),
          lang: "en",
        };
        if (center) {
          params.lat = String(center.lat);
          params.lon = String(center.lon);
        }

        const response = await axios.get<PhotonResponse>(
          "https://photon.komoot.io/api/",
          { params, timeout: 8000 }
        );

        if (response.data?.features) {
          const preferred = response.data.features.filter(
            (f) => f.geometry?.coordinates && matchesCity(f, cityKey)
          );
          const fallback = response.data.features.filter(
            (f) => f.geometry?.coordinates && !matchesCity(f, cityKey)
          );
          const ordered = [...preferred, ...fallback].slice(0, remainingLimit);

          photonResults = ordered.map((feature) => {
            const [lon, lat] = feature.geometry.coordinates;
            const props = feature.properties;
            const parts: string[] = [];
            if (props.name) parts.push(props.name);
            if (props.street && props.housenumber) {
              parts.push(`${props.housenumber} ${props.street}`);
            } else if (props.street) {
              parts.push(props.street);
            }
            if (props.city) parts.push(props.city);
            if (props.state) parts.push(props.state);
            if (props.postcode) parts.push(props.postcode);

            return {
              displayName: parts.join(", ") || props.name || "Unknown Location",
              coordinates: { lat, lon },
              address: {
                name: props.name || "",
                street: props.street || props.road,
                houseNumber: props.housenumber,
                city: props.city || cityKey || undefined,
                state: props.state,
                postcode: props.postcode,
                country: props.country,
              },
              source: "photon" as const,
            };
          });
        }
      } catch (error: any) {
        console.error("Error fetching Photon results:", error.message);
      }
    }

    const suggestions = [...staticResults, ...photonResults].slice(0, limit);
    const uniqueSuggestions: AutocompleteSuggestion[] = [];
    const seenCoords = new Set<string>();

    for (const suggestion of suggestions) {
      const coordKey = `${Math.round(suggestion.coordinates.lat * 1000)}_${Math.round(suggestion.coordinates.lon * 1000)}`;
      if (!seenCoords.has(coordKey)) {
        seenCoords.add(coordKey);
        uniqueSuggestions.push(suggestion);
      }
    }

    cacheService.set(cacheKey, uniqueSuggestions, 300);
    return uniqueSuggestions;
  } catch (error: any) {
    console.error("Error fetching Photon autocomplete:", error.message);
    throw new Error("Failed to fetch address suggestions");
  }
};

/**
 * Nominatim (OSM) reverse geocode — free fallback when Google Geocoding API is unavailable
 */
export const nominatimReverseGeocode = async (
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
  coordinates: { lat: number; lon: number };
} | null> => {
  const cacheKey = `nominatim:rev:${lat.toFixed(5)}:${lon.toFixed(5)}`;
  const cached = cacheService.get<any>(cacheKey);
  if (cached) return cached;

  try {
    const { data } = await axios.get("https://nominatim.openstreetmap.org/reverse", {
      params: {
        lat,
        lon,
        format: "json",
        addressdetails: 1,
        "accept-language": "en",
      },
      timeout: 8000,
      headers: { "User-Agent": "ParcelWallah/1.0 (delivery app)" },
    });

    if (!data?.display_name) return null;

    const a: Record<string, string> = data.address || {};
    const result = {
      name:
        a.amenity ||
        a.shop ||
        a.building ||
        a.hotel ||
        data.display_name.split(",")[0].trim(),
      houseNumber: a.house_number || undefined,
      street: a.road || a.footway || a.pedestrian || undefined,
      address: data.display_name,
      city: a.city || a.town || a.village || a.county || "",
      state: a.state || "",
      pincode: a.postcode || "",
      coordinates: { lat, lon },
    };

    cacheService.set(cacheKey, result, 600);
    return result;
  } catch (e: any) {
    console.error("[Nominatim] reverse geocode failed:", e.message);
    return null;
  }
};

export type IndiaCitySuggestion = {
  id: string;
  name: string;
  state?: string;
  country?: string;
  lat?: number;
  lon?: number;
};

/**
 * Debounced city search across India (Photon)
 * GET /map/cities/autocomplete?q=
 */
export const searchIndiaCities = async (
  query: string,
  limit: number = 10
): Promise<IndiaCitySuggestion[]> => {
  const q = query.trim();
  if (q.length < 2) return [];

  const cacheKey = `india-cities:${q.toLowerCase()}:${limit}`;
  const cached = cacheService.get<IndiaCitySuggestion[]>(cacheKey);
  if (cached) return cached;

  try {
    const response = await axios.get<PhotonResponse>(
      "https://photon.komoot.io/api/",
      {
        params: {
          q: `${q}, India`,
          limit: String(Math.max(limit * 3, 15)),
          lang: "en",
          // Bias toward India
          lat: "22.9734",
          lon: "78.6569",
        },
        timeout: 8000,
      }
    );

    const placeTypes = new Set([
      "city",
      "town",
      "village",
      "hamlet",
      "municipality",
      "county",
      "state",
      "district",
    ]);

    const seen = new Set<string>();
    const results: IndiaCitySuggestion[] = [];

    for (const feature of response.data?.features || []) {
      const props = feature.properties || {};
      const country = (props.country || "").toLowerCase();
      const name = (props.name || "").trim();
      if (!name || name.length < 2) continue;

      const osmValue = (props.osm_value || "").toLowerCase();

      const looksLikePlace =
        placeTypes.has(osmValue) ||
        (!props.street && !props.housenumber && !props.road);

      if (!looksLikePlace) continue;

      if (
        props.country &&
        !country.includes("india") &&
        country !== "in" &&
        !country.includes("भारत")
      ) {
        continue;
      }

      const state = props.state || "";
      const key = `${name.toLowerCase()}|${state.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const [lon, lat] = feature.geometry?.coordinates || [];
      results.push({
        id: key,
        name,
        state: state || undefined,
        country: props.country || "India",
        lat: typeof lat === "number" ? lat : undefined,
        lon: typeof lon === "number" ? lon : undefined,
      });

      if (results.length >= limit) break;
    }

    cacheService.set(cacheKey, results, 600);
    return results;
  } catch (error: any) {
    console.error("Error searching India cities:", error.message);
    throw new Error("Failed to search cities");
  }
};

