/**
 * Booking Service
 * Handles Firestore booking operations
 */

import * as admin from "firebase-admin";
import { db } from "../config/firebase";
import { createError } from "../utils/errorHandler";

/**
 * Temporary booking data interface (for online payments)
 */
interface TempBookingData {
  userId: string;
  pickup: any;
  drop: any;
  parcelDetails: any;
  fare: number;
  paymentMethod: "online";
  couponCode?: string;
  serviceType?: "hyperlocal" | "intercity";
  senderLocation?: { lat: number; lon: number; accuracyM?: number };
  merchantReferenceId: string;
  bookingId?: string; // Set after booking is created
  createdAt: Date;
}

/**
 * Store temporary booking data (for online payments - created after payment success)
 */
export const storeTempBookingData = async (
  userId: string,
  bookingData: {
    pickup: any;
    drop: any;
    parcelDetails: any;
    fare: number;
    couponCode?: string;
    serviceType?: "hyperlocal" | "intercity";
    senderLocation?: { lat: number; lon: number; accuracyM?: number };
  },
  merchantReferenceId: string
): Promise<string> => {
  try {
    // Generate a unique temp ID based on merchantReferenceId
    // Use the full merchantReferenceId as the document ID (sanitized for Firestore)
    // Firestore document IDs can't contain certain characters, so we'll use a hash-like approach
    const tempId = merchantReferenceId.replace(/[^a-zA-Z0-9_-]/g, "_");
    
    // Validate booking data
    if (!bookingData.pickup || !bookingData.drop || !bookingData.parcelDetails) {
      throw createError("Invalid booking data: missing required fields", 400);
    }

    if (!bookingData.fare || bookingData.fare <= 0) {
      throw createError("Invalid booking data: fare must be positive", 400);
    }

    // Prepare temp data - convert undefined to null for Firestore compatibility
    const tempData: any = {
      userId,
      pickup: bookingData.pickup,
      drop: bookingData.drop,
      parcelDetails: bookingData.parcelDetails,
      fare: bookingData.fare,
      paymentMethod: "online",
      merchantReferenceId,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    // Only include couponCode if it's provided (not undefined)
    if (bookingData.couponCode !== undefined && bookingData.couponCode !== null) {
      tempData.couponCode = bookingData.couponCode;
    }

    // Carried across the payment round-trip. Without these, an online intercity
    // booking would come back looking hyperlocal and get dispatched to riders.
    if (bookingData.serviceType) tempData.serviceType = bookingData.serviceType;
    if (bookingData.senderLocation) tempData.senderLocation = bookingData.senderLocation;

    // Store with TTL of 1 hour (booking should be created within payment window)
    await db.collection("temp_bookings").doc(tempId).set({
      ...tempData,
      expiresAt: admin.firestore.Timestamp.fromDate(new Date(Date.now() + 60 * 60 * 1000)),
    });

    console.log(`[storeTempBookingData] Successfully stored temp booking with ID: ${tempId}`);
    return tempId;
  } catch (error: any) {
    console.error("Error storing temp booking data:", error);
    console.error("Error details:", {
      message: error.message,
      code: error.code,
      stack: error.stack,
      userId,
      merchantReferenceId,
      bookingDataKeys: Object.keys(bookingData || {}),
    });
    
    // Provide more specific error message
    if (error.message?.includes("Invalid booking data")) {
      throw error; // Re-throw validation errors as-is
    }
    
    throw createError(
      `Failed to store temporary booking data: ${error.message || "Unknown error"}`,
      500
    );
  }
};

/**
 * Get temporary booking data by merchantReferenceId
 */
export const getTempBookingData = async (merchantReferenceId: string): Promise<TempBookingData | null> => {
  try {
    // Sanitize merchantReferenceId to match how it was stored
    const tempId = merchantReferenceId.replace(/[^a-zA-Z0-9_-]/g, "_");
    
    const doc = await db.collection("temp_bookings").doc(tempId).get();
    if (!doc.exists) {
      console.log(`[getTempBookingData] No temp booking found for merchantReferenceId: ${merchantReferenceId} (tempId: ${tempId})`);
      return null;
    }
    const data = doc.data()!;
    return {
      userId: data.userId,
      pickup: data.pickup,
      drop: data.drop,
      parcelDetails: data.parcelDetails,
      fare: data.fare,
      paymentMethod: data.paymentMethod,
      couponCode: data.couponCode,
      merchantReferenceId: data.merchantReferenceId,
      bookingId: data.bookingId,
      createdAt: data.createdAt?.toDate() || new Date(),
    };
  } catch (error: any) {
    console.error("Error getting temp booking data:", error);
    return null;
  }
};

/**
 * Update temp booking data with actual booking ID
 */
export const updateTempBookingData = async (tempId: string, bookingId: string): Promise<void> => {
  try {
    await db.collection("temp_bookings").doc(tempId).update({
      bookingId,
    });
  } catch (error: any) {
    console.error("Error updating temp booking data:", error);
  }
};

/**
 * Delete temporary booking data
 */
export const deleteTempBookingData = async (tempId: string): Promise<void> => {
  try {
    await db.collection("temp_bookings").doc(tempId).delete();
  } catch (error: any) {
    console.error("Error deleting temp booking data:", error);
  }
};

export interface Address {
  name: string;
  phone: string;
  houseNumber?: string;
  street?: string;
  address: string;
  city: string;
  state: string;
  pincode: string;
  landmark?: string;
  lat?: number;
  lon?: number;
}

export interface ParcelDetails {
  type: string;
  weight: number;
  dimensions?: {
    length: number;
    width: number;
    height: number;
  };
  description?: string;
  value?: number;
}

export type BookingStatus = "PendingPayment" | "Created" | "Picked" | "Shipped" | "Delivered" | "DeliveryFailed" | "ReturnInProgress" | "Returned" | "Cancelled";
export type PaymentStatus = "pending" | "paid" | "failed" | "refunded";
export type PaymentMethod = "cod" | "online"; // Cash on Delivery or Online Payment
export type AssignmentStatus = "unassigned" | "offered" | "assigned" | "completed" | "no_rider";

/** Fine-grained rider trip steps (customer-facing status still Created/Picked/Shipped/Delivered) */
export type RiderPhase =
  | "assigned"
  | "arrived_pickup"
  | "pickup_verified"
  | "started"
  | "reached_drop"
  | "drop_verified"
  | "delivered";

export interface Booking {
  id: string;
  userId: string;
  pickup: Address;
  drop: Address;
  parcelDetails: ParcelDetails;
  status: BookingStatus;
  paymentStatus: PaymentStatus;
  paymentMethod?: PaymentMethod; // Added payment method
  fare?: number;
  deliveryType?: string; // Added delivery type
  /** Which product the booking came from. Intercity is dispatched by admin, not riders. */
  serviceType?: "hyperlocal" | "intercity";
  deliveryDate?: Date; // Added delivery date
  podSignature?: string; // Proof of delivery signature
  podSignedBy?: string; // Who signed the POD
  podSignedAt?: Date; // When POD was signed
  createdAt: Date;
  updatedAt: Date;
  trackingNumber?: string;
  returnReason?: string;
  // Rider assignment
  riderId?: string;
  riderName?: string;
  riderPhone?: string;
  assignmentStatus?: AssignmentStatus;
  offeredTo?: string[];
  /** Riders who turned this job down; they must never be offered it again. */
  declinedBy?: string[];
  /** Which distance ring is being offered. 0 is the closest. */
  dispatchWave?: number;
  assignedAt?: Date;
  offerExpiresAt?: Date;
  // COD collection by rider
  /**
   * Cash to collect on the merchant's behalf, on a portal order.
   *
   * Not the same thing as `paymentMethod: "cod"`, which means the delivery fare
   * itself is paid in cash and the rider keeps it. This is the merchant's goods
   * money: the rider collects it, owes every rupee of it back, and earns
   * nothing from it. A portal order's own fee was prepaid from the merchant's
   * wallet before the job was ever offered.
   */
  codAmount?: number;
  codStage?: string | null;
  codCollected?: boolean;
  codCollectedAt?: Date;
  codCollectedBy?: string;
  codSettlementStatus?: "pending" | "settled" | "not_applicable";
  codSettledAt?: Date;
  codSettledBy?: string;
  // Trip OTPs + phase
  riderPhase?: RiderPhase;
  pickupOtp?: string;
  dropOtp?: string;
  pickupOtpVerified?: boolean;
  /**
   * Whether the handover still needs the sender's OTP. Written when the rider
   * marks Arrived, from where they actually were. Undefined on bookings that
   * predate the rule, which are treated as requiring it.
   */
  pickupOtpRequired?: boolean;
  arrivalMode?: "on_site" | "remote" | "unknown";
  dropOtpVerified?: boolean;
  dropOtpAttempts?: number;
  dropOtpResendCount?: number;
  pickupOtpResendCount?: number;
  // Waiting time
  arrivedPickupAt?: Date;
  arrivedDropAt?: Date;
  waitingChargePickup?: number;
  waitingChargeDrop?: number;
  // Failed delivery / return
  deliveryAttempts?: number;
  lastFailedAttemptAt?: Date;
  failedDeliveryReason?: string;
  returnInitiatedAt?: Date;
  returnedAt?: Date;
  // Cancellation
  cancelledBy?: "customer" | "rider" | "admin";
  cancellationReason?: string;
  cancellationFee?: number;
  refundAmount?: number;
  cancelledAt?: Date;
  // Timeline audit trail
  timeline?: Array<{ status: string; note?: string; actorId?: string; actorRole?: string; timestamp: string }>;
  // Proof of delivery
  pickupPhotoUrl?: string;
  deliveryPhotoUrl?: string;
  // Assignment
  offeredAt?: Date;
  noRiderAvailableAt?: Date;
}

/** Map Firestore booking doc to Booking */
/** Statuses after which there is no live job left to coordinate. */
export const isJobOver = (status?: string): boolean =>
  ["Delivered", "Cancelled", "Returned", "DeliveryFailed"].includes(status || "");

/**
 * Withhold the rider's number once the job is finished.
 *
 * The number is shared so the two can coordinate a live delivery, not as a
 * permanent record — keeping it visible afterwards lets a customer contact a
 * rider indefinitely, off-platform. This mirrors the rider losing sight of the
 * customer's number on past jobs.
 *
 * Applied at the customer boundary, never inside mapBookingDoc: dispatch and the
 * rider's own endpoints legitimately need the real value.
 */
export const stripRiderContact = <T extends { status?: string; riderPhone?: string }>(
  booking: T
): T => (isJobOver(booking.status) ? { ...booking, riderPhone: undefined } : booking);

export const mapBookingDoc = (id: string, data: any): Booking => ({
  id,
  userId: data.userId,
  pickup: data.pickup,
  drop: data.drop,
  parcelDetails: data.parcelDetails,
  status: data.status,
  paymentStatus: data.paymentStatus,
  paymentMethod: data.paymentMethod,
  fare: data.fare,
  deliveryType: data.deliveryType,
  serviceType: data.serviceType,
  deliveryDate: data.deliveryDate?.toDate?.() || data.deliveryDate,
  podSignature: data.podSignature,
  podSignedBy: data.podSignedBy,
  podSignedAt: data.podSignedAt?.toDate?.() || data.podSignedAt,
  trackingNumber: data.trackingNumber,
  returnReason: data.returnReason,
  createdAt: data.createdAt?.toDate?.() || new Date(),
  updatedAt: data.updatedAt?.toDate?.() || new Date(),
  riderId: data.riderId,
  riderName: data.riderName,
  riderPhone: data.riderPhone,
  assignmentStatus: data.assignmentStatus,
  offeredTo: data.offeredTo,
  declinedBy: data.declinedBy || [],
  dispatchWave: typeof data.dispatchWave === "number" ? data.dispatchWave : 0,
  assignedAt: data.assignedAt?.toDate?.() || data.assignedAt,
  offerExpiresAt: data.offerExpiresAt?.toDate?.() || data.offerExpiresAt,
  codAmount: Number(data.codAmount) || 0,
  codStage: data.codStage ?? null,
  codCollected: data.codCollected,
  codCollectedAt: data.codCollectedAt?.toDate?.() || data.codCollectedAt,
  codCollectedBy: data.codCollectedBy,
  codSettlementStatus: data.codSettlementStatus,
  codSettledAt: data.codSettledAt?.toDate?.(),
  codSettledBy: data.codSettledBy,
  riderPhase: data.riderPhase,
  pickupOtp: data.pickupOtp,
  dropOtp: data.dropOtp,
  pickupOtpVerified: data.pickupOtpVerified === true,
  pickupOtpRequired: data.pickupOtpRequired,
  arrivalMode: data.arrivalMode,
  dropOtpVerified: data.dropOtpVerified === true,
  dropOtpAttempts: data.dropOtpAttempts || 0,
  dropOtpResendCount: data.dropOtpResendCount || 0,
  pickupOtpResendCount: data.pickupOtpResendCount || 0,
  arrivedPickupAt: data.arrivedPickupAt?.toDate?.(),
  arrivedDropAt: data.arrivedDropAt?.toDate?.(),
  waitingChargePickup: data.waitingChargePickup,
  waitingChargeDrop: data.waitingChargeDrop,
  deliveryAttempts: data.deliveryAttempts || 0,
  lastFailedAttemptAt: data.lastFailedAttemptAt?.toDate?.(),
  failedDeliveryReason: data.failedDeliveryReason,
  returnInitiatedAt: data.returnInitiatedAt?.toDate?.(),
  returnedAt: data.returnedAt?.toDate?.(),
  cancelledBy: data.cancelledBy,
  cancellationReason: data.cancellationReason,
  cancellationFee: data.cancellationFee,
  refundAmount: data.refundAmount,
  cancelledAt: data.cancelledAt?.toDate?.(),
  timeline: data.timeline || [],
  pickupPhotoUrl: data.pickupPhotoUrl,
  deliveryPhotoUrl: data.deliveryPhotoUrl,
  offeredAt: data.offeredAt?.toDate?.(),
  noRiderAvailableAt: data.noRiderAvailableAt?.toDate?.(),
});

/**
 * Generate a unique booking ID in format: PW-DDMMYY-XXXX
 * e.g. PW-270726-0001
 */
const generateBookingId = async (): Promise<string> => {
  const now = new Date();
  const day = String(now.getDate()).padStart(2, "0");
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const year = String(now.getFullYear()).slice(-2);
  const dateStr = `${day}${month}${year}`;

  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const endOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);

  const todayBookings = await db
    .collection("bookings")
    .where("createdAt", ">=", admin.firestore.Timestamp.fromDate(startOfDay))
    .where("createdAt", "<", admin.firestore.Timestamp.fromDate(endOfDay))
    .get();

  const sequenceNumber = (todayBookings.size + 1).toString().padStart(4, "0");

  return `PW-${dateStr}-${sequenceNumber}`;
};

/**
 * Generate a unique tracking number (using booking ID format)
 */
const generateTrackingNumber = async (): Promise<string> => {
  return await generateBookingId();
};

/**
 * Create a new booking
 */
export const createBooking = async (
  userId: string,
  bookingData: {
    pickup: Address;
    drop: Address;
    parcelDetails: ParcelDetails;
    fare?: number;
    paymentMethod?: PaymentMethod;
    couponCode?: string;
    deliveryType?: "sameDay" | "later";
    deliveryDate?: string;
    serviceType?: "hyperlocal" | "intercity";
    /** Where the sender's device was when they booked, for the pickup proximity check. */
    senderLocation?: { lat: number; lon: number; accuracyM?: number };
  }
): Promise<Booking> => {
  try {
    // How far the sender was from the pickup when they booked. This used to be a
    // hard limit, which blocked legitimate bookings — arranging a pickup in another
    // city, or on behalf of family, is normal use. It is now recorded rather than
    // enforced, so ops can still spot a pattern of remote bookings without any
    // customer being stopped at the door.
    let senderDistanceM: number | null = null;
    if (
      bookingData.senderLocation &&
      bookingData.pickup.lat != null &&
      bookingData.pickup.lon != null
    ) {
      const { lat, lon } = bookingData.senderLocation;
      if (typeof lat === "number" && typeof lon === "number") {
        const { calculateDistance } = await import("./distanceService");
        senderDistanceM = Math.round(
          calculateDistance(
            { lat, lon },
            { lat: bookingData.pickup.lat as number, lon: bookingData.pickup.lon as number }
          ) * 1000
        );
      }
    }

    // Both ends must be serviceable. This covers the service-area allowlist and
    // the restricted-area carve-outs in one call; with no areas configured it
    // passes everything through, so the check is inert until an admin defines one.
    const { isLocationServiceable } = await import("./serviceAreaService");

    // The two services are governed by different things.
    //
    // Local delivery is about ground a rider covers in one trip, so it is bound
    // to a drawn boundary. Intercity is a leg between two towns — a pickup
    // anywhere in Ratlam going anywhere in Jaora — so drawing a boundary around
    // either end only invents a way to refuse an address on a leg that is open.
    // Intercity is therefore decided by the route list alone.
    const svc: "hyperlocal" | "intercity" =
      bookingData.serviceType === "intercity" ? "intercity" : "hyperlocal";

    let pickupArea: Awaited<ReturnType<typeof isLocationServiceable>> | null = null;
    let dropArea: Awaited<ReturnType<typeof isLocationServiceable>> | null = null;

    if (svc === "hyperlocal" && bookingData.pickup.lat != null && bookingData.pickup.lon != null) {
      pickupArea = await isLocationServiceable(
        bookingData.pickup.lat as number,
        bookingData.pickup.lon as number,
        svc
      );
      if (!pickupArea.serviceable) {
        throw createError(
          pickupArea.blockedBy
            ? `We're not available in ${pickupArea.blockedBy}. Please choose a different pickup location.`
            : "We're not available at this pickup location yet. Please choose an address inside our service area.",
          400
        );
      }
    }

    if (svc === "hyperlocal" && bookingData.drop.lat != null && bookingData.drop.lon != null) {
      dropArea = await isLocationServiceable(
        bookingData.drop.lat as number,
        bookingData.drop.lon as number,
        svc
      );
      if (!dropArea.serviceable) {
        throw createError(
          dropArea.blockedBy
            ? `We're not available in ${dropArea.blockedBy}. Please choose a different drop location.`
            : "We're not available at this drop location yet. Please choose an address inside our service area.",
          400
        );
      }
    }

    // Both ends were inside *some* boundary — but the right pair of boundaries
    // matters. Without this a local order could be booked across two cities and
    // priced as a local trip, which is how a rider ends up sent 100 km for a
    // short-trip fare.
    const norm = (c?: string) => (c || "").trim().toLowerCase();
    const from = norm(pickupArea?.city);
    const to = norm(dropArea?.city);
    const bothMapped =
      pickupArea?.serviceable &&
      dropArea?.serviceable &&
      !pickupArea.unconfigured &&
      !dropArea.unconfigured &&
      from &&
      to;

    if (bothMapped && svc === "hyperlocal" && from !== to) {
      throw createError(
        `Pickup is in ${pickupArea!.city} and drop is in ${dropArea!.city}. ` +
          "Local delivery works within one city — please book this as an intercity delivery.",
        400
      );
    }

    // Intercity runs on routes an admin has opened, not on any two cities that
    // happen to be mapped. Ujjain to Indore being served says nothing about
    // Ujjain to Jabalpur — there may be no vehicle on that leg at all.
    //
    // Inert until the first route is created, so this cannot close down a
    // service that is already running before anyone has configured it.
    if (svc === "intercity") {
      const { getAllCityRoutes, getCityRoute, resolveConfiguredCity } = await import(
        "./cityService"
      );
      const configured = await getAllCityRoutes();

      // Inert until the first route is opened.
      if (configured.length > 0) {
        // An address's city label is whatever Google had — "Ujjain Division",
        // a village name, sometimes the state. Resolve it to a city an admin
        // actually configured before comparing, or the same route matches some
        // of its own addresses and refuses the rest.
        const rawFrom = bookingData.pickup.city;
        const rawTo = bookingData.drop.city;
        const routeFrom = await resolveConfiguredCity(rawFrom);
        const routeTo = await resolveConfiguredCity(rawTo);

        if (!routeFrom || !routeTo) {
          const unknown = !routeFrom ? rawFrom : rawTo;
          console.log(
            `[Booking] intercity refused — "${unknown}" is not a configured city ` +
              `(pickup="${rawFrom}" drop="${rawTo}")`
          );
          throw createError(
            `We don't run intercity to ${unknown || "this location"} yet.`,
            400
          );
        }

        if (routeFrom.toLowerCase() === routeTo.toLowerCase()) {
          throw createError(
            `Both addresses are in ${routeFrom}. Please book this as a local delivery instead.`,
            400
          );
        }

        const route = await getCityRoute(routeFrom, routeTo);
        if (!route) {
          throw createError(
            `We don't run intercity between ${routeFrom} and ${routeTo} yet.`,
            400
          );
        }
      }
    }

    const trackingNumber = await generateTrackingNumber();
    const now = new Date();

    // Determine booking status and payment status based on payment method
    // COD = Created immediately, Online = PendingPayment (will be Created after payment)
    // Payment status: COD = pending (will be paid on delivery), Online = pending (needs payment)
    const paymentStatus: PaymentStatus = "pending";
    let bookingStatus: BookingStatus = "Created"; // Default for COD
    
    // For online payment, set status to PendingPayment until payment is confirmed
    if (bookingData.paymentMethod === "online") {
      bookingStatus = "PendingPayment";
    }

    // Validate and apply coupon discount before saving
    let finalFare = bookingData.fare;
    let couponDiscount = 0;
    let appliedCouponId: string | undefined;

    if (bookingData.couponCode && bookingData.couponCode.trim() && finalFare != null) {
      const { validateCoupon } = await import("./couponService");
      const couponResult = await validateCoupon(bookingData.couponCode.trim(), finalFare, userId);
      if (couponResult.isValid && couponResult.coupon) {
        couponDiscount = couponResult.discountAmount;
        finalFare = Math.max(0, finalFare - couponDiscount);
        appliedCouponId = couponResult.coupon.id;
      } else {
        // Invalid coupon — fail fast so the customer knows before the booking is created
        throw createError(couponResult.message || "Invalid coupon code", 400);
      }
    }

    // Build booking data, excluding undefined values
    const bookingData_1: any = {
      userId,
      pickup: bookingData.pickup,
      drop: bookingData.drop,
      parcelDetails: bookingData.parcelDetails,
      status: bookingStatus,
      paymentStatus,
      trackingNumber,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    // Only add fare if it's defined (not undefined)
    if (finalFare !== undefined) {
      bookingData_1.fare = finalFare;
    }

    // Store coupon info when a discount was applied
    if (bookingData.couponCode && bookingData.couponCode.trim()) {
      bookingData_1.couponCode = bookingData.couponCode.trim().toUpperCase();
    }
    if (couponDiscount > 0) {
      bookingData_1.couponDiscount = couponDiscount;
    }

    // Add payment method if provided (not undefined or null)
    if (bookingData.paymentMethod !== undefined && bookingData.paymentMethod !== null) {
      bookingData_1.paymentMethod = bookingData.paymentMethod;
    }

    // Add delivery type if provided
    if (bookingData.deliveryType !== undefined && bookingData.deliveryType !== null) {
      bookingData_1.deliveryType = bookingData.deliveryType;
    }

    // Defaults to hyperlocal so existing clients that don't send it keep being
    // dispatched to riders exactly as before.
    bookingData_1.serviceType =
      bookingData.serviceType === "intercity" ? "intercity" : "hyperlocal";

    // Add delivery date if provided
    if (bookingData.deliveryDate !== undefined && bookingData.deliveryDate !== null && bookingData.deliveryDate !== "") {
      bookingData_1.deliveryDate = admin.firestore.Timestamp.fromDate(new Date(bookingData.deliveryDate));
    }

    // Assignment defaults for dispatch
    bookingData_1.assignmentStatus = "unassigned";

    // Where the customer was standing when they booked. Recorded, never enforced:
    // booking a pickup in another city is allowed, but a rash of remote bookings
    // from one account is still worth being able to see.
    if (senderDistanceM != null) {
      bookingData_1.senderDistanceM = senderDistanceM;
      bookingData_1.bookedRemotely = senderDistanceM > REMOTE_PICKUP_M;
    }

    // Generate booking ID and use it as document ID
    const bookingId = await generateBookingId();
    const bookingRef = db.collection("bookings").doc(bookingId);
    await bookingRef.set(bookingData_1);

    const bookingDoc = await bookingRef.get();
    const data = bookingDoc.data()!;

    const booking = mapBookingDoc(bookingDoc.id, data);

    // Increment coupon usage now that the booking is persisted (fire and forget)
    if (appliedCouponId) {
      import("./couponService").then(({ incrementCouponUsage }) => {
        incrementCouponUsage(appliedCouponId!).catch(() => {});
      }).catch(() => {});
    }

    // Send notification after booking creation (fire and forget)
    // Skip notification for online payments with PendingPayment status - we'll send a consolidated notification after payment
    try {
      if (!(bookingData.paymentMethod === "online" && bookingStatus === "PendingPayment")) {
      const { sendNotificationToUser } = await import("./notificationService");
      // Send notification based on initial status
      const statusMessages: Record<BookingStatus, { title: string; body: string }> = {
        PendingPayment: {
          title: "Booking Created",
          body: `Your booking ${booking.trackingNumber} has been created and is pending payment.`,
        },
        Created: {
          title: "Booking Confirmed",
          body: `Your booking ${booking.trackingNumber} has been confirmed and is ready for pickup.`,
        },
        Picked: { title: "", body: "" },
        Shipped: { title: "", body: "" },
        Delivered: { title: "", body: "" },
        DeliveryFailed: { title: "", body: "" },
        ReturnInProgress: { title: "", body: "" },
        Returned: { title: "", body: "" },
        Cancelled: { title: "", body: "" },
      };

      const message = statusMessages[bookingStatus];
      if (message && message.title) {
        sendNotificationToUser(userId, {
          title: message.title,
          body: message.body,
          data: {
            type: "booking_created",
            bookingId: booking.id,
            trackingNumber: booking.trackingNumber,
            status: bookingStatus,
          },
        }).catch((err: any) => {
          console.error("Failed to send booking creation notification:", err);
        });
        }
      } else {
        console.log(`[createBooking] Skipping notification for online payment with PendingPayment status - will send after payment confirmation`);
      }
    } catch (notifError: any) {
      // Don't fail booking creation if notification fails
      console.error("Error sending booking creation notification:", notifError);
    }

    // Offer to nearby riders when booking is Created (COD path)
    if (bookingStatus === "Created") {
      try {
        const { offerBookingToNearbyRiders } = await import("./dispatchService");
        offerBookingToNearbyRiders(booking.id).catch((err: any) => {
          console.error("[createBooking] Dispatch failed:", err);
        });
      } catch (dispatchErr: any) {
        console.error("[createBooking] Dispatch import failed:", dispatchErr);
      }
    }

    return booking;
  } catch (error: any) {
    console.error("Error creating booking:", error);
    throw createError("Failed to create booking", 500);
  }
};

/**
 * Get booking by ID
 */
export const getBookingById = async (bookingId: string): Promise<Booking | null> => {
  try {
    const bookingDoc = await db.collection("bookings").doc(bookingId).get();

    if (!bookingDoc.exists) {
      return null;
    }

    const data = bookingDoc.data()!;
    return mapBookingDoc(bookingDoc.id, data);
  } catch (error: any) {
    console.error("Error getting booking:", error);
    throw createError("Failed to get booking", 500);
  }
};

/**
 * Get all bookings for a user (with pagination)
 */
export const getUserBookings = async (
  userId: string,
  options?: {
    limit?: number;
    lastDocId?: string;
  }
): Promise<{
  bookings: Booking[];
  hasMore: boolean;
  lastDocId?: string;
}> => {
  try {
    // Validate userId
    if (!userId || typeof userId !== "string" || userId.trim() === "") {
      throw createError("Invalid user ID", 400);
    }

    const limit = options?.limit || 20; // Default 20 items per page
    console.log(`[getUserBookings] Querying bookings for userId: ${userId}, limit: ${limit}`);

    let snapshot: admin.firestore.QuerySnapshot;
    
    try {
      // Build query with composite index (userId + createdAt)
      let query: admin.firestore.Query = db
        .collection("bookings")
        .where("userId", "==", userId)
        .orderBy("createdAt", "desc")
        .limit(limit + 1); // Fetch one extra to check if there's more

      // If lastDocId is provided, start after that document
      if (options?.lastDocId) {
        const lastDoc = await db.collection("bookings").doc(options.lastDocId).get();
        if (lastDoc.exists) {
          query = query.startAfter(lastDoc);
        }
      }

      snapshot = await query.get();
    } catch (error: any) {
      // If composite index error, fall back to simpler query
      if (error.code === 9 || error.message?.includes("index")) {
        console.warn(`[getUserBookings] Composite index missing, using fallback query. Error: ${error.message}`);
        console.warn(`[getUserBookings] Please create a composite index: bookings(userId, createdAt DESC)`);
        
        // Fallback: Get all bookings for user, then sort in memory
        const allDocs = await db
          .collection("bookings")
          .where("userId", "==", userId)
          .get();
        
        // Sort by createdAt descending
        const sortedDocs = allDocs.docs.sort((a, b) => {
          const aTime = a.data().createdAt?.toMillis() || 0;
          const bTime = b.data().createdAt?.toMillis() || 0;
        return bTime - aTime;
        });
        
        // Apply pagination manually
        const startIndex = options?.lastDocId 
          ? sortedDocs.findIndex(d => d.id === options.lastDocId) + 1
          : 0;
        const endIndex = Math.min(startIndex + limit + 1, sortedDocs.length);
        snapshot = {
          docs: sortedDocs.slice(startIndex, endIndex),
        } as admin.firestore.QuerySnapshot;
      } else {
        throw error;
      }
    }
    const hasMore = snapshot.docs.length > limit;
    const docs = hasMore ? snapshot.docs.slice(0, limit) : snapshot.docs;

    console.log(`[getUserBookings] Found ${docs.length} documents for userId: ${userId}, hasMore: ${hasMore}`);

    // Map to bookings
    const bookings = docs.map((doc) => {
      const data = doc.data();
      const booking = mapBookingDoc(doc.id, data);

      // Double-check that booking belongs to this user (security)
      if (booking.userId !== userId) {
        console.error(`[getUserBookings] SECURITY WARNING: Booking ${booking.id} has userId ${booking.userId} but query was for ${userId}`);
      }

      return booking;
    });

    // Filter out any bookings that don't match (extra security)
    const validBookings = bookings.filter((b) => b.userId === userId);

    if (validBookings.length !== bookings.length) {
      console.error(`[getUserBookings] SECURITY WARNING: Filtered out ${bookings.length - validBookings.length} invalid bookings`);
    }

    const lastDocId = validBookings.length > 0 ? validBookings[validBookings.length - 1].id : undefined;

    console.log(`[getUserBookings] Returning ${validBookings.length} bookings, hasMore: ${hasMore}, lastDocId: ${lastDocId || "none"}`);

    return {
      bookings: validBookings,
      hasMore,
      lastDocId,
    };
  } catch (error: any) {
    console.error("Error getting user bookings:", error);
    throw createError("Failed to get user bookings", 500);
  }
};

/**
 * Get all bookings (Admin only) with pagination
 */
export const getAllBookings = async (
  filters?: {
    status?: BookingStatus;
    paymentStatus?: PaymentStatus;
    assignmentStatus?: AssignmentStatus;
  },
  options?: {
    limit?: number;
    lastDocId?: string;
  }
): Promise<{
  bookings: Booking[];
  hasMore: boolean;
  lastDocId?: string;
}> => {
  try {
    const limit = options?.limit || 20; // Default 20 items per page

    // Start with base query
    let query: admin.firestore.Query = db.collection("bookings");

    if (filters?.status) {
      query = query.where("status", "==", filters.status);
    }

    if (filters?.paymentStatus) {
      query = query.where("paymentStatus", "==", filters.paymentStatus);
    }

    if (filters?.assignmentStatus) {
      query = query.where("assignmentStatus", "==", filters.assignmentStatus);
    }

    // Order by createdAt descending and limit
    query = query.orderBy("createdAt", "desc").limit(limit + 1); // Fetch one extra to check if there's more

    // If lastDocId is provided, start after that document
    if (options?.lastDocId) {
      const lastDoc = await db.collection("bookings").doc(options.lastDocId).get();
      if (lastDoc.exists) {
        query = query.startAfter(lastDoc);
      }
    }

    const snapshot = await query.get();
    const hasMore = snapshot.docs.length > limit;
    const docs = hasMore ? snapshot.docs.slice(0, limit) : snapshot.docs;

    // Map to bookings
    const bookings = docs.map((doc) => mapBookingDoc(doc.id, doc.data()));

    const lastDocId = bookings.length > 0 ? bookings[bookings.length - 1].id : undefined;

    return {
      bookings,
      hasMore,
      lastDocId,
    };
  } catch (error: any) {
    console.error("Error getting all bookings:", error);
    throw createError("Failed to get bookings", 500);
  }
};

/**
 * Update booking status
 */
export const updateBookingStatus = async (
  bookingId: string,
  status: BookingStatus,
  returnReason?: string
): Promise<void> => {
  try {
    // Get current booking to track status change
    const bookingDoc = await db.collection("bookings").doc(bookingId).get();
    if (!bookingDoc.exists) {
      throw createError("Booking not found", 404);
    }

    const bookingData = bookingDoc.data()!;
    const oldStatus = bookingData.status as BookingStatus;

    // Prepare update data
    const updateData: any = {
      status,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    // If status is "Returned", add returnReason and returnedAt
    if (status === "Returned" && returnReason) {
      updateData.returnReason = returnReason;
      updateData.returnedAt = admin.firestore.FieldValue.serverTimestamp();
    }

    // Update status
    await db.collection("bookings").doc(bookingId).update(updateData);

    // Send notification if status changed (don't await - fire and forget)
    if (oldStatus !== status) {
      console.log(`[updateBookingStatus] 📬 Status changed from "${oldStatus}" to "${status}" for booking ${bookingId}`);
      console.log(`[updateBookingStatus] 📤 Sending notification to user: ${bookingData.userId}`);
      
      const { sendBookingStatusNotification } = await import("./notificationService");
      // Fire and forget - don't block booking update if notification fails
      sendBookingStatusNotification(
        bookingData.userId,
        bookingId,
        bookingData.trackingNumber,
        oldStatus,
        status
      )
        .then(() => {
          console.log(`[updateBookingStatus] ✅ Notification sent successfully for booking ${bookingId} (${oldStatus} → ${status})`);
        })
        .catch((err) => {
          console.error(`[updateBookingStatus] ❌ Failed to send booking status notification for booking ${bookingId}:`, err);
      });
    } else {
      console.log(`[updateBookingStatus] ℹ️  Status unchanged (${status}), skipping notification`);
    }
  } catch (error: any) {
    console.error("Error updating booking status:", error);
    throw createError("Failed to update booking status", 500);
  }
};

/**
 * Update booking payment status
 */
export const updatePaymentStatus = async (
  bookingId: string,
  paymentStatus: PaymentStatus
): Promise<void> => {
  try {
    console.log(`[updatePaymentStatus] 🔵 ========== UPDATING PAYMENT STATUS ==========`);
    console.log(`[updatePaymentStatus] 📥 Request:`, {
      bookingId: bookingId,
      paymentStatus: paymentStatus,
    });
    
    // Get current booking to check if it needs status update
    const bookingDoc = await db.collection("bookings").doc(bookingId).get();
    if (!bookingDoc.exists) {
      console.error(`[updatePaymentStatus] ❌ Booking not found: ${bookingId}`);
      throw createError("Booking not found", 404);
    }

    const bookingData = bookingDoc.data()!;
    const oldStatus = bookingData.status;
    const oldPaymentStatus = bookingData.paymentStatus;
    
    console.log(`[updatePaymentStatus] 📋 Current booking state:`, {
      bookingId: bookingId,
      oldStatus: oldStatus,
      oldPaymentStatus: oldPaymentStatus,
      newPaymentStatus: paymentStatus,
    });
    
    const updateData: any = {
      paymentStatus,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    // If payment is successful and booking is PendingPayment, confirm it (set to Created)
    const statusChanged = paymentStatus === "paid" && bookingData.status === "PendingPayment";
    
    console.log(`[updatePaymentStatus] 🔍 Status change check:`, {
      paymentStatus: paymentStatus,
      currentStatus: bookingData.status,
      statusChanged: statusChanged,
    });
    
    // If payment is successful and booking is PendingPayment, confirm it (set to Created)
    if (statusChanged) {
      updateData.status = "Created" as BookingStatus;
      console.log(`[updatePaymentStatus] ✅ Status will change from PendingPayment to Created`);
    } else {
      console.log(`[updatePaymentStatus] ℹ️  Status will remain: ${bookingData.status}`);
    }

    console.log(`[updatePaymentStatus] 📝 Update data:`, updateData);
    await db.collection("bookings").doc(bookingId).update(updateData);
    
    // Verify the update
    const updatedDoc = await db.collection("bookings").doc(bookingId).get();
    const updatedData = updatedDoc.data()!;
    console.log(`[updatePaymentStatus] ✅ Payment status updated successfully:`, {
      bookingId: bookingId,
      newStatus: updatedData.status,
      newPaymentStatus: updatedData.paymentStatus,
      statusChanged: statusChanged,
    });

    // Send notifications (don't await - fire and forget)
    // If status changed from PendingPayment to Created AND payment is paid, send ONE consolidated notification
    // Otherwise, send separate notifications
    if (statusChanged && paymentStatus === "paid") {
      // Send ONE consolidated notification for successful payment + booking confirmation
      const { sendNotificationToUser } = await import("./notificationService");
      sendNotificationToUser(bookingData.userId, {
        title: "Payment Successful & Booking Confirmed",
        body: `Your payment for booking ${bookingData.trackingNumber} has been received and your booking is confirmed!`,
        data: {
          type: "payment_success",
          bookingId: bookingId,
          trackingNumber: bookingData.trackingNumber,
          paymentStatus: "paid",
          status: "Created",
        },
      }).catch((err: any) => {
        console.error("Failed to send consolidated payment success notification:", err);
      });

      // Dispatch to nearby riders after online payment confirms booking
      try {
        const { offerBookingToNearbyRiders } = await import("./dispatchService");
        offerBookingToNearbyRiders(bookingId).catch((err: any) => {
          console.error("[updatePaymentStatus] Dispatch failed:", err);
        });
      } catch (dispatchErr: any) {
        console.error("[updatePaymentStatus] Dispatch import failed:", dispatchErr);
      }
    } else {
      // Send separate notifications for other cases
    if (bookingData.paymentStatus !== paymentStatus) {
      const { sendPaymentStatusNotification } = await import("./notificationService");
      // Fire and forget - don't block payment update if notification fails
      // Only send notification for valid statuses (paid, unpaid, pending)
      if (paymentStatus === "paid" || paymentStatus === "pending") {
        sendPaymentStatusNotification(
          bookingData.userId,
          bookingId,
          paymentStatus === "paid" ? "paid" : "pending"
        ).catch((err: any) => {
          console.error("Failed to send payment status notification:", err);
        });
      }
    }

      // If booking status changed from PendingPayment to Created (but payment wasn't just paid), send booking status notification
      if (statusChanged && paymentStatus !== "paid") {
      const { sendBookingStatusNotification } = await import("./notificationService");
      // Fire and forget - don't block payment update if notification fails
      sendBookingStatusNotification(
        bookingData.userId,
        bookingId,
        bookingData.trackingNumber,
        "PendingPayment",
        "Created"
      ).catch((err) => {
        console.error("Failed to send booking status notification:", err);
      });
      }
    }
  } catch (error: any) {
    console.error("Error updating payment status:", error);
    throw createError("Failed to update payment status", 500);
  }
};

/**
 * Update POD signature (Admin only)
 */
export const updatePODSignature = async (
  bookingId: string,
  podSignature: string,
  podSignedBy: string
): Promise<Booking> => {
  try {
    const bookingRef = db.collection("bookings").doc(bookingId);
    const bookingDoc = await bookingRef.get();

    if (!bookingDoc.exists) {
      throw createError("Booking not found", 404);
    }

    await bookingRef.update({
      podSignature,
      podSignedBy,
      podSignedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    const updatedDoc = await bookingRef.get();
    const data = updatedDoc.data()!;

    return mapBookingDoc(updatedDoc.id, data);
  } catch (error: any) {
    console.error("Error updating POD signature:", error);
    throw createError("Failed to update POD signature", 500);
  }
};

/**
 * Update booking fare (Admin only)
 */
export const updateFare = async (
  bookingId: string,
  fare: number
): Promise<void> => {
  try {
    if (fare < 0) {
      throw createError("Fare cannot be negative", 400);
    }

    const bookingDoc = await db.collection("bookings").doc(bookingId).get();
    if (!bookingDoc.exists) {
      throw createError("Booking not found", 404);
    }

    await db.collection("bookings").doc(bookingId).update({
      fare,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  } catch (error: any) {
    console.error("Error updating fare:", error);
    throw createError("Failed to update fare", 500);
  }
};

/**
 * Get booking by tracking number
 */
export const getBookingByTrackingNumber = async (
  trackingNumber: string
): Promise<Booking | null> => {
  try {
    const snapshot = await db
      .collection("bookings")
      .where("trackingNumber", "==", trackingNumber)
      .limit(1)
      .get();

    if (snapshot.empty) {
      return null;
    }

    const doc = snapshot.docs[0];
    return mapBookingDoc(doc.id, doc.data());
  } catch (error: any) {
    console.error("Error getting booking by tracking number:", error);
    throw createError("Failed to get booking by tracking number", 500);
  }
};

/**
 * Search bookings (Admin only)
 * Supports searching by tracking number, booking ID, city names
 */
export const searchBookings = async (
  searchQuery: string,
  filters?: {
    status?: BookingStatus;
    paymentStatus?: PaymentStatus;
  }
): Promise<Booking[]> => {
  try {
    let query: admin.firestore.Query = db.collection("bookings");

    // Apply filters first
    if (filters?.status) {
      query = query.where("status", "==", filters.status);
    }

    if (filters?.paymentStatus) {
      query = query.where("paymentStatus", "==", filters.paymentStatus);
    }

    // Get all documents (no orderBy to avoid index requirement)
    const snapshot = await query.get();

    // Map to bookings first
    const allBookings = snapshot.docs.map((doc) => mapBookingDoc(doc.id, doc.data()));

    // Filter in memory by search query (Firestore doesn't support full-text search)
    const searchLower = searchQuery.toLowerCase();
    const bookings = allBookings.filter((booking) => {
        // Search in tracking number
        if (booking.trackingNumber?.toLowerCase().includes(searchLower)) {
          return true;
        }
        // Search in booking ID
        if (booking.id.toLowerCase().includes(searchLower)) {
          return true;
        }
        // Search in pickup city
        if (booking.pickup.city?.toLowerCase().includes(searchLower)) {
          return true;
        }
        // Search in drop city
        if (booking.drop.city?.toLowerCase().includes(searchLower)) {
          return true;
        }
        // Search in pickup name
        if (booking.pickup.name?.toLowerCase().includes(searchLower)) {
          return true;
        }
        // Search in rider name
        if (booking.riderName?.toLowerCase().includes(searchLower)) {
          return true;
        }
        // Search in drop name
        if (booking.drop.name?.toLowerCase().includes(searchLower)) {
          return true;
        }
        return false;
      });

    // Sort by createdAt descending (newest first)
    return bookings.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  } catch (error: any) {
    console.error("Error searching bookings:", error);
    throw createError("Failed to search bookings", 500);
  }
};

/**
 * Get booking statistics (Admin dashboard)
 */
export const getBookingStatistics = async (): Promise<{
  total: number;
  byStatus: Record<BookingStatus, number>;
  byPaymentStatus: Record<PaymentStatus, number>;
  recentBookings: Booking[];
}> => {
  try {
    // Get all bookings (no orderBy to avoid index requirement)
    const snapshot = await db.collection("bookings").get();

    const bookings = snapshot.docs.map((doc) => mapBookingDoc(doc.id, doc.data()));

    // Calculate statistics
    const byStatus: Record<BookingStatus, number> = {
      PendingPayment: 0,
      Created: 0,
      Picked: 0,
      Shipped: 0,
      Delivered: 0,
      DeliveryFailed: 0,
      ReturnInProgress: 0,
      Returned: 0,
      Cancelled: 0,
    };

    const byPaymentStatus: Record<PaymentStatus, number> = {
      pending: 0,
      paid: 0,
      failed: 0,
      refunded: 0,
    };

    bookings.forEach((booking) => {
      const status = booking.status as BookingStatus;
      const paymentStatus = booking.paymentStatus as PaymentStatus;
      byStatus[status] = (byStatus[status] || 0) + 1;
      byPaymentStatus[paymentStatus] = (byPaymentStatus[paymentStatus] || 0) + 1;
    });

    // Sort by createdAt descending (newest first)
    const sortedBookings = bookings.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

    return {
      total: sortedBookings.length,
      byStatus,
      byPaymentStatus,
      recentBookings: sortedBookings.slice(0, 10), // Last 10 bookings
    };
  } catch (error: any) {
    console.error("Error getting booking statistics:", error);
    throw createError("Failed to get booking statistics", 500);
  }
};

const RIDER_STATUS_FLOW: BookingStatus[] = ["Created", "Picked", "Shipped", "Delivered"];

export type RiderTripAction =
  | "arrived_pickup"
  | "verify_pickup_otp"
  | "started"
  | "reached_drop"
  | "verify_drop_otp";

/**
 * Fine-grained rider trip: Arrived → OTP → Started → Reached → OTP → (then Delivered via status)
 */
/** Rider must be within this many metres of pickup to mark Arrived without an OTP. */
export const ARRIVAL_RADIUS_M = 100;

/**
 * Distance past which a booking is flagged `bookedRemotely` for ops review.
 *
 * NOT a limit — nothing rejects a booking on this. Customers legitimately book
 * pickups in another city, so the old hard check was removed. Keep in sync with
 * PICKUP_RADIUS_M in the customer app's services/bookingGuards.ts, which uses it
 * to decide whether to ask "is this the right pickup?" before continuing.
 */
export const REMOTE_PICKUP_M = 200;

/** @deprecated Old name from when this was enforced. Use REMOTE_PICKUP_M. */
export const PICKUP_RADIUS_M = REMOTE_PICKUP_M;

/**
 * Decide whether this arrival counts as on-site, remote, or unprovable.
 *
 * Three outcomes, not two, because they earn different treatment:
 *
 *   on_site  — GPS puts the rider inside ARRIVAL_RADIUS_M of the pickup pin.
 *              Presence is proven, so no OTP is asked for at all.
 *   remote   — GPS puts them outside it. Only the sender's OTP proves they are
 *              really there, so it is required.
 *   unknown  — there is no pickup pin, or no usable rider fix. Nothing has been
 *              proven, so the OTP is required. Failing closed matters: the
 *              alternative waives the check on exactly the bookings where we
 *              cannot see where the rider is.
 *
 * Prefers the location the rider's own heartbeat already pushed to the server over
 * coordinates supplied in this request, since the request body is the easier of the
 * two to hand-edit. Falls back to the request body when the heartbeat is stale or
 * missing (rider offline, permission denied).
 */
type ArrivalProximity = {
  distanceM: number | null;
  /** True when the rider must present the OTP to be believed. */
  remote: boolean;
  mode: "on_site" | "remote" | "unknown";
};

const evaluateArrivalProximity = async (
  booking: Booking,
  riderId: string,
  riderCoords?: { lat: number; lon: number }
): Promise<ArrivalProximity> => {
  const pickupLat = booking.pickup?.lat;
  const pickupLon = booking.pickup?.lon;

  // No pin to measure against — older bookings, and portal orders placed from a
  // typed one-off address. `remote: false` keeps marking Arrived as permissive as
  // it has always been for these, but the mode says the position is unknown, so
  // the OTP is still required before the parcel is handed over.
  if (typeof pickupLat !== "number" || typeof pickupLon !== "number") {
    return { distanceM: null, remote: false, mode: "unknown" };
  }

  const { calculateDistance } = await import("./distanceService");
  const { getRiderById } = await import("./riderService");

  let source: { lat: number; lon: number } | null = null;

  const rider = await getRiderById(riderId).catch(() => null);
  const beat = rider?.lastLocation;
  if (beat && typeof beat.lat === "number" && typeof beat.lon === "number") {
    const ageMs = Date.now() - new Date(beat.updatedAt).getTime();
    if (Number.isFinite(ageMs) && ageMs <= 120000) {
      source = { lat: beat.lat, lon: beat.lon };
    }
  }

  if (!source && riderCoords &&
      typeof riderCoords.lat === "number" && typeof riderCoords.lon === "number") {
    source = riderCoords;
  }

  if (!source) return { distanceM: null, remote: true, mode: "unknown" };

  const distanceM =
    calculateDistance(
      { lat: source.lat, lon: source.lon },
      { lat: pickupLat, lon: pickupLon }
    ) * 1000;

  const remote = distanceM > ARRIVAL_RADIUS_M;
  return { distanceM, remote, mode: remote ? "remote" : "on_site" };
};

/**
 * Does this pickup still need the sender's code, given where the rider was?
 *
 * The policy lives here rather than inline, because it is a trade-off and not a
 * fact. Waiving the code on a proven on-site arrival removes a real cost — a
 * shop handing over forty parcels a day should not read out forty codes — but
 * GPS proves the rider is *at the address*, not that anyone handed them
 * anything. Inside the radius, a rider could mark a parcel collected while
 * standing in the street, and the sender would see "Picked up".
 *
 * That is accepted deliberately, for every source. To restrict the waiver to
 * portal orders — where handover happens over a counter and the shop is
 * watching — and keep the code mandatory for app bookings between individuals,
 * this becomes:
 *
 *     if (mode === "on_site" && booking.source === "Portal") return false;
 *     return true;
 */
const pickupOtpStillNeeded = (
  booking: Booking,
  mode: "on_site" | "remote" | "unknown"
): boolean => mode !== "on_site";

export const advanceRiderTrip = async (
  bookingId: string,
  riderId: string,
  action: RiderTripAction,
  otp?: string,
  riderCoords?: { lat: number; lon: number }
): Promise<Booking> => {
  const booking = await getBookingById(bookingId);
  if (!booking) throw createError("Booking not found", 404);
  if (booking.riderId !== riderId) {
    throw createError("You are not assigned to this booking", 403);
  }
  if (["Delivered", "Cancelled", "Returned"].includes(booking.status)) {
    throw createError("Booking is already closed", 400);
  }

  const phase = booking.riderPhase || "assigned";
  const ref = db.collection("bookings").doc(bookingId);

  if (action === "arrived_pickup") {
    if (booking.status !== "Created") throw createError("Already left pickup stage", 400);
    if (phase === "arrived_pickup" || phase === "pickup_verified") {
      throw createError("Already marked arrived at pickup", 400);
    }

    // Waiting charges start the moment Arrived is set, so a rider marking it from
    // across town bills the customer for time they were never waiting. Inside the
    // radius we trust the GPS fix; outside it, only the customer's OTP proves the
    // rider is genuinely there. Distance is measured server-side — a client-sent
    // distance would just be the thing we are trying to guard against.
    const { distanceM, remote, mode } = await evaluateArrivalProximity(
      booking,
      riderId,
      riderCoords
    );

    if (remote) {
      const expected = booking.pickupOtp;
      if (!otp || !expected || otp.trim() !== expected) {
        throw createError(
          `You are ${Math.round(distanceM!)}m from the pickup point. Ask the sender for the Pickup OTP to mark Arrived from here.`,
          428
        );
      }
    }

    // Decided here, once, and written down — so the handover step never has to
    // re-derive it from a GPS fix taken minutes later, and never asks for a
    // second code.
    const otpRequired = pickupOtpStillNeeded(booking, mode);

    await ref.update({
      riderPhase: "arrived_pickup",
      arrivedPickupAt: admin.firestore.FieldValue.serverTimestamp(),
      arrivedDistanceM: distanceM != null ? Math.round(distanceM) : null,
      arrivedViaOtp: remote,
      arrivalMode: mode,
      pickupOtpRequired: otpRequired,
      // A remote arrival just proved itself with the code. That is the one OTP;
      // the handover does not ask again.
      ...(remote ? { pickupOtpVerified: true } : {}),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      timeline: admin.firestore.FieldValue.arrayUnion({
        status: "arrived_pickup",
        note: remote
          ? `Rider marked arrived from ${Math.round(distanceM!)}m away (OTP verified)`
          : mode === "on_site"
            ? `Rider arrived at pickup (${Math.round(distanceM!)}m — no OTP needed)`
            : "Rider arrived at pickup (location unknown, OTP required to hand over)",
        actorId: riderId,
        actorRole: "rider",
        timestamp: new Date().toISOString(),
      }),
    });
    // Notify customer
    try {
      const { sendNotificationToUser } = await import("./notificationService");
      sendNotificationToUser(booking.userId, {
        title: "Rider is at your location",
        body: `${booking.riderName || "Your rider"} has arrived at the pickup. Share your Pickup OTP.`,
        data: { type: "rider_arrived_pickup", bookingId },
      }).catch(() => {});
    } catch {}
  } else if (action === "verify_pickup_otp") {
    if (phase !== "arrived_pickup") throw createError("Mark Arrived at pickup before confirming pickup", 400);

    // One OTP per pickup, and only when it buys something.
    //
    // A rider standing inside ARRIVAL_RADIUS_M of the pin has already proved
    // they are there; asking for a code as well proves nothing and costs the
    // sender a conversation on every order. A rider who marked Arrived from
    // further away has just entered the code, and that was the one OTP.
    //
    // `pickupOtpRequired === false` is checked explicitly rather than falsily:
    // an undefined field means the arrival predates this rule, and those must
    // still be asked, not waived by a missing value.
    const alreadyProven =
      (booking as any).pickupOtpRequired === false || booking.pickupOtpVerified === true;

    if (!alreadyProven) {
      const expected = booking.pickupOtp;
      if (!expected || !otp || otp.trim() !== expected) {
        // 422, not 401: this is a wrong OTP, not a bad session. A 401 here makes the
        // app's interceptor treat a mistyped OTP as an expired token, refresh, silently
        // retry a non-idempotent call, then log the rider out mid-delivery.
        throw createError("Invalid pickup OTP", 422);
      }
    }

    await ref.update({
      pickupOtpVerified: true,
      riderPhase: "pickup_verified",
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      timeline: admin.firestore.FieldValue.arrayUnion({
        status: "pickup_confirmed",
        note: alreadyProven
          ? (booking as any).pickupOtpRequired === false
            ? "Parcel collected — rider was at the pickup point, no OTP needed"
            : "Parcel collected — OTP already verified on arrival"
          : "Parcel collected — pickup OTP verified",
        actorId: riderId,
        actorRole: "rider",
        timestamp: new Date().toISOString(),
      }),
    });
    await updateBookingStatus(bookingId, "Picked");
  } else if (action === "started") {
    if (phase !== "pickup_verified" && booking.status !== "Picked") {
      throw createError("Verify pickup OTP before starting delivery", 400);
    }
    if (booking.status === "Picked") await updateBookingStatus(bookingId, "Shipped");
    await ref.update({
      riderPhase: "started",
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      timeline: admin.firestore.FieldValue.arrayUnion({
        status: "started",
        note: "Trip started towards drop",
        actorId: riderId,
        actorRole: "rider",
        timestamp: new Date().toISOString(),
      }),
    });
  } else if (action === "reached_drop") {
    if (phase !== "started" && booking.status !== "Shipped") {
      throw createError("Start delivery before marking reached", 400);
    }
    await ref.update({
      riderPhase: "reached_drop",
      arrivedDropAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      timeline: admin.firestore.FieldValue.arrayUnion({
        status: "reached_drop",
        note: "Rider reached drop location",
        actorId: riderId,
        actorRole: "rider",
        timestamp: new Date().toISOString(),
      }),
    });
    // Send Drop OTP via SMS to RECIPIENT (drop.phone)
    try {
      const { sendDropOtpSms } = await import("./smsService");
      const recipientPhone = booking.drop?.phone;
      if (recipientPhone && booking.dropOtp) {
        await sendDropOtpSms(
          recipientPhone,
          booking.dropOtp,
          booking.pickup?.name || "sender",
          booking.trackingNumber || bookingId
        );
      }
    } catch (e: any) {
      console.error("[advanceRiderTrip] Drop OTP SMS failed:", e.message);
    }
    // Also notify customer (sender) so they can relay OTP to recipient
    try {
      const { sendNotificationToUser } = await import("./notificationService");
      sendNotificationToUser(booking.userId, {
        title: "Rider reached delivery location",
        body: `${booking.riderName || "Your rider"} is at the drop location. Delivery OTP: ${booking.dropOtp}`,
        data: { type: "rider_arrived_drop", bookingId, dropOtp: booking.dropOtp },
      }).catch(() => {});
    } catch {}
  } else if (action === "verify_drop_otp") {
    if (phase !== "reached_drop") throw createError("Mark Reached at drop before entering OTP", 400);
    const expected = booking.dropOtp;
    const attempts = (booking.dropOtpAttempts || 0) + 1;
    if (attempts > 5) throw createError("Drop OTP locked — too many failed attempts. Contact support.", 423);
    if (!expected || !otp || otp.trim() !== expected) {
      await ref.update({ dropOtpAttempts: attempts, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
      // 422 for the same reason as the pickup OTP above. Critical here: a 401 made
      // the client retry automatically, burning two of the five attempts per try.
      throw createError(`Invalid drop OTP (${attempts}/5 attempts)`, 422);
    }
    await ref.update({
      dropOtpVerified: true,
      dropOtpAttempts: attempts,
      riderPhase: "drop_verified",
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      timeline: admin.firestore.FieldValue.arrayUnion({
        status: "drop_otp_verified",
        note: "Drop OTP verified",
        actorId: riderId,
        actorRole: "rider",
        timestamp: new Date().toISOString(),
      }),
    });
  } else {
    throw createError("Unknown trip action", 400);
  }

  const updated = await getBookingById(bookingId);
  if (!updated) throw createError("Booking not found", 404);
  return updated;
};

/**
 * Rider advances status one step on their assigned booking
 */
export const updateBookingStatusByRider = async (
  bookingId: string,
  riderId: string,
  status: BookingStatus
): Promise<Booking> => {
  const booking = await getBookingById(bookingId);
  if (!booking) throw createError("Booking not found", 404);
  if (booking.riderId !== riderId) {
    throw createError("You are not assigned to this booking", 403);
  }

  const allowed = ["Picked", "Shipped", "Delivered"] as BookingStatus[];
  if (!allowed.includes(status)) {
    throw createError("Riders can only set Picked, Shipped, or Delivered", 400);
  }

  // Prefer fine-grained trip for Picked/Shipped; Delivered still uses this path
  if (status === "Picked" || status === "Shipped") {
    throw createError(
      "Use trip steps: Arrived → Pickup OTP → Started → Reached → Drop OTP",
      400
    );
  }

  const currentIdx = RIDER_STATUS_FLOW.indexOf(booking.status);
  const nextIdx = RIDER_STATUS_FLOW.indexOf(status);
  if (currentIdx < 0 || nextIdx !== currentIdx + 1) {
    // Allow Delivered from Shipped when drop OTP verified
    if (!(status === "Delivered" && booking.status === "Shipped")) {
      throw createError(
        `Invalid status transition from ${booking.status} to ${status}. Advance one step at a time.`,
        400
      );
    }
  }

  if (status === "Delivered") {
    if (booking.riderPhase !== "drop_verified" && !booking.dropOtpVerified) {
      throw createError("Verify drop OTP before marking Delivered", 400);
    }
    if (!booking.podSignature || !booking.podSignedBy) {
      throw createError("POD signature and recipient name are required before marking Delivered", 400);
    }
    const merchantCod = Number(booking.codAmount) || 0;
    if (merchantCod > 0 && !booking.codCollected) {
      throw createError(
        `Collect ₹${merchantCod} from the customer and mark it collected before delivering`,
        400
      );
    }
    if (booking.paymentMethod === "cod" && booking.paymentStatus !== "paid" && !booking.codCollected) {
      throw createError("Mark COD cash collected before delivering", 400);
    }
  }

  await updateBookingStatus(bookingId, status);

  if (status === "Delivered") {
    await db.collection("bookings").doc(bookingId).update({
      assignmentStatus: "completed",
      riderPhase: "delivered",
      deliveredAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      timeline: admin.firestore.FieldValue.arrayUnion({
        status: "Delivered",
        note: "Parcel delivered successfully",
        actorId: riderId,
        actorRole: "rider",
        timestamp: new Date().toISOString(),
      }),
    });
    // Settle the rider's books for this trip.
    if (booking.fare) {
      try {
        const { creditTripEarning, creditCashEarning } = await import("./earningsService");
        const { getPricingSettings } = await import("./pricingService");

        // Where the money already is decides which book it goes in.
        //
        // Cash: the customer paid the rider directly, so it is theirs — recorded
        // in the passbook, wallet untouched. Prepaid: the company holds it and
        // owes the rider, so the wallet is credited.
        //
        // This keys on codCollected, NOT on paymentStatus. Collecting the cash
        // sets paymentStatus to "paid" (see markCodCollectedByRider), so a
        // `paymentStatus !== "paid"` test is already false by the time earnings
        // settle. paymentStatus answers "has this order been paid for"; the
        // question here is "did the rider take the money".
        const tookCash =
          booking.paymentMethod === "cod" &&
          (booking.codCollected === true || booking.paymentStatus !== "paid");

        if (tookCash) {
          await creditCashEarning(riderId, bookingId, booking.fare);
        } else {
          await creditTripEarning(riderId, bookingId, booking.fare);
        }

        const pricing = await getPricingSettings();
        const riderShare = Math.round(
          booking.fare * (1 - (pricing.platformCommissionPct ?? 20) / 100)
        );

        const { sendNotificationToUser } = await import("./notificationService");
        sendNotificationToUser(riderId, {
          title: "₹ Earnings Credited",
          body: tookCash
            ? `₹${riderShare} earned on ${booking.trackingNumber} — you already have it in cash.`
            : `₹${riderShare} credited to your wallet for delivery ${booking.trackingNumber}.`,
          data: { type: "earning_credited", bookingId, amount: riderShare },
        }).catch(() => {});
      } catch (e: any) {
        console.error("[Delivered] earnings settlement failed:", e.message);
      }
    }
  }

  const updated = await getBookingById(bookingId);
  if (!updated) throw createError("Booking not found", 404);
  return updated;
};

/**
 * Rider marks COD collected; sets paymentStatus to paid
 */
export const markCodCollectedByRider = async (
  bookingId: string,
  riderId: string
): Promise<Booking> => {
  const booking = await getBookingById(bookingId);
  if (!booking) throw createError("Booking not found", 404);
  if (booking.riderId !== riderId) {
    throw createError("You are not assigned to this booking", 403);
  }
  const merchantCod = Number(booking.codAmount) || 0;
  const isRiderCash = booking.paymentMethod === "cod";

  if (merchantCod <= 0 && !isRiderCash) {
    throw createError("There is no cash to collect on this booking", 400);
  }
  if (["Cancelled", "Returned"].includes(booking.status)) {
    throw createError("Cannot collect COD on a closed booking", 400);
  }

  if (merchantCod > 0) {
    // A portal order. The money is the merchant's, so it comes off the rider's
    // wallet the moment they take it and stays off until an operator confirms
    // the deposit. paymentStatus is left alone — the delivery fee was paid from
    // the merchant's wallet before this job was ever offered, and rewriting it
    // here would claim this cash paid for the delivery.
    await db.collection("bookings").doc(bookingId).update({
      codCollected: true,
      codCollectedAt: admin.firestore.FieldValue.serverTimestamp(),
      codCollectedBy: riderId,
      // Owed back to us, unlike a customer booking's cash fare.
      codSettlementStatus: "pending",
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    try {
      const { debitCodCollected } = await import("./earningsService");
      await debitCodCollected(riderId, bookingId, merchantCod);
    } catch (e: any) {
      console.error(`[cod] wallet debit failed for ${bookingId}:`, e.message);
    }
  } else {
    await db.collection("bookings").doc(bookingId).update({
      codCollected: true,
      codCollectedAt: admin.firestore.FieldValue.serverTimestamp(),
      codCollectedBy: riderId,
      // The cash is the rider's earning, not a float they owe back, so there is
      // no deposit for an admin to confirm.
      codSettlementStatus: "not_applicable",
      paymentStatus: "paid",
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  }

  const updated = await getBookingById(bookingId);
  if (!updated) throw createError("Booking not found", 404);
  return updated;
};

/** Resend Pickup OTP SMS to sender */
export const resendPickupOtp = async (
  bookingId: string,
  requestedBy: "customer" | "admin"
): Promise<void> => {
  const booking = await getBookingById(bookingId);
  if (!booking) throw createError("Booking not found", 404);
  if (!booking.pickupOtp) throw createError("No pickup OTP on this booking", 400);
  const resendCount = booking.pickupOtpResendCount || 0;
  if (resendCount >= 3) throw createError("OTP resend limit reached (max 3). Contact support.", 429);

  // Re-pushed, never texted. Dispatch stopped sending the pickup OTP by SMS, but
  // this path kept doing it — so "resend" quietly put the code back on an
  // unencrypted channel, which is exactly what that change set out to stop.
  const { sendNotificationToUser } = await import("./notificationService");
  await sendNotificationToUser(booking.userId, {
    title: "Pickup OTP",
    body: `Share ${booking.pickupOtp} with your rider to hand over the parcel.`,
    data: {
      type: "pickup_otp",
      bookingId,
      pickupOtp: booking.pickupOtp,
    },
  });
  await db.collection("bookings").doc(bookingId).update({
    pickupOtpResendCount: admin.firestore.FieldValue.increment(1),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
};

/** Resend Drop OTP SMS to recipient */
export const resendDropOtp = async (
  bookingId: string,
  requestedBy: "customer" | "rider" | "admin"
): Promise<void> => {
  const booking = await getBookingById(bookingId);
  if (!booking) throw createError("Booking not found", 404);
  if (!booking.dropOtp) throw createError("No drop OTP on this booking", 400);
  const resendCount = booking.dropOtpResendCount || 0;
  if (resendCount >= 3) throw createError("OTP resend limit reached (max 3). Contact support.", 429);

  const { sendDropOtpSms } = await import("./smsService");
  await sendDropOtpSms(
    booking.drop.phone,
    booking.dropOtp,
    booking.pickup?.name || "sender",
    booking.trackingNumber || bookingId
  );
  await db.collection("bookings").doc(bookingId).update({
    dropOtpResendCount: admin.firestore.FieldValue.increment(1),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
};

/** Admin overrides OTP verification (fallback) */
export const adminOverrideOtp = async (
  bookingId: string,
  otpType: "pickup" | "drop",
  adminId: string
): Promise<Booking> => {
  const booking = await getBookingById(bookingId);
  if (!booking) throw createError("Booking not found", 404);

  const update: any = { updatedAt: admin.firestore.FieldValue.serverTimestamp() };
  const timelineEntry = {
    status: `${otpType}_otp_admin_override`,
    note: `${otpType} OTP manually verified by admin`,
    actorId: adminId,
    actorRole: "admin",
    timestamp: new Date().toISOString(),
  };

  if (otpType === "pickup") {
    update.pickupOtpVerified = true;
    update.riderPhase = "pickup_verified";
    update.timeline = admin.firestore.FieldValue.arrayUnion(timelineEntry);
    await db.collection("bookings").doc(bookingId).update(update);
    await updateBookingStatus(bookingId, "Picked");
  } else {
    update.dropOtpVerified = true;
    update.riderPhase = "drop_verified";
    update.timeline = admin.firestore.FieldValue.arrayUnion(timelineEntry);
    await db.collection("bookings").doc(bookingId).update(update);
  }

  const updated = await getBookingById(bookingId);
  if (!updated) throw createError("Booking not found", 404);
  return updated;
};

/** Rider marks delivery failed (cannot deliver) */
export const markDeliveryFailed = async (
  bookingId: string,
  riderId: string,
  reason: string
): Promise<Booking> => {
  const booking = await getBookingById(bookingId);
  if (!booking) throw createError("Booking not found", 404);
  if (booking.riderId !== riderId) throw createError("Not assigned", 403);
  if (!["Shipped", "Picked"].includes(booking.status)) {
    throw createError("Booking is not in a deliverable state", 400);
  }

  const attempts = (booking.deliveryAttempts || 0) + 1;
  const update: any = {
    deliveryAttempts: attempts,
    lastFailedAttemptAt: admin.firestore.FieldValue.serverTimestamp(),
    failedDeliveryReason: reason,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    timeline: admin.firestore.FieldValue.arrayUnion({
      status: "DeliveryFailed",
      note: `Attempt ${attempts} failed: ${reason}`,
      actorId: riderId,
      actorRole: "rider",
      timestamp: new Date().toISOString(),
    }),
  };

  if (attempts >= 2) {
    // After 2 failed attempts — initiate return
    update.status = "ReturnInProgress" as BookingStatus;
    update.returnInitiatedAt = admin.firestore.FieldValue.serverTimestamp();
    update.assignmentStatus = "assigned"; // rider still on the job for return
    update.timeline = admin.firestore.FieldValue.arrayUnion({
      status: "ReturnInProgress",
      note: "Maximum delivery attempts reached — returning to sender",
      actorId: riderId,
      actorRole: "rider",
      timestamp: new Date().toISOString(),
    });
  } else {
    update.status = "DeliveryFailed" as BookingStatus;
  }

  await db.collection("bookings").doc(bookingId).update(update);

  // Notify customer
  try {
    const { sendNotificationToUser } = await import("./notificationService");
    sendNotificationToUser(booking.userId, {
      title: attempts >= 2 ? "Returning parcel to you" : "Delivery attempt failed",
      body:
        attempts >= 2
          ? `We couldn't deliver your parcel ${booking.trackingNumber} after ${attempts} attempts. It is being returned to the pickup address.`
          : `Delivery attempt failed for ${booking.trackingNumber}. Reason: ${reason}. We'll try again.`,
      data: { type: attempts >= 2 ? "return_initiated" : "delivery_failed", bookingId, attempts },
    }).catch(() => {});
  } catch {}

  const updated = await getBookingById(bookingId);
  if (!updated) throw createError("Booking not found", 404);
  return updated;
};

/** Mark parcel returned to sender */
export const markReturned = async (
  bookingId: string,
  riderId: string
): Promise<Booking> => {
  const booking = await getBookingById(bookingId);
  if (!booking) throw createError("Booking not found", 404);
  if (booking.riderId !== riderId) throw createError("Not assigned", 403);
  if (booking.status !== "ReturnInProgress") {
    throw createError("Not in return state", 400);
  }

  await db.collection("bookings").doc(bookingId).update({
    status: "Returned" as BookingStatus,
    returnedAt: admin.firestore.FieldValue.serverTimestamp(),
    assignmentStatus: "completed",
    riderPhase: "delivered",
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    timeline: admin.firestore.FieldValue.arrayUnion({
      status: "Returned",
      note: "Parcel returned to sender",
      actorId: riderId,
      actorRole: "rider",
      timestamp: new Date().toISOString(),
    }),
  });

  // Partial earnings for return trip — rate set by admin (default 50%)
  if (booking.fare) {
    try {
      const { creditTripEarning } = await import("./earningsService");
      const { getPricingSettings } = await import("./pricingService");
      const pricing = await getPricingSettings();
      const returnPct = (pricing.returnTripRiderPct ?? 50) / 100;
      await creditTripEarning(riderId, bookingId, Math.round(booking.fare * returnPct));
    } catch {}
  }

  try {
    const { sendNotificationToUser } = await import("./notificationService");
    sendNotificationToUser(booking.userId, {
      title: "Parcel returned",
      body: `Your parcel ${booking.trackingNumber} has been returned to the pickup address.`,
      data: { type: "parcel_returned", bookingId },
    }).catch(() => {});
  } catch {}

  const updated = await getBookingById(bookingId);
  if (!updated) throw createError("Booking not found", 404);
  return updated;
};

/**
 * Rider or admin updates POD
 */
export const updatePODByRider = async (
  bookingId: string,
  riderId: string,
  podSignature: string,
  podSignedBy: string
): Promise<Booking> => {
  const booking = await getBookingById(bookingId);
  if (!booking) throw createError("Booking not found", 404);
  if (booking.riderId !== riderId) {
    throw createError("You are not assigned to this booking", 403);
  }
  return updatePODSignature(bookingId, podSignature, podSignedBy);
};

/**
 * Tracking payload for customer / admin (rider location + assignment)
 */
export const getBookingTracking = async (bookingId: string) => {
  const booking = await getBookingById(bookingId);
  if (!booking) throw createError("Booking not found", 404);

  let riderLocation: { lat: number; lon: number; updatedAt: Date } | null = null;
  if (booking.riderId) {
    const { getRiderById } = await import("./riderService");
    const rider = await getRiderById(booking.riderId);
    if (rider?.lastLocation) {
      riderLocation = rider.lastLocation;
    }
  }

  return {
    bookingId: booking.id,
    trackingNumber: booking.trackingNumber,
    status: booking.status,
    assignmentStatus: booking.assignmentStatus,
    rider: booking.riderId
      ? {
          id: booking.riderId,
          name: booking.riderName,
          // Withheld once the job is over — see stripRiderContact.
          phone: isJobOver(booking.status) ? undefined : booking.riderPhone,
          location: riderLocation,
        }
      : null,
    pickup: booking.pickup,
    drop: booking.drop,
  };
};

