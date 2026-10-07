/**
 * Rider Service
 * Rider profiles, online status, location, nearby lookup
 */

import * as admin from "firebase-admin";
import { db } from "../config/firebase";
import { createError } from "../utils/errorHandler";
import { getUserByPhoneNumber, getUserById } from "./userService";
import { calculateDistance } from "./distanceService";

export interface RiderLocation {
  lat: number;
  lon: number;
  updatedAt: Date;
}

export interface Rider {
  userId: string;
  name: string;
  phone: string;
  isActive: boolean;
  isOnline: boolean;
  city?: string;
  lastLocation?: RiderLocation;
  vehicleInfo?: string;
  vehicleNumber?: string;
  vehicleType?: string;
  licenseNumber?: string;
  aadhaarLast4?: string;
  selfieUrl?: string;
  kycStatus?: "pending" | "submitted" | "approved" | "rejected";
  kycSubmittedAt?: Date;
  selfRegistered?: boolean;
  createdAt: Date;
  createdBy: string;
  updatedAt: Date;
}

export interface DispatchSettings {
  radiusKm: number;
  offerTimeoutMinutes: number;
  locationStaleSeconds: number;
}

const DEFAULT_DISPATCH: DispatchSettings = {
  radiusKm: 20,
  offerTimeoutMinutes: 10,
  locationStaleSeconds: 120,
};

const mapRider = (userId: string, data: any): Rider => ({
  userId,
  name: data.name || "",
  phone: data.phone || "",
  isActive: data.isActive !== false,
  isOnline: data.isOnline === true,
  city: data.city,
  lastLocation: data.lastLocation
    ? {
        lat: data.lastLocation.lat,
        lon: data.lastLocation.lon,
        updatedAt: data.lastLocation.updatedAt?.toDate?.() || new Date(data.lastLocation.updatedAt),
      }
    : undefined,
  vehicleInfo: data.vehicleInfo,
  vehicleNumber: data.vehicleNumber,
  vehicleType: data.vehicleType,
  licenseNumber: data.licenseNumber,
  aadhaarLast4: data.aadhaarLast4,
  selfieUrl: data.selfieUrl,
  kycStatus: data.kycStatus || "pending",
  kycSubmittedAt: data.kycSubmittedAt?.toDate?.() || undefined,
  selfRegistered: data.selfRegistered === true,
  createdAt: data.createdAt?.toDate?.() || new Date(),
  createdBy: data.createdBy || "",
  updatedAt: data.updatedAt?.toDate?.() || new Date(),
});

export const getDispatchSettings = async (): Promise<DispatchSettings> => {
  try {
    const doc = await db.collection("settings").doc("dispatch").get();
    if (!doc.exists) return DEFAULT_DISPATCH;
    const data = doc.data() || {};
    return {
      radiusKm: data.radiusKm ?? DEFAULT_DISPATCH.radiusKm,
      offerTimeoutMinutes: data.offerTimeoutMinutes ?? DEFAULT_DISPATCH.offerTimeoutMinutes,
      locationStaleSeconds: data.locationStaleSeconds ?? DEFAULT_DISPATCH.locationStaleSeconds,
    };
  } catch {
    return DEFAULT_DISPATCH;
  }
};

/**
 * Create or promote a user to rider (admin)
 */
export const createRider = async (
  adminId: string,
  phoneNumber: string,
  name: string,
  city?: string,
  vehicleInfo?: string
): Promise<Rider> => {
  if (!phoneNumber || !name?.trim()) {
    throw createError("Phone number and name are required", 400);
  }

  const existingUser = await getUserByPhoneNumber(phoneNumber);
  let userId: string;

  if (existingUser) {
    if (existingUser.role === "admin") {
      throw createError("Cannot convert an admin to rider", 400);
    }
    await db.collection("users").doc(existingUser.id).update({
      role: "rider",
      name: name.trim(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    userId = existingUser.id;
  } else {
    const newUserRef = db.collection("users").doc();
    await newUserRef.set({
      phoneNumber,
      name: name.trim(),
      role: "rider",
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    userId = newUserRef.id;
  }

  const riderData: any = {
    userId,
    name: name.trim(),
    phone: phoneNumber,
    isActive: true,
    isOnline: false,
    createdBy: adminId,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  };
  if (city) riderData.city = city.trim();
  if (vehicleInfo) riderData.vehicleInfo = vehicleInfo.trim();

  await db.collection("riders").doc(userId).set(riderData, { merge: true });

  const rider = await getRiderById(userId);
  if (!rider) throw createError("Failed to create rider", 500);
  return rider;
};

export const getRiderById = async (userId: string): Promise<Rider | null> => {
  const doc = await db.collection("riders").doc(userId).get();
  if (!doc.exists) return null;
  return mapRider(doc.id, doc.data()!);
};

export const getAllRiders = async (): Promise<Rider[]> => {
  const snapshot = await db.collection("riders").orderBy("createdAt", "desc").get();
  return snapshot.docs.map((doc) => mapRider(doc.id, doc.data()));
};

export const updateRider = async (
  userId: string,
  updates: { isActive?: boolean; name?: string; city?: string; vehicleInfo?: string }
): Promise<Rider> => {
  const ref = db.collection("riders").doc(userId);
  const doc = await ref.get();
  if (!doc.exists) throw createError("Rider not found", 404);

  const data: any = { updatedAt: admin.firestore.FieldValue.serverTimestamp() };
  if (updates.isActive !== undefined) data.isActive = updates.isActive;
  if (updates.name !== undefined) data.name = updates.name.trim();
  if (updates.city !== undefined) data.city = updates.city.trim();
  if (updates.vehicleInfo !== undefined) data.vehicleInfo = updates.vehicleInfo.trim();

  await ref.update(data);

  if (updates.isActive === false) {
    await ref.update({ isOnline: false });
  }

  if (updates.name) {
    await db.collection("users").doc(userId).update({
      name: updates.name.trim(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  }

  const rider = await getRiderById(userId);
  if (!rider) throw createError("Rider not found", 404);
  return rider;
};

/** Statuses that mean the rider still owes the customer a delivery. */
const ACTIVE_JOB_STATUSES = ["Created", "Picked", "Shipped"];

export const setRiderOnline = async (userId: string, isOnline: boolean): Promise<Rider> => {
  const rider = await getRiderById(userId);
  if (!rider) throw createError("Rider profile not found", 404);
  if (!rider.isActive) throw createError("Rider account is inactive", 403);
  if (isOnline && rider.kycStatus !== "approved") {
    throw createError("Complete KYC before going online", 403);
  }

  // Going offline mid-delivery strands the customer: dispatch stops routing and
  // live tracking goes dark while the parcel is still in the rider's hands. The
  // app hides the toggle in this case, but enforce it here too — the app is not
  // the only thing that can call this endpoint.
  if (!isOnline) {
    const active = await db
      .collection("bookings")
      .where("riderId", "==", userId)
      .where("status", "in", ACTIVE_JOB_STATUSES)
      .limit(1)
      .get();
    if (!active.empty) {
      throw createError(
        "You have an active delivery. Complete or cancel it before going offline.",
        409
      );
    }
  }

  await db.collection("riders").doc(userId).update({
    isOnline,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  const updated = await getRiderById(userId);
  if (!updated) throw createError("Rider not found", 404);
  return updated;
};

export type RiderKycInput = {
  name: string;
  city?: string;
  vehicleType: string;
  vehicleNumber: string;
  licenseNumber: string;
  aadhaarLast4: string;
};

/**
 * Submit rider KYC (auto-approved for MVP; admin can later reject)
 */
export const submitRiderKyc = async (
  userId: string,
  input: RiderKycInput
): Promise<Rider> => {
  const rider = await ensureRiderProfile(userId);

  if (!input.name?.trim()) throw createError("Full name is required", 400);
  if (!input.vehicleType?.trim()) throw createError("Vehicle type is required", 400);
  if (!input.vehicleNumber?.trim()) throw createError("Vehicle number is required", 400);
  if (!input.licenseNumber?.trim()) throw createError("License number is required", 400);
  const aadhaar = (input.aadhaarLast4 || "").replace(/\D/g, "");
  if (aadhaar.length !== 4) {
    throw createError("Enter last 4 digits of Aadhaar", 400);
  }

  const vehicleInfo = `${input.vehicleType.trim()} · ${input.vehicleNumber.trim().toUpperCase()}`;

  // Self-registered riders need admin approval; admin-created riders auto-approve (MVP)
  const riderDoc = await db.collection("riders").doc(userId).get();
  const isSelfRegistered = riderDoc.exists && riderDoc.data()?.selfRegistered === true;
  const newKycStatus = isSelfRegistered ? "submitted" : "approved";

  await db.collection("riders").doc(userId).set(
    {
      name: input.name.trim(),
      city: input.city?.trim() || rider.city || "",
      vehicleType: input.vehicleType.trim(),
      vehicleNumber: input.vehicleNumber.trim().toUpperCase(),
      vehicleInfo,
      licenseNumber: input.licenseNumber.trim().toUpperCase(),
      aadhaarLast4: aadhaar,
      kycStatus: newKycStatus,
      kycSubmittedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    },
    { merge: true }
  );

  await db.collection("users").doc(userId).update({
    name: input.name.trim(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  const updated = await getRiderById(userId);
  if (!updated) throw createError("Failed to save KYC", 500);
  return updated;
};

export const updateRiderLocation = async (
  userId: string,
  lat: number,
  lon: number
): Promise<void> => {
  if (typeof lat !== "number" || typeof lon !== "number" || isNaN(lat) || isNaN(lon)) {
    throw createError("Valid lat and lon are required", 400);
  }
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    throw createError("Invalid coordinates", 400);
  }

  const rider = await getRiderById(userId);
  if (!rider) throw createError("Rider profile not found", 404);

  await db.collection("riders").doc(userId).update({
    lastLocation: {
      lat,
      lon,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    },
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
};

/**
 * Find active online riders near a point (or matching city when no location)
 */
export const findNearbyOnlineRiders = async (
  pickup: { lat?: number; lon?: number; city?: string }
): Promise<Rider[]> => {
  const settings = await getDispatchSettings();
  const snapshot = await db
    .collection("riders")
    .where("isActive", "==", true)
    .where("isOnline", "==", true)
    .get();

  const now = Date.now();
  const riders: Rider[] = [];

  for (const doc of snapshot.docs) {
    const rider = mapRider(doc.id, doc.data());
    const loc = rider.lastLocation;

    if (pickup.lat != null && pickup.lon != null && loc) {
      const ageSec = (now - new Date(loc.updatedAt).getTime()) / 1000;
      // Very stale (>5× threshold, default 600 s) — city fallback only
      if (ageSec > settings.locationStaleSeconds * 5) {
        if (
          pickup.city &&
          rider.city &&
          pickup.city.trim().toLowerCase() === rider.city.trim().toLowerCase()
        ) {
          riders.push(rider);
        }
        continue;
      }
      // Moderately stale (>1× threshold, default 120 s) — location unreliable; city fallback
      if (ageSec > settings.locationStaleSeconds) {
        if (
          pickup.city &&
          rider.city &&
          pickup.city.trim().toLowerCase() === rider.city.trim().toLowerCase()
        ) {
          riders.push(rider);
        }
        continue;
      }
      // Fresh location — precise radius check
      const dist = calculateDistance(
        { lat: pickup.lat, lon: pickup.lon },
        { lat: loc.lat, lon: loc.lon }
      );
      if (dist <= settings.radiusKm) {
        riders.push(rider);
      }
    } else if (
      pickup.city &&
      rider.city &&
      pickup.city.trim().toLowerCase() === rider.city.trim().toLowerCase()
    ) {
      riders.push(rider);
    } else if (!pickup.lat && !pickup.city) {
      // No pickup geo — offer to all online riders in area
      riders.push(rider);
    }
  }

  return riders;
};

/** Update KYC document photo URLs */
export const updateRiderKycDocuments = async (
  userId: string,
  docs: {
    licensePhotoUrl?: string;
    rcPhotoUrl?: string;
    aadhaarPhotoUrl?: string;
    selfieUrl?: string;
  }
): Promise<void> => {
  const update: any = { updatedAt: admin.firestore.FieldValue.serverTimestamp() };
  if (docs.licensePhotoUrl) update.licensePhotoUrl = docs.licensePhotoUrl;
  if (docs.rcPhotoUrl) update.rcPhotoUrl = docs.rcPhotoUrl;
  if (docs.aadhaarPhotoUrl) update.aadhaarPhotoUrl = docs.aadhaarPhotoUrl;
  if (docs.selfieUrl) update.selfieUrl = docs.selfieUrl;
  // Mark as resubmitted if previously rejected
  const rider = await getRiderById(userId);
  if (rider?.kycStatus === "rejected") {
    update.kycStatus = "submitted";
    update.kycSubmittedAt = admin.firestore.FieldValue.serverTimestamp();
  }
  await db.collection("riders").doc(userId).update(update);
};

/** Update bank / UPI payout details */
export const updateRiderBankDetails = async (
  userId: string,
  details: {
    bankAccountNumber?: string;
    ifscCode?: string;
    bankName?: string;
    accountHolderName?: string;
    upiId?: string;
  }
): Promise<void> => {
  const update: any = {
    bankDetails: details,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  };
  await db.collection("riders").doc(userId).update(update);
};

/** Admin: approve or reject KYC */
export const reviewRiderKyc = async (
  riderId: string,
  action: "approved" | "rejected",
  rejectionReason: string | undefined,
  adminId: string
): Promise<void> => {
  const update: any = {
    kycStatus: action,
    kycReviewedBy: adminId,
    kycReviewedAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  };
  if (action === "rejected" && rejectionReason) {
    update.kycRejectionReason = rejectionReason;
  }
  await db.collection("riders").doc(riderId).update(update);

  // Notify rider via push + SMS
  try {
    const rider = await getRiderById(riderId);
    const { sendNotificationToUser } = await import("./notificationService");
    sendNotificationToUser(riderId, {
      title: action === "approved" ? "KYC Approved ✅" : "KYC Rejected ❌",
      body:
        action === "approved"
          ? "Your KYC has been approved! You can now go online and start delivering."
          : `Your KYC was rejected. Reason: ${rejectionReason || "Documents unclear"}. Please resubmit.`,
      data: { type: "kyc_status", status: action, rejectionReason },
    }).catch(() => {});

    if (rider?.phone) {
      const { sendKycStatusSms } = await import("./smsService");
      sendKycStatusSms(rider.phone, action, rejectionReason).catch(() => {});
    }
  } catch {}
};

/** Admin: suspend or unsuspend rider */
export const setRiderSuspension = async (
  riderId: string,
  suspended: boolean,
  reason: string,
  adminId: string
): Promise<void> => {
  await db.collection("riders").doc(riderId).update({
    isActive: !suspended,
    suspensionReason: suspended ? reason : null,
    suspendedBy: suspended ? adminId : null,
    suspendedAt: suspended ? admin.firestore.FieldValue.serverTimestamp() : null,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  try {
    const { sendNotificationToUser } = await import("./notificationService");
    sendNotificationToUser(riderId, {
      title: suspended ? "Account Suspended" : "Account Reactivated",
      body: suspended
        ? `Your account has been suspended. Reason: ${reason}. Contact support.`
        : "Your account has been reactivated. You can go online now.",
      data: { type: "account_status", suspended },
    }).catch(() => {});
  } catch {}
};

export const ensureRiderProfile = async (userId: string): Promise<Rider> => {
  const existing = await getRiderById(userId);
  if (existing) return existing;

  const user = await getUserById(userId);
  if (!user || user.role !== "rider") {
    throw createError("Not a rider account", 403);
  }

  await db.collection("riders").doc(userId).set({
    userId,
    name: user.name || "",
    phone: user.phoneNumber,
    isActive: true,
    isOnline: false,
    createdBy: "system",
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  const rider = await getRiderById(userId);
  if (!rider) throw createError("Failed to ensure rider profile", 500);
  return rider;
};

export const uploadRiderDocument = async (
  riderId: string,
  docType: "license" | "rc" | "aadhaar" | "selfie",
  imageBase64: string,
  mimeType: string = "image/jpeg"
): Promise<string> => {
  const { uploadImage } = await import("./storageService");
  return uploadImage(`rider-kyc/${riderId}`, docType, imageBase64, mimeType);
};

/**
 * Create a rider document for self-registered users (pending admin approval)
 */
export const selfRegisterRider = async (
  userId: string,
  name: string,
  phone: string
): Promise<void> => {
  await db.collection("riders").doc(userId).set(
    {
      name: name.trim(),
      phone,
      isActive: true,
      isOnline: false,
      selfRegistered: true,
      kycStatus: "pending",
      createdBy: "self",
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
};
