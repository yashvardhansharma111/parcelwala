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

export type GeoPoint = { lat: number; lon: number };

export interface ServiceArea {
  id: string;
  name: string;
  city?: string;
  /**
   * Which service this boundary governs.
   *
   * The two are different businesses drawn on the same map. Hyperlocal needs a
   * tight boundary because a rider covers it on one trip; intercity only needs
   * to know which towns are endpoints. One shared boundary meant widening the
   * map for an intercity route also opened hyperlocal to it.
   *
   * "both" is the default so areas drawn before this behave exactly as before.
   */
  serviceType?: "hyperlocal" | "intercity" | "both";
  /**
   * "circle" (lat/lon/radiusKm), "polygon" (drawn boundary), or "hexes"
   * (cells painted on a grid).
   */
  type?: "circle" | "polygon" | "hexes";
  /** Circle centre. Also used as the map focus for a polygon. */
  lat: number;
  lon: number;
  radiusKm: number;
  /** Ordered vertices for a polygon area. Closing vertex is implied. */
  polygon?: GeoPoint[];
  /**
   * One ring per painted hex.
   *
   * The grid itself lives in the editor; what reaches the server is just the
   * shapes, so a point check here is the same ray cast it has always been and
   * the server needs no idea what a hex is. `hexes` is the editor's own record
   * of which cells are on, kept so an area can be opened and painted again.
   *
   * Each ring is wrapped in an object because Firestore rejects an array whose
   * elements are themselves arrays.
   */
  cells?: { points: GeoPoint[] }[];
  hexes?: { q: number; r: number }[];
  hexSizeKm?: number;
  isActive: boolean;
  createdAt: any;
  updatedAt: any;
}

/**
 * Ray casting: count how many times a ray from the point crosses the polygon's
 * edges. An odd count means the point is inside.
 *
 * Longitude/latitude are treated as plane coordinates. Over a city-sized
 * boundary the distortion is far smaller than the precision anyone draws a
 * geofence with, and unlike the haversine path this needs no projection.
 */
export const isPointInPolygon = (point: GeoPoint, polygon: GeoPoint[]): boolean => {
  if (!Array.isArray(polygon) || polygon.length < 3) return false;

  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].lon;
    const yi = polygon[i].lat;
    const xj = polygon[j].lon;
    const yj = polygon[j].lat;

    const straddles = yi > point.lat !== yj > point.lat;
    if (!straddles) continue;

    // Longitude of the edge at this latitude.
    const crossLon = ((xj - xi) * (point.lat - yi)) / (yj - yi) + xi;
    if (point.lon < crossLon) inside = !inside;
  }
  return inside;
};

/** True when the point falls inside this area, whatever shape it is. */
export const isPointInArea = (point: GeoPoint, area: Partial<ServiceArea>): boolean => {
  // Painted cells: inside any one of them is inside the area. Checked before
  // the polygon branch because a hex area carries no single outline.
  if (area.type === "hexes" && area.cells?.length) {
    return area.cells.some(
      (cell) => (cell?.points?.length ?? 0) >= 3 && isPointInPolygon(point, cell.points)
    );
  }
  if (area.type === "polygon" && area.polygon?.length) {
    return isPointInPolygon(point, area.polygon);
  }
  if (typeof area.lat !== "number" || typeof area.lon !== "number") return false;
  return (
    calculateDistance(point, { lat: area.lat, lon: area.lon }) <= (area.radiusKm ?? 0)
  );
};

export const getAllServiceAreas = async (): Promise<ServiceArea[]> => {
  const snap = await db.collection("serviceAreas").orderBy("createdAt", "desc").get();
  return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() } as ServiceArea));
};

export type ServiceAreaInput = {
  name: string;
  city?: string;
  serviceType?: "hyperlocal" | "intercity" | "both";
  type?: "circle" | "polygon" | "hexes";
  cells?: { points: GeoPoint[] }[];
  hexes?: { q: number; r: number }[];
  hexSizeKm?: number;
  lat: number;
  lon: number;
  radiusKm?: number;
  polygon?: GeoPoint[];
  isActive?: boolean;
};

export const createServiceArea = async (
  input: ServiceAreaInput
): Promise<ServiceArea> => {
  const now = admin.firestore.FieldValue.serverTimestamp();
  const type =
    input.type === "polygon" || input.type === "hexes" ? input.type : "circle";

  const ref = await db.collection("serviceAreas").add({
    name: input.name,
    city: input.city || null,
    serviceType: input.serviceType || "both",
    type,
    // A polygon still stores lat/lon so the map has somewhere to open, and so a
    // client that has not learnt about polygons yet has a usable centre.
    lat: input.lat,
    lon: input.lon,
    radiusKm: type === "circle" ? input.radiusKm ?? 0 : 0,
    polygon: type === "polygon" ? input.polygon ?? [] : null,
    cells: type === "hexes" ? input.cells ?? [] : null,
    hexes: type === "hexes" ? input.hexes ?? [] : null,
    hexSizeKm: type === "hexes" ? input.hexSizeKm ?? null : null,
    isActive: input.isActive !== false,
    createdAt: now,
    updatedAt: now,
  });
  const doc = await ref.get();
  return { id: doc.id, ...doc.data() } as ServiceArea;
};

/** Centroid of a drawn boundary — used as its map focus. */
export const polygonCentroid = (polygon: GeoPoint[]): GeoPoint => ({
  lat: polygon.reduce((n, p) => n + p.lat, 0) / polygon.length,
  lon: polygon.reduce((n, p) => n + p.lon, 0) / polygon.length,
});

export const updateServiceArea = async (
  id: string,
  updates: Partial<
    Pick<
      ServiceArea,
      | "name"
      | "city"
      | "serviceType"
      | "type"
      | "lat"
      | "lon"
      | "radiusKm"
      | "polygon"
      | "cells"
      | "hexes"
      | "hexSizeKm"
      | "isActive"
    >
  >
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
  /** City the matched area belongs to — hyperlocal requires both ends to agree. */
  city?: string;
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
  lon: number,
  serviceType?: "hyperlocal" | "intercity"
): Promise<ServiceabilityResult> => {
  if (typeof lat !== "number" || typeof lon !== "number" ||
      !Number.isFinite(lat) || !Number.isFinite(lon)) {
    return { serviceable: true, unconfigured: true };
  }

  const snap = await db.collection("serviceAreas").where("isActive", "==", true).get();

  // Nothing configured yet — the feature is effectively off.
  if (snap.empty) return { serviceable: true, unconfigured: true };

  // Only the boundaries that govern this service. An area left as "both", which
  // is every area drawn before service types existed, still governs both.
  const relevant = snap.docs.filter((doc) => {
    if (!serviceType) return true;
    const t = (doc.data() as ServiceArea).serviceType || "both";
    return t === "both" || t === serviceType;
  });

  // No boundary drawn for this service yet — same reasoning as none at all,
  // rather than refusing every address the moment one service gets its own map.
  if (relevant.length === 0) return { serviceable: true, unconfigured: true };

  let matched: string | undefined;
  let matchedCity: string | undefined;
  for (const doc of relevant) {
    const area = doc.data() as ServiceArea;
    if (isPointInArea({ lat, lon }, area)) {
      matched = area.name;
      matchedCity = area.city || undefined;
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

  return { serviceable: true, areaName: matched, city: matchedCity };
};
