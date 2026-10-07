import { db } from "../config/firebase";
import * as admin from "firebase-admin";
import { calculateDistance } from "./distanceService";

export interface RestrictedArea {
  id: string;
  name: string;
  lat: number;
  lon: number;
  radiusKm: number;
  isActive: boolean;
  createdAt: any;
  updatedAt: any;
}

export const getAllRestrictedAreas = async (): Promise<RestrictedArea[]> => {
  const snap = await db.collection("restrictedAreas").orderBy("createdAt", "desc").get();
  return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() } as RestrictedArea));
};

export const createRestrictedArea = async (
  name: string,
  lat: number,
  lon: number,
  radiusKm: number,
  isActive = true
): Promise<RestrictedArea> => {
  const now = admin.firestore.FieldValue.serverTimestamp();
  const ref = await db.collection("restrictedAreas").add({
    name,
    lat,
    lon,
    radiusKm,
    isActive,
    createdAt: now,
    updatedAt: now,
  });
  const doc = await ref.get();
  return { id: doc.id, ...doc.data() } as RestrictedArea;
};

export const updateRestrictedArea = async (
  id: string,
  updates: Partial<Pick<RestrictedArea, "name" | "lat" | "lon" | "radiusKm" | "isActive">>
): Promise<void> => {
  await db.collection("restrictedAreas").doc(id).update({
    ...updates,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
};

export const deleteRestrictedArea = async (id: string): Promise<void> => {
  await db.collection("restrictedAreas").doc(id).delete();
};

export const isLocationRestricted = async (
  lat: number,
  lon: number
): Promise<{ restricted: boolean; areaName?: string }> => {
  const snap = await db
    .collection("restrictedAreas")
    .where("isActive", "==", true)
    .get();

  for (const doc of snap.docs) {
    const area = doc.data();
    const dist = calculateDistance(
      { lat, lon },
      { lat: area.lat, lon: area.lon }
    );
    if (dist <= area.radiusKm) {
      return { restricted: true, areaName: area.name };
    }
  }
  return { restricted: false };
};
