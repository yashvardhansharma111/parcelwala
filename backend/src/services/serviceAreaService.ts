/**
 * Service areas — where ParcelWalah operates.
 *
 * This is an allowlist and the inverse of restrictedAreas: a location is
 * serviceable only if it falls inside one of these circles. The two work
 * together — a service area opens a city up, a restricted area carves a hole
 * back out of it.
 *
 * Deliberate fallback: with no active areas configured the whole system is
 * treated as serviceable. Enforcement switches on only once an admin saves the
 * first boundary, so deploying this cannot strand live bookings.
 */

import { db } from "../config/firebase";
import * as admin from "firebase-admin";
import { calculateDistance } from "./distanceService";

export interface ServiceArea {
  id: string;
  name: string;
  city?: string;
  lat: number;
  lon: number;
  radiusKm: number;
  isActive: boolean;
  createdAt: any;
  updatedAt: any;
}

export const getAllServiceAreas = async (): Promise<ServiceArea[]> => {
  const snap = await db.collection("serviceAreas").orderBy("createdAt", "desc").get();
  return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() } as ServiceArea));
};

export const createServiceArea = async (
  name: string,
  lat: number,
  lon: number,
  radiusKm: number,
  city?: string,
  isActive = true
): Promise<ServiceArea> => {
  const now = admin.firestore.FieldValue.serverTimestamp();
  const ref = await db.collection("serviceAreas").add({
    name,
    city: city || null,
    lat,
    lon,
    radiusKm,
    isActive,
    createdAt: now,
    updatedAt: now,
  });
  const doc = await ref.get();
  return { id: doc.id, ...doc.data() } as ServiceArea;
};

export const updateServiceArea = async (
  id: string,
  updates: Partial<Pick<ServiceArea, "name" | "city" | "lat" | "lon" | "radiusKm" | "isActive">>
): Promise<void> => {
  await db.collection("serviceAreas").doc(id).update({
    ...updates,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
};

export const deleteServiceArea = async (id: string): Promise<void> => {
  await db.collection("serviceAreas").doc(id).delete();
};

export type ServiceabilityResult = {
  serviceable: boolean;
  /** Name of the matched service area, when serviceable. */
  areaName?: string;
  /** Set when a restricted zone inside a service area blocked the point. */
  blockedBy?: string;
  /** True when no boundaries are configured, so nothing was actually checked. */
  unconfigured?: boolean;
};

/**
 * A point is serviceable when it sits inside an active service area and outside
 * every active restricted area.
 */
export const isLocationServiceable = async (
  lat: number,
  lon: number
): Promise<ServiceabilityResult> => {
  if (typeof lat !== "number" || typeof lon !== "number" ||
      !Number.isFinite(lat) || !Number.isFinite(lon)) {
    return { serviceable: true, unconfigured: true };
  }

  const snap = await db.collection("serviceAreas").where("isActive", "==", true).get();

  // Nothing configured yet — the feature is effectively off.
  if (snap.empty) return { serviceable: true, unconfigured: true };

  let matched: string | undefined;
  for (const doc of snap.docs) {
    const area = doc.data();
    const dist = calculateDistance({ lat, lon }, { lat: area.lat, lon: area.lon });
    if (dist <= area.radiusKm) {
      matched = area.name;
      break;
    }
  }

  if (!matched) return { serviceable: false };

  // Inside the city, but possibly inside a carve-out within it.
  const { isLocationRestricted } = await import("./restrictedAreaService");
  const restricted = await isLocationRestricted(lat, lon);
  if (restricted.restricted) {
    return { serviceable: false, blockedBy: restricted.areaName };
  }

  return { serviceable: true, areaName: matched };
};
