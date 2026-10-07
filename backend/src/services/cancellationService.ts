/**
 * Cancellation Service
 * Customer / Rider / Admin cancel flows with fee logic
 */

import * as admin from "firebase-admin";
import { db } from "../config/firebase";
import { createError } from "../utils/errorHandler";
import { getBookingById, updateBookingStatus } from "./bookingService";
import { AppCreds } from "../config/creds";

export type CancelledBy = "customer" | "rider" | "admin";

export const CANCELLATION_REASONS = {
  customer: [
    "Changed my mind",
    "Wrong address entered",
    "Duplicate booking",
    "Parcel not ready",
    "Found cheaper option",
    "Other",
  ],
  rider: [
    "Customer not reachable",
    "Parcel too heavy / oversized",
    "Unsafe area",
    "Emergency",
    "Other",
  ],
  admin: ["Fraud suspected", "Policy violation", "Duplicate booking", "Manual override", "Other"],
};

export interface CancelResult {
  bookingId: string;
  cancellationFee: number;
  refundAmount: number;
  cancelledBy: CancelledBy;
  reason: string;
}

export const cancelBooking = async (
  bookingId: string,
  cancelledBy: CancelledBy,
  reason: string,
  actorId: string,
  adminNote?: string
): Promise<CancelResult> => {
  const booking = await getBookingById(bookingId);
  if (!booking) throw createError("Booking not found", 404);

  if (["Delivered", "Cancelled", "Returned"].includes(booking.status)) {
    throw createError("Booking is already closed", 400);
  }

  // Block cancellation after pickup OTP verified
  if (
    cancelledBy === "customer" &&
    (booking.status === "Picked" ||
      booking.status === "Shipped" ||
      booking.riderPhase === "pickup_verified" ||
      booking.riderPhase === "started" ||
      booking.riderPhase === "reached_drop" ||
      booking.riderPhase === "drop_verified")
  ) {
    throw createError(
      "Cannot cancel — parcel has already been picked up. Contact support.",
      400
    );
  }

  // Rider can only cancel before arrived_pickup
  if (
    cancelledBy === "rider" &&
    booking.riderId !== actorId
  ) {
    throw createError("Not assigned to this booking", 403);
  }
  // The cutoff is custody, not arrival. Until the pickup OTP is verified the parcel
  // is still with the sender, so a rider who arrives to a no-show or a wrong address
  // must be able to back out. Blocking at arrived_pickup stranded them completely:
  // cancel was refused here, and markDeliveryFailed also refuses because the booking
  // is still "Created" — so the suggested alternative could never work either. The
  // order then stayed active forever, which also blocked them from going offline.
  if (
    cancelledBy === "rider" &&
    (booking.riderPhase === "pickup_verified" ||
      booking.riderPhase === "started" ||
      booking.riderPhase === "reached_drop" ||
      booking.riderPhase === "drop_verified")
  ) {
    throw createError(
      "Cannot cancel — you've already collected the parcel. Use Cannot Deliver instead.",
      400
    );
  }

  // Calculate cancellation fee
  let cancellationFee = 0;
  if (cancelledBy === "customer" && booking.riderId) {
    // Rider was assigned — customer pays cancellation fee
    cancellationFee = AppCreds.pricing.cancellationFeeAfterAssign;
  }

  const farePaid =
    booking.paymentStatus === "paid" ? booking.fare || 0 : 0;
  const refundAmount = Math.max(0, farePaid - cancellationFee);

  const updateData: any = {
    status: "Cancelled",
    cancelledBy,
    cancellationReason: reason,
    cancellationFee,
    refundAmount,
    cancelledAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  };
  if (adminNote) updateData.adminNote = adminNote;

  // Append to timeline
  updateData.timeline = admin.firestore.FieldValue.arrayUnion({
    status: "Cancelled",
    note: `Cancelled by ${cancelledBy}: ${reason}`,
    actorId,
    actorRole: cancelledBy,
    timestamp: new Date().toISOString(),
  });

  await db.collection("bookings").doc(bookingId).update(updateData);

  // Track rider cancellations
  if (cancelledBy === "rider" && booking.riderId) {
    await db
      .collection("riders")
      .doc(booking.riderId)
      .update({
        cancellationCount: admin.firestore.FieldValue.increment(1),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
  }

  // Initiate refund if applicable
  if (refundAmount > 0 && booking.paymentMethod === "online") {
    try {
      await db.collection("refundRequests").add({
        bookingId,
        userId: booking.userId,
        amount: refundAmount,
        status: "pending",
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    } catch {}
  }

  // Notifications
  try {
    const { sendNotificationToUser } = await import("./notificationService");
    const { sendCancellationSms } = await import("./smsService");

    const customerPhone = booking.pickup.phone;
    if (customerPhone) {
      sendCancellationSms(customerPhone, booking.trackingNumber || bookingId, refundAmount).catch(() => {});
    }

    sendNotificationToUser(booking.userId, {
      title: "Booking Cancelled",
      body:
        refundAmount > 0
          ? `Your booking ${booking.trackingNumber} was cancelled. Refund of ₹${refundAmount} will be processed in 5-7 days.`
          : `Your booking ${booking.trackingNumber} has been cancelled.`,
      data: { type: "booking_cancelled", bookingId, refundAmount },
    }).catch(() => {});

    if (booking.riderId && cancelledBy !== "rider") {
      sendNotificationToUser(booking.riderId, {
        title: "Booking Cancelled",
        body: `Booking ${booking.trackingNumber || bookingId} was cancelled by the ${cancelledBy}.`,
        data: { type: "booking_cancelled", bookingId },
      }).catch(() => {});
    }
  } catch {}

  return { bookingId, cancellationFee, refundAmount, cancelledBy, reason };
};
