/**
 * Booking Controller
 * Handles booking-related HTTP requests
 */

import { Request, Response, NextFunction } from "express";
import * as bookingService from "../services/bookingService";
import { createError } from "../utils/errorHandler";

/**
 * Create a new booking
 * POST /bookings
 */
export const createBooking = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const userId = req.user!.uid;
    const { pickup, drop, parcelDetails, fare, paymentMethod, couponCode, deliveryType, deliveryDate, senderLocation, serviceType } = req.body;

    // Validation
    if (!pickup || !drop || !parcelDetails) {
      throw createError("Pickup, drop, and parcel details are required", 400);
    }

    if (!pickup.name || !pickup.phone || !pickup.address || !pickup.city) {
      throw createError("Complete pickup address is required", 400);
    }

    if (!drop.name || !drop.phone || !drop.address || !drop.city) {
      throw createError("Complete drop address is required", 400);
    }

    if (!parcelDetails.type || !parcelDetails.weight) {
      throw createError("Parcel type and weight are required", 400);
    }

    // Validate payment method if provided
    if (paymentMethod && !["cod", "online"].includes(paymentMethod)) {
      throw createError("Invalid payment method. Must be 'cod' or 'online'", 400);
    }

    const booking = await bookingService.createBooking(userId, {
      pickup,
      drop,
      parcelDetails,
      fare,
      paymentMethod,
      couponCode,
      deliveryType,
      deliveryDate,
      senderLocation,
      serviceType,
    });

    res.status(201).json({
      success: true,
      data: { booking },
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Get booking by ID
 * GET /bookings/:id
 */
export const getBookingById = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { id } = req.params;
    const userId = req.user!.uid;
    const userRole = req.user!.role;

    const booking = await bookingService.getBookingById(id);

    if (!booking) {
      throw createError("Booking not found", 404);
    }

    // Check if user has permission (own booking, admin, or assigned rider)
    if (
      booking.userId !== userId &&
      userRole !== "admin" &&
      !(userRole === "rider" && booking.riderId === userId)
    ) {
      throw createError("Unauthorized to access this booking", 403);
    }

    // Enrich with rider's current location so the customer can compute ETA
    let riderLastLocation: { lat: number; lon: number; updatedAt?: any } | null = null;
    if ((booking as any).riderId && !["Delivered", "Cancelled", "Returned"].includes((booking as any).status)) {
      try {
        const { db } = await import("../config/firebase");
        const riderDoc = await db.collection("riders").doc((booking as any).riderId).get();
        const rd = riderDoc.data();
        if (rd?.lastLocation?.lat != null) {
          riderLastLocation = {
            lat: rd.lastLocation.lat,
            lon: rd.lastLocation.lon,
            updatedAt: rd.lastLocation.updatedAt?.toDate?.() || null,
          };
        }
      } catch { /* non-critical */ }
    }

    // Admins and the assigned rider keep the real contact; the customer loses it
    // once the job is finished.
    const forViewer =
      userRole === "admin" || (userRole === "rider" && booking.riderId === userId)
        ? (booking as any)
        : bookingService.stripRiderContact(booking as any);

    res.json({
      success: true,
      data: { booking: { ...forViewer, riderLastLocation } },
    });
  } catch (error: any) {
    next(error);
  }
};

export const rateBooking = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { id } = req.params;
    const userId = req.user!.uid;
    const { rating, note } = req.body;

    if (!rating || Number(rating) < 1 || Number(rating) > 5) {
      throw createError("rating must be between 1 and 5", 400);
    }

    const { db } = await import("../config/firebase");
    const adminFb = await import("firebase-admin");
    const doc = await db.collection("bookings").doc(id).get();
    if (!doc.exists) throw createError("Booking not found", 404);
    if (doc.data()!.userId !== userId) throw createError("Unauthorized", 403);

    await db.collection("bookings").doc(id).update({
      customerRating: Number(rating),
      customerRatingNote: String(note || "").trim(),
      customerRatedAt: adminFb.firestore.FieldValue.serverTimestamp(),
    });

    res.json({ success: true, message: "Rating submitted" });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Get live tracking for a booking (customer/admin)
 * GET /bookings/:id/tracking
 */
export const getBookingTracking = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { id } = req.params;
    const userId = req.user!.uid;
    const userRole = req.user!.role;

    const booking = await bookingService.getBookingById(id);
    if (!booking) throw createError("Booking not found", 404);

    if (booking.userId !== userId && userRole !== "admin") {
      throw createError("Unauthorized", 403);
    }

    const tracking = await bookingService.getBookingTracking(id);
    res.json({ success: true, data: { tracking } });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Get user's bookings
 * GET /bookings
 */
export const getUserBookings = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const userId = req.user!.uid;
    const limit = req.query.limit ? parseInt(req.query.limit as string) : 20;
    const lastDocId = req.query.lastDocId as string | undefined;

    // Log for debugging
    console.log(`[getUserBookings] Fetching bookings for user: ${userId}, limit: ${limit}`);

    const result = await bookingService.getUserBookings(userId, {
      limit: Math.min(limit, 50), // Max 50 per page
      lastDocId,
    });

    // Validate that all bookings belong to this user (security check)
    const invalidBookings = result.bookings.filter((b) => b.userId !== userId);
    if (invalidBookings.length > 0) {
      console.error(`[getUserBookings] SECURITY WARNING: Found ${invalidBookings.length} bookings not belonging to user ${userId}`);
      // Filter out invalid bookings
      const validBookings = result.bookings.filter((b) => b.userId === userId);
      res.json({
        success: true,
        data: {
          bookings: validBookings.map(bookingService.stripRiderContact),
          hasMore: result.hasMore,
          lastDocId: validBookings.length > 0 ? validBookings[validBookings.length - 1].id : undefined,
        },
      });
      return;
    }

    console.log(`[getUserBookings] Returning ${result.bookings.length} bookings for user: ${userId}, hasMore: ${result.hasMore}`);

    res.json({
      success: true,
      data: {
        // Past orders must not keep exposing the rider's number.
        bookings: result.bookings.map(bookingService.stripRiderContact),
        hasMore: result.hasMore,
        lastDocId: result.lastDocId,
      },
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Get all bookings (Admin only)
 * GET /bookings/admin/all
 */
export const getAllBookings = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { status, paymentStatus, assignmentStatus, limit, lastDocId } = req.query;

    const filters: {
      status?: bookingService.BookingStatus;
      paymentStatus?: bookingService.PaymentStatus;
      assignmentStatus?: bookingService.AssignmentStatus;
    } = {};

    if (status) {
      filters.status = status as bookingService.BookingStatus;
    }

    if (paymentStatus) {
      filters.paymentStatus = paymentStatus as bookingService.PaymentStatus;
    }

    if (assignmentStatus) {
      filters.assignmentStatus = assignmentStatus as bookingService.AssignmentStatus;
    }

    const result = await bookingService.getAllBookings(filters, {
      limit: limit ? Math.min(parseInt(limit as string), 50) : 20, // Max 50 per page
      lastDocId: lastDocId as string | undefined,
    });

    res.json({
      success: true,
      data: {
        bookings: result.bookings,
        hasMore: result.hasMore,
        lastDocId: result.lastDocId,
      },
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Update booking status
 * PATCH /bookings/:id/status
 */
export const updateBookingStatus = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { id } = req.params;
    const { status, returnReason } = req.body;
    const userId = req.user!.uid;
    const userRole = req.user!.role;

    if (!status) {
      throw createError("Status is required", 400);
    }

    const validStatuses: bookingService.BookingStatus[] = ["Created", "Picked", "Shipped", "Delivered", "Returned", "Cancelled"];
    if (!validStatuses.includes(status)) {
      throw createError("Invalid status", 400);
    }

    // If status is "Returned", returnReason is required
    if (status === "Returned" && !returnReason) {
      throw createError("Return reason is required for returned parcels", 400);
    }

    // Check if booking exists and user has permission
    const booking = await bookingService.getBookingById(id);
    if (!booking) {
      throw createError("Booking not found", 404);
    }

    // Only admin can update status, or user can cancel their own booking (if status is Created or PendingPayment)
    if (userRole !== "admin") {
      if (booking.userId !== userId) {
        throw createError("Unauthorized to update booking status", 403);
      }
      // Users can only cancel their own bookings if status is Created or PendingPayment
      if (status === "Cancelled") {
        if (booking.status !== "Created" && booking.status !== "PendingPayment") {
          throw createError("Cannot cancel booking that has already been processed", 400);
        }
      } else if (status !== "Created") {
        throw createError("Unauthorized to update booking status", 403);
      }
    }

    await bookingService.updateBookingStatus(id, status, returnReason);

    const updatedBooking = await bookingService.getBookingById(id);

    res.json({
      success: true,
      data: { booking: updatedBooking },
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Update payment status
 * PATCH /bookings/:id/payment-status
 */
export const updatePaymentStatus = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { id } = req.params;
    const { paymentStatus } = req.body;
    const userRole = req.user!.role;

    if (!paymentStatus) {
      throw createError("Payment status is required", 400);
    }

    const validPaymentStatuses: bookingService.PaymentStatus[] = ["pending", "paid", "failed", "refunded"];
    if (!validPaymentStatuses.includes(paymentStatus)) {
      throw createError("Invalid payment status", 400);
    }

    // Only admin can update payment status
    if (userRole !== "admin") {
      throw createError("Unauthorized to update payment status", 403);
    }

    await bookingService.updatePaymentStatus(id, paymentStatus);

    const updatedBooking = await bookingService.getBookingById(id);

    res.json({
      success: true,
      data: { booking: updatedBooking },
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Get booking by tracking number
 * GET /bookings/track/:trackingNumber
 */
export const getBookingByTrackingNumber = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { trackingNumber } = req.params;

    if (!trackingNumber) {
      throw createError("Tracking number is required", 400);
    }

    const booking = await bookingService.getBookingByTrackingNumber(trackingNumber);

    if (!booking) {
      throw createError("Booking not found", 404);
    }

    // This route is public — anyone with a tracking number reaches it, so the
    // rider's contact must never survive past the end of the job here.
    res.json({
      success: true,
      data: { booking: bookingService.stripRiderContact(booking as any) },
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Search bookings (Admin only)
 * GET /bookings/admin/search
 */
export const searchBookings = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { q, status, paymentStatus } = req.query;

    if (!q || typeof q !== "string") {
      throw createError("Search query is required", 400);
    }

    const filters: {
      status?: bookingService.BookingStatus;
      paymentStatus?: bookingService.PaymentStatus;
    } = {};

    if (status) {
      filters.status = status as bookingService.BookingStatus;
    }

    if (paymentStatus) {
      filters.paymentStatus = paymentStatus as bookingService.PaymentStatus;
    }

    const bookings = await bookingService.searchBookings(q, filters);

    res.json({
      success: true,
      data: { bookings },
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Update booking fare (Admin only)
 * PATCH /bookings/:id/fare
 */
export const updateFare = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { id } = req.params;
    const { fare } = req.body;

    if (fare === undefined || fare === null) {
      throw createError("Fare is required", 400);
    }

    if (typeof fare !== "number" || fare < 0) {
      throw createError("Fare must be a positive number", 400);
    }

    await bookingService.updateFare(id, fare);

    const updatedBooking = await bookingService.getBookingById(id);

    res.json({
      success: true,
      data: { booking: updatedBooking },
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Update POD signature (Admin only)
 * PATCH /bookings/:id/pod
 */
export const updatePODSignature = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { id } = req.params;
    const { podSignature, podSignedBy } = req.body;
    const userRole = req.user!.role;

    if (!podSignature || !podSignedBy) {
      throw createError("POD signature and signed by name are required", 400);
    }

    // Only admin can update POD signature
    if (userRole !== "admin") {
      throw createError("Unauthorized to update POD signature", 403);
    }

    const booking = await bookingService.updatePODSignature(id, podSignature, podSignedBy);

    res.json({
      success: true,
      data: { booking },
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Get booking statistics (Admin only)
 */
export const getBookingStatistics = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const statistics = await bookingService.getBookingStatistics();
    res.json({ success: true, data: { statistics } });
  } catch (error: any) {
    next(error);
  }
};

export const cancelBooking = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;
    if (!reason) throw createError("reason is required", 400);
    const { cancelBooking: doCancel } = await import("../services/cancellationService");
    const result = await doCancel(id, "customer", reason, req.user!.uid);
    res.json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
};

export const adminCancelBooking = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const { reason, note } = req.body;
    if (!reason) throw createError("reason is required", 400);
    const { cancelBooking: doCancel } = await import("../services/cancellationService");
    const result = await doCancel(id, "admin", reason, req.user!.uid, note);
    res.json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
};

export const resendPickupOtp = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    await bookingService.resendPickupOtp(id, "customer");
    res.json({ success: true, message: "Pickup OTP resent" });
  } catch (error) {
    next(error);
  }
};

export const resendDropOtp = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    await bookingService.resendDropOtp(id, "customer");
    res.json({ success: true, message: "Delivery OTP resent to recipient" });
  } catch (error) {
    next(error);
  }
};

export const adminOverrideOtp = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const { otpType } = req.body;
    if (otpType !== "pickup" && otpType !== "drop") throw createError("otpType must be pickup or drop", 400);
    const booking = await bookingService.adminOverrideOtp(id, otpType, req.user!.uid);
    res.json({ success: true, data: { booking }, message: `${otpType} OTP manually verified` });
  } catch (error) {
    next(error);
  }
};

export const getUnsettledCod = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { getUnsettledCod: getUnsettled } = await import("../services/earningsService");
    const records = await getUnsettled();
    res.json({ success: true, data: { records } });
  } catch (error) {
    next(error);
  }
};

export const settleCod = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const booking = await bookingService.getBookingById(id);
    if (!booking) throw createError("Booking not found", 404);
    const { settleCod: doSettle } = await import("../services/earningsService");
    await doSettle(booking.riderId!, id, booking.fare || 0, req.user!.uid);
    res.json({ success: true, message: "COD marked as settled" });
  } catch (error) {
    next(error);
  }
};

export const getWithdrawalRequests = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { getAllWithdrawalRequests } = await import("../services/earningsService");
    const { status } = req.query;
    const requests = await getAllWithdrawalRequests(status as any);
    res.json({ success: true, data: { requests } });
  } catch (error) {
    next(error);
  }
};

export const processWithdrawal = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const { action, utrRef } = req.body;
    if (!["approve", "reject", "paid"].includes(action)) throw createError("Invalid action", 400);
    const { processWithdrawal: doProcess } = await import("../services/earningsService");
    await doProcess(id, action, req.user!.uid, utrRef);
    res.json({ success: true, message: `Withdrawal ${action}d` });
  } catch (error) {
    next(error);
  }
};
