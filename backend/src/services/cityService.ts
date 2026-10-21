/**
 * City Service
 * Handles city management and city route pricing
 */

import * as admin from "firebase-admin";
import { db } from "../config/firebase";
import { createError } from "../utils/errorHandler";

/**
 * Launch stages. `live` is the only one that implies the city is taking orders;
 * `planned` and `launching` exist so a city can be set up, staffed and priced
 * before it is switched on.
 */
export type CityStage = "planned" | "launching" | "live" | "paused";

/** One item on the go-live checklist. */
export interface ChecklistItem {
  key: string;
  label: string;
  done: boolean;
  doneAt?: Date | null;
}

/** The standard playbook every new city starts from. */
export const DEFAULT_CHECKLIST: Omit<ChecklistItem, "doneAt">[] = [
  { key: "zone", label: "Service zone drawn and active", done: false },
  { key: "pricing", label: "Pricing preset applied", done: false },
  { key: "riders", label: "Supply target met (riders onboarded & KYC approved)", done: false },
  { key: "test_order", label: "Test order completed end to end", done: false },
  { key: "support", label: "Support number live for this city", done: false },
  { key: "marketing", label: "Launch coupon created", done: false },
];

export interface City {
  id: string;
  name: string;
  state?: string;
  isActive: boolean;
  stage?: CityStage;
  launchDate?: Date | null;
  /** Targets the launch is measured against. */
  targetRiders?: number;
  targetOrdersPerDay?: number;
  /** Pricing preset for this city; falls back to global pricing when unset. */
  baseFare?: number;
  perKmRate?: number;
  minFare?: number;
  checklist?: ChecklistItem[];
  notes?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface CityRoute {
  id: string;
  fromCity: string;
  toCity: string;
  baseFare: number; // Base fare for weight <= 3kg
  heavyFare: number; // Fare for weight >= 5kg
  gstPercent: number;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Create a new city
 */
export const createCity = async (cityData: {
  name: string;
  state?: string;
}): Promise<City> => {
  try {
    // Check if city already exists
    const existingCity = await db
      .collection("cities")
      .where("name", "==", cityData.name.trim())
      .limit(1)
      .get();

    if (!existingCity.empty) {
      throw createError("City already exists", 400);
    }

    const now = new Date();
    const cityRef = db.collection("cities").doc();
    
    const firestoreData: any = {
      name: cityData.name.trim(),
      isActive: true,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    if (cityData.state !== undefined && cityData.state !== null) {
      firestoreData.state = cityData.state.trim();
    }

    await cityRef.set(firestoreData);

    return {
      id: cityRef.id,
      name: cityData.name.trim(),
      state: cityData.state?.trim(),
      isActive: true,
      createdAt: now,
      updatedAt: now,
    };
  } catch (error: any) {
    console.error("Error creating city:", error);
    throw error;
  }
};

/**
 * Get all cities
 */
export const getAllCities = async (): Promise<City[]> => {
  try {
    let snapshot;
    try {
      // Try to use indexed query first
      snapshot = await db
        .collection("cities")
        .where("isActive", "==", true)
        .orderBy("name", "asc")
        .get();
    } catch (indexError: any) {
      // If index doesn't exist, fallback to fetching all and sorting in memory
      if (indexError.code === 9 || indexError.message?.includes("index")) {
        console.warn("[getAllCities] Composite index not found, using fallback query");
        const allSnapshot = await db.collection("cities").get();
        const cities = allSnapshot.docs
          .map((doc) => {
            const data = doc.data();
            return {
              id: doc.id,
              name: data.name,
              state: data.state,
              isActive: data.isActive ?? true,
              createdAt: data.createdAt?.toDate() || new Date(),
              updatedAt: data.updatedAt?.toDate() || new Date(),
            };
          })
          .filter((city) => city.isActive) // Filter active cities
          .sort((a, b) => a.name.localeCompare(b.name)); // Sort by name
        
        return cities;
      }
      throw indexError;
    }

    return snapshot.docs.map((doc) => {
      const data = doc.data();
      return {
        id: doc.id,
        name: data.name,
        state: data.state,
        isActive: data.isActive,
        createdAt: data.createdAt?.toDate() || new Date(),
        updatedAt: data.updatedAt?.toDate() || new Date(),
      };
    });
  } catch (error: any) {
    console.error("Error getting cities:", error);
    throw createError("Failed to get cities", 500);
  }
};

/**
 * Update city
 */
export const updateCity = async (
  cityId: string,
  updates: Partial<{ name: string; state?: string; isActive: boolean }>
): Promise<City> => {
  try {
    const cityDoc = await db.collection("cities").doc(cityId).get();
    if (!cityDoc.exists) {
      throw createError("City not found", 404);
    }

    const updateData: any = {
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    if (updates.name !== undefined) updateData.name = updates.name.trim();
    if (updates.state !== undefined && updates.state !== null) {
      updateData.state = updates.state.trim();
    } else if (updates.state === null) {
      updateData.state = admin.firestore.FieldValue.delete();
    }
    if (updates.isActive !== undefined) updateData.isActive = updates.isActive;

    await db.collection("cities").doc(cityId).update(updateData);

    const updated = await db.collection("cities").doc(cityId).get();
    const data = updated.data()!;
    return {
      id: updated.id,
      name: data.name,
      state: data.state,
      isActive: data.isActive,
      createdAt: data.createdAt?.toDate() || new Date(),
      updatedAt: data.updatedAt?.toDate() || new Date(),
    };
  } catch (error: any) {
    console.error("Error updating city:", error);
    throw error;
  }
};

/**
 * Delete city (soft delete by setting isActive to false)
 */
export const deleteCity = async (cityId: string): Promise<void> => {
  try {
    await updateCity(cityId, { isActive: false });
  } catch (error: any) {
    console.error("Error deleting city:", error);
    throw error;
  }
};

/**
 * Create or update city route pricing
 */
export const upsertCityRoute = async (routeData: {
  fromCity: string;
  toCity: string;
  baseFare: number; // For weight <= 3kg
  heavyFare: number; // For weight >= 5kg
  gstPercent?: number;
}): Promise<CityRoute> => {
  try {
    // Normalize city names (case-insensitive)
    const fromCity = routeData.fromCity.trim();
    const toCity = routeData.toCity.trim();

    // One row per pair, in either direction. The query here only ever matched
    // the exact direction despite the comment, so opening "Ratlam to Jaora" and
    // then "Jaora to Ratlam" created two rows for one leg — and closing one left
    // the other open, so the route stayed bookable while the panel showed it
    // closed. Lookup has always matched both ways, so the second row was pure
    // trap.
    const all = await db.collection("city_routes").get();
    const a = normalizeCityLabel(fromCity);
    const b = normalizeCityLabel(toCity);
    const match = all.docs.find((d) => {
      const x = d.data();
      const f = normalizeCityLabel(x.fromCity);
      const t = normalizeCityLabel(x.toCity);
      return (f === a && t === b) || (f === b && t === a);
    });
    const existingRoute = { empty: !match, docs: match ? [match] : [] };

    const now = new Date();
    const firestoreData: any = {
      fromCity,
      toCity,
      baseFare: routeData.baseFare,
      heavyFare: routeData.heavyFare,
      gstPercent: routeData.gstPercent ?? 18,
      isActive: true,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    if (existingRoute.empty) {
      // Create new route
      const routeRef = db.collection("city_routes").doc();
      firestoreData.createdAt = admin.firestore.FieldValue.serverTimestamp();
      await routeRef.set(firestoreData);

      return {
        id: routeRef.id,
        fromCity,
        toCity,
        baseFare: routeData.baseFare,
        heavyFare: routeData.heavyFare,
        gstPercent: routeData.gstPercent ?? 18,
        isActive: true,
        createdAt: now,
        updatedAt: now,
      };
    } else {
      // Update existing route
      const routeId = existingRoute.docs[0].id;
      await db.collection("city_routes").doc(routeId).update(firestoreData);

      const updated = await db.collection("city_routes").doc(routeId).get();
      const data = updated.data()!;
      return {
        id: updated.id,
        fromCity: data.fromCity,
        toCity: data.toCity,
        baseFare: data.baseFare,
        heavyFare: data.heavyFare,
        gstPercent: data.gstPercent,
        isActive: data.isActive,
        createdAt: data.createdAt?.toDate() || now,
        updatedAt: data.updatedAt?.toDate() || now,
      };
    }
  } catch (error: any) {
    console.error("Error upserting city route:", error);
    throw createError("Failed to create/update city route", 500);
  }
};

/**
 * Get city route pricing
 */
export const getCityRoute = async (
  fromCity: string,
  toCity: string
): Promise<CityRoute | null> => {
  try {
    // Compared with administrative suffixes stripped, so "Ujjain Division" and
    // "Ujjain" are the same place. They arrive as different strings from Google
    // depending on the address, and a plain comparison matched one and refused
    // the other on the very same route.
    const fromCityNorm = normalizeCityLabel(fromCity);
    const toCityNorm = normalizeCityLabel(toCity);

    // Get all active routes and filter in memory for case-insensitive matching
    // This is necessary because Firestore queries are case-sensitive
    const snapshot = await db
      .collection("city_routes")
      .where("isActive", "==", true)
      .get();

    if (snapshot.empty) {
      return null;
    }

    // Find matching route (case-insensitive, bidirectional)
    for (const doc of snapshot.docs) {
      const data = doc.data();
      const storedFromCity = normalizeCityLabel(data.fromCity);
      const storedToCity = normalizeCityLabel(data.toCity);

      // Check both directions
      if (
        (storedFromCity === fromCityNorm && storedToCity === toCityNorm) ||
        (storedFromCity === toCityNorm && storedToCity === fromCityNorm)
      ) {
        console.log(`[getCityRoute] Match found: "${data.fromCity}" -> "${data.toCity}" (normalized: "${storedFromCity}" -> "${storedToCity}")`);
        return {
          id: doc.id,
          fromCity: data.fromCity,
          toCity: data.toCity,
          baseFare: data.baseFare,
          heavyFare: data.heavyFare,
          gstPercent: data.gstPercent,
          isActive: data.isActive,
          createdAt: data.createdAt?.toDate() || new Date(),
          updatedAt: data.updatedAt?.toDate() || new Date(),
        };
      }
    }

    console.log(`[getCityRoute] No route found for: "${fromCity}" -> "${toCity}" (normalized: "${fromCityNorm}" -> "${toCityNorm}")`);
    console.log(`[getCityRoute] Available routes: ${snapshot.docs.map(doc => {
      const routeData = doc.data();
      return `"${routeData.fromCity}" -> "${routeData.toCity}"`;
    }).join(", ")}`);
    return null;
  } catch (error: any) {
    console.error("Error getting city route:", error);
    throw createError("Failed to get city route", 500);
  }
};

/**
 * Get all city routes
 */
/**
 * Every route, or only the open ones.
 *
 * Deleting a route only flips isActive, so an active-only listing hid it from
 * the admin for good — removed by mistake meant gone, with no way to put it
 * back. Booking still asks for active routes only.
 */
export const getAllCityRoutes = async (
  includeInactive = false
): Promise<CityRoute[]> => {
  try {
    const col = db.collection("city_routes");
    const snapshot = includeInactive
      ? await col.get()
      : await col.where("isActive", "==", true).get();

    return snapshot.docs.map((doc) => {
      const data = doc.data();
      return {
        id: doc.id,
        fromCity: data.fromCity,
        toCity: data.toCity,
        baseFare: data.baseFare,
        heavyFare: data.heavyFare,
        gstPercent: data.gstPercent,
        isActive: data.isActive,
        createdAt: data.createdAt?.toDate() || new Date(),
        updatedAt: data.updatedAt?.toDate() || new Date(),
      };
    });
  } catch (error: any) {
    console.error("Error getting city routes:", error);
    throw createError("Failed to get city routes", 500);
  }
};

/**
 * Delete city route
 */
export const deleteCityRoute = async (routeId: string): Promise<void> => {
  try {
    await db.collection("city_routes").doc(routeId).update({
      isActive: false,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  } catch (error: any) {
    console.error("Error deleting city route:", error);
    throw createError("Failed to delete city route", 500);
  }
};


/**
 * Strip an address's city label down to something comparable.
 *
 * Google returns whichever administrative level it happens to hold, so the same
 * place arrives as "Ujjain", "Ujjain Division" or "Ujjain District" depending on
 * the address. Comparing those as plain strings meant a route opened for Ujjain
 * matched some of its own addresses and refused the rest, which reads from the
 * outside as the route not working at all.
 */
const normalizeCityLabel = (raw?: string): string =>
  String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\b(division|district|tehsil|taluk|taluka|mandal|city|municipal|corporation)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/**
 * Map an address's city label onto a city an admin has actually configured.
 *
 * Returns the configured spelling, so everything downstream compares like with
 * like, or null when the label matches nothing we serve.
 */
export const resolveConfiguredCity = async (raw?: string): Promise<string | null> => {
  const label = normalizeCityLabel(raw);
  if (!label) return null;

  const snapshot = await db.collection("cities").get();
  const configured = snapshot.docs
    .map((d) => String((d.data() as any).name || ""))
    .filter(Boolean)
    .map((name) => ({ name, norm: normalizeCityLabel(name) }))
    .filter((c) => c.norm);

  const exact = configured.find((c) => c.norm === label);
  if (exact) return exact.name;

  // "Ujjain Division" once the suffix is gone is just "ujjain", but a village
  // label can still carry its city inside it. Whole words only — a substring
  // test would let "Jaorakhurd" pass as "Jaora".
  const words = new Set(label.split(" "));
  const contained = configured.find((c) =>
    c.norm.split(" ").every((w) => words.has(w))
  );
  return contained ? contained.name : null;
};

/**
 * Does this city sit at either end of an open intercity leg?
 *
 * Serviceability for intercity is a property of a pair, not of a point, so an
 * address picker checking one end at a time cannot ask the real question. This
 * is the closest honest answer it can get: is this city connected to anywhere.
 * The pair itself is checked when the booking is created.
 */
export const cityHasOpenRoute = async (rawCity?: string): Promise<boolean> => {
  const city = await resolveConfiguredCity(rawCity);
  if (!city) return false;
  const want = city.trim().toLowerCase();
  const routes = await getAllCityRoutes();
  return routes.some(
    (r) =>
      String(r.fromCity).trim().toLowerCase() === want ||
      String(r.toCity).trim().toLowerCase() === want
  );
};
