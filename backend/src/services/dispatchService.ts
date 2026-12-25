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

/** How long one distance ring stays open. The rider sheet uses the same 30s. */
const WAVE_SECONDS = 30;

/**
 * Expanding rings, closest first. The last entry is whatever radius dispatch
 * settings allow, so a 20km setting is 2km, then 5, then 10, then 20.
 */
const waveRadii = (maxKm: number): number[] => {
  const cap = Math.max(maxKm, 2);
  const steps = [2, 5, 10, 20].filter((r) => r < cap);
  steps.push(cap);
  return steps;
};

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

const cancelForNoRider = async (
  bookingId: string,
  trackingNumber?: string,
  userId?: string
): Promise<void> => {
  const ref = db.collection("bookings").doc(bookingId);
  const snap = await ref.get();
  if (!snap.exists) return;
  const data = snap.data() || {};
  if (data.riderId || data.status !== "Created" || data.timeoutNotified) return;

  await ref.update({
    timeoutNotified: true,
    assignmentStatus: "no_rider",
    status: "Cancelled",
    cancellationReason: "No rider accepted in time",
    cancelledBy: "system",
    cancelledAt: admin.firestore.FieldValue.serverTimestamp(),
    noRiderAvailableAt: admin.firestore.FieldValue.serverTimestamp(),
    offeredTo: [],
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  console.log(`[Dispatch] ${bookingId} auto-cancelled — every rider ring timed out`);
  try {
    const { notifyAdminsNoRider } = await import("./notificationService");
    await notifyAdminsNoRider(bookingId, trackingNumber);
  } catch (e) {
    console.error("[Dispatch] Failed to notify admins:", e);
  }
  if (userId) {
    try {
      const { sendNotificationToUser } = await import("./notificationService");
      await sendNotificationToUser(userId, {
        title: "No rider available",
        body: `Sorry, no rider was available for booking ${trackingNumber || bookingId}. Please try booking again.`,
        data: { type: "no_rider_available", bookingId, trackingNumber },
      });
    } catch {
      /* customer push is best-effort */
    }
  }
};

/**
 * Offer a Created booking one distance ring at a time.
 *
 * `advance` closes the ring that is open now (its riders count as declined)
 * and opens the next one. A call without it, while a ring is still live, only
 * adds a rider who just came online inside that same ring.
 */
export const offerBookingToNearbyRiders = async (
  bookingId: string,
  opts?: { advance?: boolean }
): Promise<void> => {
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
    const settings = await getDispatchSettings();
    const radii = waveRadii(settings.radiusKm);
    const { calculateDistance } = await import("./distanceService");

    const ranked = nearby.map((rider) => {
      let distanceKm: number | null = null;
      if (rider.lastLocation && pickup.lat != null && pickup.lon != null) {
        const ageSec = (Date.now() - new Date(rider.lastLocation.updatedAt).getTime()) / 1000;
        if (ageSec <= settings.locationStaleSeconds) {
          distanceKm = calculateDistance(
            { lat: rider.lastLocation.lat, lon: rider.lastLocation.lon },
            { lat: pickup.lat, lon: pickup.lon }
          );
        }
      }
      return { rider, distanceKm };
    });

    const plat = typeof booking.pickup?.lat === "number" ? booking.pickup.lat : null;
    const plon = typeof booking.pickup?.lon === "number" ? booking.pickup.lon : null;
    const dlat = typeof booking.drop?.lat === "number" ? booking.drop.lat : null;
    const dlon = typeof booking.drop?.lon === "number" ? booking.drop.lon : null;
    const pickupToDropKm =
      plat != null && plon != null && dlat != null && dlon != null
        ? calculateDistance({ lat: plat, lon: plon }, { lat: dlat, lon: dlon })
        : null;

    const ref = db.collection("bookings").doc(bookingId);
    let closeRing = opts?.advance === true;

    const withinRing = (wave: number, declinedBy: string[], already: string[]) =>
      ranked.filter(({ rider, distanceKm }) => {
        if (declinedBy.includes(rider.userId) || already.includes(rider.userId)) return false;
        // A stale fix is not a distance. It only qualifies for the outermost ring.
        if (distanceKm == null) return wave === radii.length - 1;
        return distanceKm <= radii[Math.min(wave, radii.length - 1)];
      });

    for (let guard = 0; guard < radii.length + 1; guard++) {
      const now = Date.now();
      const offerExpiresAt = new Date(now + WAVE_SECONDS * 1000);
      const claimed = await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) return null;
        const data = snap.data() || {};
        if (data.status !== "Created" || data.riderId || data.assignmentStatus === "assigned") {
          return null;
        }
        if (data.serviceType === "intercity") return null;

        let wave = typeof data.dispatchWave === "number" ? data.dispatchWave : 0;
        let declinedBy: string[] = Array.isArray(data.declinedBy) ? data.declinedBy : [];
        const offeredTo: string[] = Array.isArray(data.offeredTo) ? data.offeredTo : [];
        const expires = data.offerExpiresAt?.toDate?.() as Date | undefined;
        const live = offeredTo.length > 0 && !!expires && expires.getTime() > now;

        // A ring that still has time stays open. A second advance (the sweep and
        // the rider's own timeout landing together) must not skip it.
        if (live) {
          const extra = withinRing(wave, declinedBy, offeredTo);
          if (extra.length === 0) return { kind: "idle" as const };
          tx.update(ref, {
            offeredTo: admin.firestore.FieldValue.arrayUnion(...extra.map((r) => r.rider.userId)),
            assignmentStatus: "offered",
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
          return { kind: "joined" as const, wave, riders: extra };
        }

        if (offeredTo.length > 0) {
          declinedBy = Array.from(new Set([...declinedBy, ...offeredTo]));
          wave += 1;
        } else if (closeRing) {
          wave += 1;
        }

        if (wave >= radii.length) {
          tx.update(ref, { dispatchWave: wave, declinedBy, offeredTo: [] });
          return { kind: "exhausted" as const };
        }

        const chosen = withinRing(wave, declinedBy, []);
        if (chosen.length === 0) {
          tx.update(ref, {
            dispatchWave: wave,
            declinedBy,
            offeredTo: [],
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
          return { kind: "empty" as const, wave };
        }

        tx.update(ref, {
          assignmentStatus: "offered",
          offeredTo: chosen.map((r) => r.rider.userId),
          declinedBy,
          dispatchWave: wave,
          offerExpiresAt: admin.firestore.Timestamp.fromDate(offerExpiresAt),
          offeredAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        return { kind: "offered" as const, wave, riders: chosen };
      });

      closeRing = false;
      if (!claimed || claimed.kind === "idle") return;
      if (claimed.kind === "exhausted") {
        await cancelForNoRider(bookingId, booking.trackingNumber, booking.userId);
        return;
      }
      if (claimed.kind === "empty") {
        closeRing = true;
        console.log(`[Dispatch] ${bookingId} wave ${claimed.wave} empty — opening the next ring`);
        continue;
      }

      const { sendJobOfferNotification } = await import("./notificationService");
      for (const { rider, distanceKm } of claimed.riders) {
        sendJobOfferNotification(
          rider.userId,
          {
            id: bookingId,
            trackingNumber: booking.trackingNumber,
            fare: booking.fare,
            paymentMethod: booking.paymentMethod,
            codAmount: booking.codAmount,
            pickup: booking.pickup,
            drop: booking.drop,
            parcelDetails: booking.parcelDetails,
          },
          distanceKm,
          pickupToDropKm
        ).catch(() => {});
      }

      console.log(
        `[Dispatch] ${bookingId} wave ${claimed.wave} (${radii[claimed.wave]}km) -> ${claimed.riders.length} rider(s)`
      );
      return;
    }

    await cancelForNoRider(bookingId, booking.trackingNumber, booking.userId);
  } catch (error: any) {
    console.error(`[Dispatch] offerBookingToNearbyRiders error:`, error.message);
  }
};

/**
 * Rider accepts a job (transaction — first wins)
 */
/**
 * Record that a rider has turned this job down.
 *
 * Declining used to be purely local: the sheet closed and nothing else happened.
 * The booking stayed unassigned and still matched this rider, so the next poll —
 * or the next app launch, which resets the in-memory "seen" set — offered it
 * straight back with a fresh 30-second timer.
 *
 * Covers an explicit decline and an expiry alike: both mean "not this rider".
 */
export const declineBooking = async (
  bookingId: string,
  riderId: string,
  reason: "declined" | "timeout" = "declined"
): Promise<void> => {
  const ref = db.collection("bookings").doc(bookingId);
  const snap = await ref.get();
  if (!snap.exists) return; // nothing to record against

  const data = snap.data()!;
  // Already assigned — the decline is irrelevant now.
  if (data.riderId || data.assignmentStatus === "assigned") {
    console.log(
      `[Dispatch] decline ignored for ${bookingId} by ${riderId} — already assigned to ${data.riderId}`
    );
    return;
  }

  await ref.update({
    declinedBy: admin.firestore.FieldValue.arrayUnion(riderId),
    offeredTo: admin.firestore.FieldValue.arrayRemove(riderId),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  // Read back rather than trusting the write: this is the exact state the
  // re-dispatch below will filter on, and a decline that silently fails to
  // persist is what made the offer come straight back.
  const after = (await ref.get()).data() || {};
  console.log(
    `[Dispatch] ${bookingId} ${reason} by ${riderId} — declinedBy=${JSON.stringify(
      after.declinedBy || []
    )} offeredTo=${JSON.stringify(after.offeredTo || [])}`
  );

  // The ring stays open while anyone else on it still has time. It moves out
  // only once every rider in this ring has passed or the 30s window is over.
  const remaining: string[] = after.offeredTo || [];
  const expires = after.offerExpiresAt?.toDate?.() as Date | undefined;
  const ringStillOpen = remaining.length > 0 && !!expires && expires.getTime() > Date.now();
  if (ringStillOpen) return;

  offerBookingToNearbyRiders(bookingId, { advance: true }).catch(() => {});
};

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
    if (data.serviceType === "intercity") {
      // Belt and braces: the job should never have been visible, but acceptance
      // is the step that actually assigns, so it is guarded here too.
      throw createError("Intercity bookings are handled by the ParcelWalah team", 403);
    }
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
  const snapshot = await db
    .collection("bookings")
    .where("assignmentStatus", "==", "offered")
    .where("status", "==", "Created")
    .get();

  for (const doc of snapshot.docs) {
    const data = doc.data();
    if (data.serviceType === "intercity" || data.riderId) continue;
    const expires = data.offerExpiresAt?.toDate?.() as Date | undefined;
    if (!expires || expires.getTime() > Date.now()) continue;
    // The ring's 30s is up. Offer the next farther ring, or cancel once the
    // outermost one has also gone unanswered.
    await offerBookingToNearbyRiders(doc.id, { advance: true });
  }
};

export type JobWithDistances = Booking & {
  distanceKm?: number | null;       // rider current location → pickup
  pickupToDropKm?: number | null;   // pickup → drop (trip length)
};

export const computeDistances = async (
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

  // Off duty means no offers. The app polls this endpoint independently of FCM,
  // so without this check an off-duty rider still got order popups — the list
  // was gated on being authenticated, not on being available.
  if (!rider || !rider.isActive || !rider.isOnline) return [];

  const riderLocation = rider.lastLocation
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

    // Intercity is run by the ops team from the admin panel, never offered to
    // riders. Dispatch already skips it for push, but this list is a separate
    // path — without the same rule an intercity booking still surfaced here and
    // a rider could accept it.
    if (data.serviceType === "intercity") continue;

    // Never show a rider a job they have already turned down or let expire.
    const declinedBy: string[] = data.declinedBy || [];
    if (declinedBy.includes(riderId)) continue;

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
