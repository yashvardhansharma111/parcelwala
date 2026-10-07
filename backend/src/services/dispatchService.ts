/**
 * Dispatch Service
 * Offer bookings to nearby riders; first accept wins
 */

import * as admin from "firebase-admin";
import { db } from "../config/firebase";
import { createError } from "../utils/errorHandler";
import {
  findNearbyOnlineRiders,
  getDispatchSettings,
  getRiderById,
} from "./riderService";
import { Booking, getBookingById } from "./bookingService";

export type AssignmentStatus = "unassigned" | "offered" | "assigned" | "completed" | "no_rider";

/**
 * Resolve approximate pickup coordinates from booking (stored on address if present)
 */
const getPickupPoint = (booking: Booking): { lat?: number; lon?: number; city?: string } => {
  const pickup: any = booking.pickup || {};
  return {
    lat: typeof pickup.lat === "number" ? pickup.lat : pickup.coordinates?.lat,
    lon: typeof pickup.lon === "number" ? pickup.lon : pickup.coordinates?.lon,
    city: pickup.city,
  };
};

/**
 * Offer a Created booking to nearby online riders
 */
export const offerBookingToNearbyRiders = async (bookingId: string): Promise<void> => {
  try {
    const booking = await getBookingById(bookingId);
    if (!booking) return;
    if (booking.status !== "Created") return;
    if (booking.assignmentStatus === "assigned" || booking.riderId) return;

    // Intercity is dispatched and progressed by hand from the admin panel. Offering
    // it to riders would put two systems in charge of the same order. The guard
    // lives here rather than at the call sites so it also covers the re-broadcast
    // that fires whenever a rider goes online.
    if (booking.serviceType === "intercity") {
      console.log(`[Dispatch] Skipping ${bookingId} — intercity is admin-managed`);
      return;
    }

    const pickup = getPickupPoint(booking);
    const nearby = await findNearbyOnlineRiders(pickup);
    const riderIds = nearby.map((r) => r.userId);

    const settings = await getDispatchSettings();
    const offerExpiresAt = new Date(Date.now() + settings.offerTimeoutMinutes * 60 * 1000);

    await db.collection("bookings").doc(bookingId).update({
      assignmentStatus: riderIds.length > 0 ? "offered" : "unassigned",
      offeredTo: riderIds,
      offerExpiresAt: admin.firestore.Timestamp.fromDate(offerExpiresAt),
      offeredAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    if (riderIds.length === 0) {
      console.log(`[Dispatch] No nearby riders for booking ${bookingId}`);
      // Notify admins later via notifications helper
      try {
        const { notifyAdminsNoRider } = await import("./notificationService");
        await notifyAdminsNoRider(bookingId, booking.trackingNumber);
      } catch (e) {
        console.error("[Dispatch] Failed to notify admins:", e);
      }
      return;
    }

    const { calculateDistance } = await import("./distanceService");

    // pickup→drop trip distance (same for all riders)
    const plat = typeof booking.pickup?.lat === "number" ? booking.pickup.lat : null;
    const plon = typeof booking.pickup?.lon === "number" ? booking.pickup.lon : null;
    const dlat = typeof booking.drop?.lat === "number" ? booking.drop.lat : null;
    const dlon = typeof booking.drop?.lon === "number" ? booking.drop.lon : null;
    const pickupToDropKm =
      plat != null && plon != null && dlat != null && dlon != null
        ? calculateDistance({ lat: plat, lon: plon }, { lat: dlat, lon: dlon })
        : null;

    const { sendJobOfferNotification } = await import("./notificationService");
    for (const riderId of riderIds) {
      const rider = nearby.find((r) => r.userId === riderId);
      let distKm: number | null = null;
      if (rider?.lastLocation && pickup.lat != null && pickup.lon != null) {
        distKm = calculateDistance(
          { lat: rider.lastLocation.lat, lon: rider.lastLocation.lon },
          { lat: pickup.lat!, lon: pickup.lon! }
        );
      }
      sendJobOfferNotification(
        riderId,
        {
          id: bookingId,
          trackingNumber: booking.trackingNumber,
          fare: booking.fare,
          paymentMethod: booking.paymentMethod,
          pickup: booking.pickup,
          drop: booking.drop,
          parcelDetails: booking.parcelDetails,
        },
        distKm,
        pickupToDropKm
      ).catch(() => {});
    }

    console.log(`[Dispatch] Offered booking ${bookingId} to ${riderIds.length} riders`);
  } catch (error: any) {
    console.error(`[Dispatch] offerBookingToNearbyRiders error:`, error.message);
  }
};

/**
 * Rider accepts a job (transaction — first wins)
 */
export const acceptBooking = async (bookingId: string, riderId: string): Promise<Booking> => {
  const rider = await getRiderById(riderId);
  if (!rider || !rider.isActive) {
    throw createError("Rider not available", 403);
  }
  if (!rider.isOnline) {
    throw createError("Go online before accepting a job", 403);
  }

  await db.runTransaction(async (tx) => {
    const ref = db.collection("bookings").doc(bookingId);
    const snap = await tx.get(ref);
    if (!snap.exists) throw createError("Booking not found", 404);

    const data = snap.data()!;
    if (data.status !== "Created") {
      throw createError("Booking is not available for acceptance", 400);
    }
    if (data.riderId || data.assignmentStatus === "assigned") {
      throw createError("Job already taken by another rider", 409);
    }

    const offeredTo: string[] = data.offeredTo || [];
    // Allow accept if offered to them OR still unassigned/open (city-wide claim)
    if (
      offeredTo.length > 0 &&
      !offeredTo.includes(riderId) &&
      data.assignmentStatus === "offered"
    ) {
      // Still allow if within open list of unassigned after timeout
      const expiresAt = data.offerExpiresAt?.toDate?.();
      if (expiresAt && expiresAt > new Date()) {
        throw createError("This job was not offered to you", 403);
      }
    }

    const pickupOtp = String(Math.floor(1000 + Math.random() * 9000));
    let dropOtp: string;
    do {
      dropOtp = String(Math.floor(1000 + Math.random() * 9000));
    } while (dropOtp === pickupOtp);

    tx.update(ref, {
      riderId,
      riderName: rider.name,
      riderPhone: rider.phone,
      assignmentStatus: "assigned",
      assignedAt: admin.firestore.FieldValue.serverTimestamp(),
      riderPhase: "assigned",
      pickupOtp,
      dropOtp,
      pickupOtpVerified: false,
      dropOtpVerified: false,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  });

  const booking = await getBookingById(bookingId);
  if (!booking) throw createError("Booking not found", 404);

  // Don't log the codes themselves — production logs are not a safe place for them.
  console.log(`[Dispatch] Booking ${bookingId} accepted by rider ${riderId}`);

  try {
    const { sendNotificationToUser } = await import("./notificationService");
    sendNotificationToUser(booking.userId, {
      title: "Rider assigned",
      body: `${rider.name} has been assigned to your delivery ${booking.trackingNumber || bookingId}.`,
      data: {
        type: "rider_assigned",
        bookingId,
        riderId,
        riderName: rider.name,
        pickupOtp: booking.pickupOtp,
      },
    }).catch(() => {});
  } catch {
    /* ignore */
  }

  // Pickup OTP is deliberately NOT sent by SMS. The sender already receives it
  // in the push above and can see it in the app, so texting it only duplicates
  // the code over an unencrypted channel and costs an SMS per booking.

  return booking;
};

/**
 * Admin force assign / reassign
 */
export const adminAssignRider = async (
  bookingId: string,
  riderId: string
): Promise<Booking> => {
  const rider = await getRiderById(riderId);
  if (!rider || !rider.isActive) {
    throw createError("Rider not found or inactive", 400);
  }

  const booking = await getBookingById(bookingId);
  if (!booking) throw createError("Booking not found", 404);
  if (["Delivered", "Cancelled", "Returned"].includes(booking.status)) {
    throw createError("Cannot assign rider to a closed booking", 400);
  }

  await db.collection("bookings").doc(bookingId).update({
    riderId,
    riderName: rider.name,
    riderPhone: rider.phone,
    assignmentStatus: "assigned",
    assignedAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  try {
    const { sendNotificationToUser } = await import("./notificationService");
    sendNotificationToUser(riderId, {
      title: "Job assigned by admin",
      body: `You have been assigned job ${booking.trackingNumber || bookingId}.`,
      data: { type: "job_assigned", bookingId },
    }).catch(() => {});
    sendNotificationToUser(booking.userId, {
      title: "Rider assigned",
      body: `${rider.name} has been assigned to your delivery.`,
      data: { type: "rider_assigned", bookingId, riderId },
    }).catch(() => {});
  } catch {
    /* ignore */
  }

  const updated = await getBookingById(bookingId);
  if (!updated) throw createError("Booking not found", 404);
  return updated;
};

/**
 * Admin unassign and optionally re-offer
 */
export const adminUnassignRider = async (
  bookingId: string,
  reoffer: boolean = true
): Promise<Booking> => {
  const booking = await getBookingById(bookingId);
  if (!booking) throw createError("Booking not found", 404);

  await db.collection("bookings").doc(bookingId).update({
    riderId: admin.firestore.FieldValue.delete(),
    riderName: admin.firestore.FieldValue.delete(),
    riderPhone: admin.firestore.FieldValue.delete(),
    assignmentStatus: "unassigned",
    assignedAt: admin.firestore.FieldValue.delete(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  if (reoffer && booking.status === "Created") {
    await offerBookingToNearbyRiders(bookingId);
  }

  const updated = await getBookingById(bookingId);
  if (!updated) throw createError("Booking not found", 404);
  return updated;
};

/**
 * Check offer timeouts and alert admin; leave jobs open for claim
 */
export const checkOfferTimeouts = async (): Promise<void> => {
  const settings = await getDispatchSettings();
  const cutoff = new Date(Date.now() - settings.offerTimeoutMinutes * 60 * 1000);

  const snapshot = await db
    .collection("bookings")
    .where("assignmentStatus", "==", "offered")
    .where("status", "==", "Created")
    .get();

  for (const doc of snapshot.docs) {
    const data = doc.data();
    const offeredAt = data.offeredAt?.toDate?.() || data.offerExpiresAt?.toDate?.();
    if (!offeredAt) continue;
    const expired =
      data.offerExpiresAt?.toDate?.() < new Date() ||
      offeredAt < cutoff;

    if (expired && !data.timeoutNotified) {
      await doc.ref.update({
        timeoutNotified: true,
        // Set to no_rider so customer sees this
        assignmentStatus: "no_rider",
        noRiderAvailableAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      try {
        const { notifyAdminsNoRider } = await import("./notificationService");
        await notifyAdminsNoRider(doc.id, data.trackingNumber);
      } catch (e) {
        console.error("[Dispatch] timeout notify failed:", e);
      }
      // Notify customer
      if (data.userId) {
        try {
          const { sendNotificationToUser } = await import("./notificationService");
          await sendNotificationToUser(data.userId, {
            title: "No rider available",
            body: `Sorry, no rider was available for booking ${data.trackingNumber || doc.id}. Please try booking again.`,
            data: {
              type: "no_rider_available",
              bookingId: doc.id,
              trackingNumber: data.trackingNumber,
            },
          });
        } catch {}
      }
    }
  }
};

export type JobWithDistances = Booking & {
  distanceKm?: number | null;       // rider current location → pickup
  pickupToDropKm?: number | null;   // pickup → drop (trip length)
};

const computeDistances = async (
  booking: Booking,
  riderLocation?: { lat: number; lon: number } | null
): Promise<{ distanceKm: number | null; pickupToDropKm: number | null }> => {
  const { calculateDistance } = await import("./distanceService");

  const p = booking.pickup as any;
  const d = booking.drop as any;
  const plat = typeof p?.lat === "number" ? p.lat : typeof p?.coordinates?.lat === "number" ? p.coordinates.lat : null;
  const plon = typeof p?.lon === "number" ? p.lon : typeof p?.coordinates?.lon === "number" ? p.coordinates.lon : null;
  const dlat = typeof d?.lat === "number" ? d.lat : typeof d?.coordinates?.lat === "number" ? d.coordinates.lat : null;
  const dlon = typeof d?.lon === "number" ? d.lon : typeof d?.coordinates?.lon === "number" ? d.coordinates.lon : null;

  const distanceKm =
    riderLocation && plat !== null && plon !== null
      ? calculateDistance({ lat: riderLocation.lat, lon: riderLocation.lon }, { lat: plat!, lon: plon! })
      : null;

  const pickupToDropKm =
    plat !== null && plon !== null && dlat !== null && dlon !== null
      ? calculateDistance({ lat: plat!, lon: plon! }, { lat: dlat!, lon: dlon! })
      : null;

  return { distanceKm, pickupToDropKm };
};

export const listOpenJobsForRider = async (
  riderId: string
): Promise<JobWithDistances[]> => {
  await checkOfferTimeouts();

  const rider = await getRiderById(riderId);
  const riderLocation = rider?.lastLocation
    ? { lat: rider.lastLocation.lat, lon: rider.lastLocation.lon }
    : null;

  const snapshot = await db
    .collection("bookings")
    .where("status", "==", "Created")
    .get();

  const jobs: JobWithDistances[] = [];
  for (const doc of snapshot.docs) {
    const data = doc.data();
    if (data.riderId || data.assignmentStatus === "assigned") continue;

    const offeredTo: string[] = data.offeredTo || [];
    const status = data.assignmentStatus || "unassigned";
    if (
      status === "unassigned" ||
      offeredTo.includes(riderId) ||
      (status === "offered" && (offeredTo.length === 0 || offeredTo.includes(riderId)))
    ) {
      const booking = await getBookingById(doc.id);
      if (!booking) continue;

      const { distanceKm, pickupToDropKm } = await computeDistances(booking, riderLocation);
      jobs.push({ ...booking, distanceKm, pickupToDropKm });
    }
  }

  jobs.sort((a, b) => {
    if (a.distanceKm == null && b.distanceKm == null) return 0;
    if (a.distanceKm == null) return 1;
    if (b.distanceKm == null) return -1;
    return a.distanceKm - b.distanceKm;
  });

  return jobs;
};

export const listRiderJobs = async (
  riderId: string,
  includeCompleted: boolean = true
): Promise<JobWithDistances[]> => {
  const rider = await getRiderById(riderId);
  const riderLocation = rider?.lastLocation
    ? { lat: rider.lastLocation.lat, lon: rider.lastLocation.lon }
    : null;

  const snapshot = await db
    .collection("bookings")
    .where("riderId", "==", riderId)
    .get();

  const jobs: JobWithDistances[] = [];
  for (const doc of snapshot.docs) {
    const booking = await getBookingById(doc.id);
    if (!booking) continue;
    if (
      !includeCompleted &&
      ["Delivered", "Cancelled", "Returned"].includes(booking.status)
    ) {
      continue;
    }
    const { distanceKm, pickupToDropKm } = await computeDistances(booking, riderLocation);
    jobs.push({ ...booking, distanceKm, pickupToDropKm });
  }

  jobs.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  return jobs;
};
