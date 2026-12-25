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
  /** Where the rider actually is now, derived from their location heartbeat.
   *  `city` stays the registered one an admin can set. */
  currentCity?: string;
  /**
   * Where and when the city was last looked up.
   *
   * Carried on the type because refreshCurrentCity throttles on it. It was
   * written to Firestore but never mapped back out, so the throttle read
   * undefined every time and never engaged — every heartbeat from every rider
   * became a billed reverse-geocode.
   */
  currentCityAt?: { lat: number; lon: number; at?: any };
  lastLocation?: RiderLocation;
  vehicleInfo?: string;
  vehicleNumber?: string;
  vehicleType?: string;
  licenseNumber?: string;
  aadhaarLast4?: string;
  selfieUrl?: string;

  /**
   * Verification state. These are written by the verify endpoints but used to be
   * dropped by the mapper below, so the app could not tell that PAN/DL/Aadhaar
   * had already passed — a rider who left mid-signup was sent round the paid
   * verification APIs a second time.
   */
  panVerified?: boolean;
  panNumber?: string;
  panName?: string;
  dlVerified?: boolean;
  dlName?: string;
  dlValidUpto?: string;
  /**
   * The rest of what the licence check returned.
   *
   * All of this was already being written to Firestore and then dropped here,
   * so an admin reviewing a rider saw a verified tick and nothing to check it
   * against. Vehicle class is the one that decides approvals: a rider registered
   * on an Auto whose licence only covers MCWG should not be approved.
   */
  dob?: string;
  dlIssueDate?: string;
  dlStatus?: string;
  dlVehicleClasses?: string[];
  dlRtoState?: string;
  dlRtoAuthority?: string;
  dlAddress?: string;
  dlVerifiedAt?: Date;
  panVerifiedAt?: Date;
  aadhaarDob?: string;
  aadhaarAddress?: string;
  aadhaarVerifiedAt?: Date;
  kycReviewedAt?: Date;
  kycRejectionReason?: string;
  aadhaarVerified?: boolean;
  /** Provider's state for an unfinished DigiLocker, so admin can see why. */
  digilockerStatus?: string;
  aadhaarName?: string;
  licensePhotoUrl?: string;
  aadhaarPhotoUrl?: string;
  rcPhotoUrl?: string;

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
  // How long a booking may sit unaccepted before the sweep auto-cancels it.
  // Not the 30s per-rider offer window — that one lives in the app.
  offerTimeoutMinutes: 5,
  // Android throttles background location aggressively (more so on ColorOS/MIUI),
  // and a rider the server thinks is stale drops to city-level matching. Two
  // minutes was tight enough that normal throttling cost riders precise matching.
  locationStaleSeconds: 300,
};

const mapRider = (userId: string, data: any): Rider => ({
  userId,
  name: data.name || "",
  phone: data.phone || "",
  isActive: data.isActive !== false,
  isOnline: data.isOnline === true,
  city: data.city,
  currentCity: data.currentCity,
  currentCityAt: data.currentCityAt,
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

  panVerified: data.panVerified === true,
  panNumber: data.panNumber,
  panName: data.panName,
  dlVerified: data.dlVerified === true,
  dlName: data.dlName,
  dlValidUpto: data.dlValidUpto,
  dob: data.dob,
  dlIssueDate: data.dlIssueDate,
  dlStatus: data.dlStatus,
  dlVehicleClasses: data.dlVehicleClasses,
  dlRtoState: data.dlRtoState,
  dlRtoAuthority: data.dlRtoAuthority,
  dlAddress: data.dlAddress,
  dlVerifiedAt: data.dlVerifiedAt?.toDate?.() || data.dlVerifiedAt,
  panVerifiedAt: data.panVerifiedAt?.toDate?.() || data.panVerifiedAt,
  aadhaarDob: data.aadhaarDob,
  aadhaarAddress: data.aadhaarAddress,
  aadhaarVerifiedAt: data.aadhaarVerifiedAt?.toDate?.() || data.aadhaarVerifiedAt,
  kycReviewedAt: data.kycReviewedAt?.toDate?.() || data.kycReviewedAt,
  kycRejectionReason: data.kycRejectionReason,
  aadhaarVerified: data.aadhaarVerified === true,
  digilockerStatus: data.digilockerStatus,
  aadhaarName: data.aadhaarName,
  licensePhotoUrl: data.licensePhotoUrl,
  aadhaarPhotoUrl: data.aadhaarPhotoUrl,
  rcPhotoUrl: data.rcPhotoUrl,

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

/**
 * Keep `currentCity` in step with where the rider actually is.
 *
 * `city` is the city they registered in and an admin can set; it does not
 * follow them. That is fine for records, but it was also what the home screen
 * showed as "Current Zone" — so a rider who moved from Ratlam to Ujjain was
 * told they were still in Ratlam.
 *
 * Reverse geocoding every heartbeat would be a Google call every twelve
 * seconds per rider, so this resolves only when the rider has moved a
 * meaningful distance since the last attempt.
 *
 * The throttle keys on the last *attempt*, not the last success. It used to
 * require both a stored position and a resolved city before it would skip:
 *
 *     if (last?.lat != null && rider.currentCity) { ...skip if close... }
 *
 * and it wrote nothing at all when the lookup produced no city. So any rider
 * whose position would not resolve — a lookup that returned no locality, or
 * simply Google refusing the call — never got a stored position, never
 * satisfied the guard, and geocoded again on the very next heartbeat. For
 * good. Seven riders were in that state, four of them online, each burning
 * 300 geocodes an hour while standing still. That is a bill that grows with
 * how long riders stay logged in and has nothing to do with order volume.
 *
 * A failed attempt is now recorded too, with a shorter cooldown so a
 * transient failure still heals without going back to once every twelve
 * seconds.
 */
const CITY_REFRESH_KM = 10;

/** How long to wait before trying again when a lookup produced no city. */
const CITY_RETRY_MS = 30 * 60_000;

const refreshCurrentCity = async (
  userId: string,
  rider: any,
  lat: number,
  lon: number
): Promise<void> => {
  try {
    const last = rider.currentCityAt;

    if (last?.lat != null) {
      const moved = calculateDistance({ lat, lon }, { lat: last.lat, lon: last.lon });

      if (rider.currentCity) {
        // Known city, and they have not gone anywhere — nothing to look up.
        if (moved < CITY_REFRESH_KM) return;
      } else {
        // The last attempt found nothing. Retry on real movement, or once the
        // cooldown is up, but never on every heartbeat.
        // An unreadable timestamp counts as "just now", not "forever ago".
        // Treating it as forever ago sends an unresolved or malformed stamp
        // straight back into a lookup on every heartbeat, which is the exact
        // storm this guard exists to stop. Distance still lets a real move
        // through, so erring towards skipping costs nothing but a stale city.
        const at = last.at?.toDate?.() ?? (last.at ? new Date(last.at) : null);
        const waited = at && !isNaN(at.getTime()) ? Date.now() - at.getTime() : 0;
        if (moved < CITY_REFRESH_KM && waited < CITY_RETRY_MS) return;
      }
    }

    const { googleReverseGeocode } = await import("./googlePlacesService");
    const addr = await googleReverseGeocode(lat, lon);
    const city = addr?.city?.trim();

    // Recorded either way. Without this the next heartbeat repeats the call.
    //
    // A plain Date, not serverTimestamp(): this value is read back on the very
    // next heartbeat twelve seconds later, and a server timestamp inside a map
    // field is not readable until it has resolved. A few seconds of clock skew
    // is irrelevant to a thirty-minute cooldown; an unreadable one is not.
    await db.collection("riders").doc(userId).update({
      ...(city ? { currentCity: city } : {}),
      currentCityAt: { lat, lon, at: new Date() },
    });
  } catch {
    // Never let a geocode failure break a location heartbeat.
  }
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

  // Non-blocking: the heartbeat must not wait on a geocode.
  void refreshCurrentCity(userId, rider, lat, lon);
};

/**
 * Does this rider count as being in the pickup's city?
 *
 * Checks the detected city as well as the registered one. `currentCity` comes
 * from the location heartbeat; `city` is whatever the rider signed up with. A
 * rider who has moved — or who simply registered in a neighbouring town — is
 * physically available for pickups where they actually are, and matching only
 * the registered city made them invisible the moment their location went stale.
 */
const riderServesCity = (rider: Rider, pickupCity?: string): boolean => {
  if (!pickupCity) return false;
  const want = pickupCity.trim().toLowerCase();
  return [rider.currentCity, rider.city]
    .filter(Boolean)
    .some((c) => String(c).trim().toLowerCase() === want);
};

/**
 * Find active online riders near a point (or matching city when no location).
 *
 * Staleness is not cosmetic here: a rider the server considers stale gets no
 * offers at all, so every exclusion is logged with its reason. "Rider is online
 * but receives nothing" is otherwise invisible from the outside.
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
  const skipped: string[] = [];

  for (const doc of snapshot.docs) {
    const rider = mapRider(doc.id, doc.data());
    const loc = rider.lastLocation;

    if (pickup.lat != null && pickup.lon != null && loc) {
      const ageSec = Math.round((now - new Date(loc.updatedAt).getTime()) / 1000);

      // Stale location — the coordinates are no longer trustworthy, so fall back
      // to the city. Beyond 5× the threshold it is the same decision, kept as a
      // separate branch only because the log should say how stale.
      if (ageSec > settings.locationStaleSeconds) {
        const veryStale = ageSec > settings.locationStaleSeconds * 5;
        if (riderServesCity(rider, pickup.city)) {
          riders.push(rider);
        } else {
          skipped.push(
            `${doc.id}(location ${ageSec}s old${veryStale ? ", very stale" : ""}, ` +
              `city ${rider.currentCity || rider.city || "?"} != ${pickup.city || "?"})`
          );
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
      } else {
        skipped.push(`${doc.id}(${dist.toFixed(1)}km away, radius ${settings.radiusKm}km)`);
      }
    } else if (riderServesCity(rider, pickup.city)) {
      riders.push(rider);
    } else if (!pickup.lat && !pickup.city) {
      // No pickup geo — offer to all online riders in area
      riders.push(rider);
    } else {
      skipped.push(`${doc.id}(no location, city ${rider.city || "?"} != ${pickup.city || "?"})`);
    }
  }

  console.log(
    `[Dispatch] nearby: ${snapshot.size} online, ${riders.length} eligible` +
      (skipped.length ? ` — skipped ${skipped.join(", ")}` : "")
  );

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

/**
 * Bring a rider's Aadhaar status in line with what the provider actually says.
 *
 * The DigiLocker result used to arrive only as a browser redirect back to our
 * callback, and only if the rider happened to return. Miss that one moment —
 * close the tab, lose signal, switch apps — and the record sat unfinished
 * forever while the rider believed they were verified. `digilockerRequestId` was
 * stored at initiation and then never read again.
 *
 * So this asks the provider instead, and is safe to call repeatedly: from the
 * callback, from the app when the rider comes back, and from the sweep.
 *
 * Only ever promotes. A rider already marked verified is left alone, so a
 * provider hiccup cannot un-verify someone who passed.
 */
export const reconcileDigilocker = async (
  riderId: string
): Promise<{ verified: boolean; status?: string; reason?: string }> => {
  const doc = await db.collection("riders").doc(riderId).get();
  if (!doc.exists) return { verified: false, reason: "Rider not found" };

  const data = doc.data() || {};
  if (data.aadhaarVerified === true) return { verified: true, status: "VERIFIED" };

  const recordId: string = data.digilockerRequestId || "";
  if (!recordId) {
    return { verified: false, reason: "Aadhaar verification has not been started" };
  }

  const { fetchDigilockerStatus } = await import("./cgpeyService");
  const result = await fetchDigilockerStatus(recordId);

  // The provider's own words, because "PENDING" alone does not say whether the
  // rider abandoned the consent, the record expired, or we are asking about the
  // wrong identifier entirely.
  console.log(
    `[kyc] ${riderId} record=${recordId} -> status=${result.status ?? "?"} ` +
      `verified=${result.verified}${result.reason ? ` reason="${result.reason}"` : ""}`
  );

  if (!result.verified) {
    // Recorded so the admin portal can say *why* it is not done, rather than
    // leaving a blank that looks identical to "never attempted".
    await db.collection("riders").doc(riderId).update({
      digilockerStatus: result.status || "PENDING",
      digilockerCheckedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    console.log(`[kyc] ${riderId} digilocker not verified — ${result.reason}`);
    return { verified: false, status: result.status, reason: result.reason };
  }

  const update: Record<string, unknown> = {
    aadhaarVerified: true,
    aadhaarVerifiedAt: admin.firestore.FieldValue.serverTimestamp(),
    digilockerStatus: result.status || "VERIFIED",
    digilockerCheckedAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  };
  // Prefer the Aadhaar's own details over what the rider typed at signup.
  if (result.aadhaarLast4) update.aadhaarLast4 = result.aadhaarLast4;
  if (result.name) update.aadhaarName = result.name;
  if (result.dob) update.aadhaarDob = result.dob;
  if (result.address) update.aadhaarAddress = result.address;

  await db.collection("riders").doc(riderId).update(update);
  console.log(`[kyc] ${riderId} Aadhaar VERIFIED via DigiLocker`);
  return { verified: true, status: result.status };
};

/**
 * Catch up every rider whose DigiLocker was started but never resolved.
 *
 * Run on a timer, because the redirect is the one thing we cannot rely on.
 */
export const reconcilePendingDigilocker = async (): Promise<void> => {
  const snap = await db
    .collection("riders")
    .where("aadhaarVerified", "==", false)
    .get()
    .catch(() => null);

  // `aadhaarVerified` is absent — not false — on riders who never finished, so
  // the equality query above misses exactly the ones that matter. Scan the
  // unapproved riders instead and filter here.
  const candidates = snap?.docs?.length
    ? snap.docs
    : (await db.collection("riders").where("kycStatus", "in", ["pending", "submitted", "approved"]).get()).docs;

  const pending = candidates.filter((d) => {
    const x = d.data();
    return x.aadhaarVerified !== true && !!x.digilockerRequestId;
  });

  if (!pending.length) return;
  console.log(`[kyc] reconciling ${pending.length} unresolved DigiLocker record(s)`);

  for (const d of pending) {
    try {
      await reconcileDigilocker(d.id);
    } catch (e: any) {
      // A provider outage should stop the sweep, not mark everyone unverified.
      console.error(`[kyc] reconcile aborted at ${d.id}: ${e?.message || e}`);
      return;
    }
  }
};
