/**
 * Rider Controller
 * Rider job, status, location, COD endpoints
 */

import { Request, Response, NextFunction } from "express";
import { createError } from "../utils/errorHandler";
import * as riderService from "../services/riderService";
import * as dispatchService from "../services/dispatchService";
import * as bookingService from "../services/bookingService";
import { BookingStatus } from "../services/bookingService";

export const getMyProfile = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const rider = await riderService.ensureRiderProfile(req.user!.uid);
    res.json({ success: true, data: { rider } });
  } catch (error) {
    next(error);
  }
};

export const setOnline = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { isOnline } = req.body;
    if (typeof isOnline !== "boolean") {
      throw createError("isOnline boolean is required", 400);
    }
    const rider = await riderService.setRiderOnline(req.user!.uid, isOnline);
    if (isOnline) {
      try {
        const { checkOfferTimeouts, offerBookingToNearbyRiders } = await import(
          "../services/dispatchService"
        );
        checkOfferTimeouts().catch(() => {});
        // Re-broadcast nearby unassigned Created bookings so going online gets offers fast
        try {
          const snap = await (
            await import("../config/firebase")
          ).db
            .collection("bookings")
            .where("status", "==", "Created")
            .limit(20)
            .get();
          for (const doc of snap.docs) {
            const d = doc.data();
            if (d.riderId || d.assignmentStatus === "assigned") continue;
            if (
              d.assignmentStatus === "unassigned" ||
              !d.assignmentStatus ||
              (d.assignmentStatus === "offered" &&
                Array.isArray(d.offeredTo) &&
                !d.offeredTo.includes(req.user!.uid))
            ) {
              offerBookingToNearbyRiders(doc.id).catch(() => {});
            }
          }
        } catch {
          /* best effort */
        }
      } catch {
        /* ignore */
      }
    }
    res.json({ success: true, data: { rider } });
  } catch (error) {
    next(error);
  }
};

export const updateLocation = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { lat, lon } = req.body;
    const latitude = typeof lat === "string" ? parseFloat(lat) : lat;
    const longitude = typeof lon === "string" ? parseFloat(lon) : lon;
    await riderService.updateRiderLocation(req.user!.uid, latitude, longitude);
    res.json({ success: true, message: "Location updated" });
  } catch (error) {
    next(error);
  }
};

export const submitKyc = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { name, city, vehicleType, vehicleNumber, licenseNumber, aadhaarLast4 } =
      req.body;
    const rider = await riderService.submitRiderKyc(req.user!.uid, {
      name,
      city,
      vehicleType,
      vehicleNumber,
      licenseNumber,
      aadhaarLast4,
    });
    res.json({
      success: true,
      data: { rider },
      message: "KYC submitted successfully",
    });
  } catch (error) {
    next(error);
  }
};

const TERMINAL_STATUSES = ["Delivered", "Cancelled", "Returned"];

/**
 * Everything the rider app receives passes through here.
 *
 * Beyond stripping OTPs, this controls when customer phone numbers are disclosed.
 * A rider can see them only while the job is genuinely theirs and still running:
 * not on jobs merely offered to them, and not once the order has closed. Masking
 * happens server-side rather than in the UI because anything delivered to the
 * device is disclosed regardless of whether a screen chooses to render it.
 *
 * Curried so list endpoints can pass it straight to .map().
 */
/** Phases at or past the parcel being collected. */
const AFTER_PICKUP_PHASES = [
  "pickup_verified",
  "started",
  "reached_drop",
  "drop_verified",
  "delivered",
];

const stripForRider =
  (viewerId: string) =>
  (booking: bookingService.Booking) => {
    const { pickupOtp, dropOtp, ...rest } = booking as any;

    const isMine = rest.riderId === viewerId;
    const isClosed = TERMINAL_STATUSES.includes(rest.status);

    if (!isMine || isClosed) {
      if (rest.pickup) rest.pickup = { ...rest.pickup, phone: null };
      if (rest.drop) rest.drop = { ...rest.drop, phone: null };
      rest.customerPhone = null;
      return rest;
    }

    // The receiver's number is only needed once the rider actually has the
    // parcel. Before that there is nothing to coordinate, and handing it over
    // early exposes someone who has not been contacted yet — on a job the rider
    // might still decline or cancel.
    const phase = rest.riderPhase || "assigned";
    const collected =
      AFTER_PICKUP_PHASES.includes(phase) ||
      ["Picked", "Shipped", "Delivered"].includes(rest.status);

    if (!collected && rest.drop) {
      rest.drop = { ...rest.drop, phone: null };
    }

    return rest;
  };

export const getOpenJobs = async (req: Request, res: Response, next: NextFunction) => {
  try {
    await riderService.ensureRiderProfile(req.user!.uid);
    const jobs = await dispatchService.listOpenJobsForRider(req.user!.uid);
    res.json({
      success: true,
      data: { jobs: jobs.map(stripForRider(req.user!.uid)) },
    });
  } catch (error) {
    next(error);
  }
};

export const getMyJobs = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const includeCompleted = req.query.includeCompleted !== "false";
    const jobs = await dispatchService.listRiderJobs(req.user!.uid, includeCompleted);
    res.json({
      success: true,
      data: { jobs: jobs.map(stripForRider(req.user!.uid)) },
    });
  } catch (error) {
    next(error);
  }
};

export const getJobById = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const booking = await bookingService.getBookingById(id);
    if (!booking) throw createError("Booking not found", 404);

    const riderId = req.user!.uid;
    const offeredTo = booking.offeredTo || [];
    const canView =
      booking.riderId === riderId ||
      offeredTo.includes(riderId) ||
      (!booking.riderId &&
        ["unassigned", "offered"].includes(booking.assignmentStatus || "unassigned") &&
        booking.status === "Created");

    if (!canView) throw createError("Unauthorized", 403);

    // The list endpoint computes these but this one did not, so the job screen
    // showed "—" for Distance and no ETA on a job opened directly.
    const { computeDistances } = await import("../services/dispatchService");
    const rider = await riderService.getRiderById(riderId);
    const riderLocation = rider?.lastLocation
      ? { lat: rider.lastLocation.lat, lon: rider.lastLocation.lon }
      : null;
    const { distanceKm, pickupToDropKm } = await computeDistances(booking, riderLocation);

    res.json({
      success: true,
      data: {
        booking: { ...stripForRider(req.user!.uid)(booking), distanceKm, pickupToDropKm },
      },
    });
  } catch (error) {
    next(error);
  }
};

export const acceptJob = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const booking = await dispatchService.acceptBooking(id, req.user!.uid);
    res.json({
      success: true,
      data: { booking: stripForRider(req.user!.uid)(booking) },
      message: "Job accepted",
    });
  } catch (error) {
    next(error);
  }
};

export const declineJob = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const { reason } = req.body || {};
    await dispatchService.declineBooking(
      id,
      req.user!.uid,
      reason === "timeout" ? "timeout" : "declined"
    );
    res.json({ success: true, message: "Job declined" });
  } catch (error) {
    next(error);
  }
};

export const updateJobStatus = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    if (!status) throw createError("status is required", 400);
    const booking = await bookingService.updateBookingStatusByRider(
      id,
      req.user!.uid,
      status as BookingStatus
    );
    res.json({ success: true, data: { booking: stripForRider(req.user!.uid)(booking) } });
  } catch (error) {
    next(error);
  }
};

export const advanceTrip = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const { action, otp, lat, lon } = req.body;
    if (!action) throw createError("action is required", 400);
    const coords =
      typeof lat === "number" && typeof lon === "number" ? { lat, lon } : undefined;
    const booking = await bookingService.advanceRiderTrip(
      id,
      req.user!.uid,
      action,
      otp,
      coords
    );
    res.json({ success: true, data: { booking: stripForRider(req.user!.uid)(booking) } });
  } catch (error) {
    next(error);
  }
};

export const updateJobPod = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const { podSignature, podSignedBy } = req.body;
    if (!podSignature || !podSignedBy) {
      throw createError("podSignature and podSignedBy are required", 400);
    }
    const booking = await bookingService.updatePODByRider(
      id,
      req.user!.uid,
      podSignature,
      podSignedBy
    );
    res.json({ success: true, data: { booking: stripForRider(req.user!.uid)(booking) } });
  } catch (error) {
    next(error);
  }
};

export const markCodCollected = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const booking = await bookingService.markCodCollectedByRider(id, req.user!.uid);
    res.json({
      success: true,
      data: { booking: stripForRider(req.user!.uid)(booking) },
      message: "COD marked as collected",
    });
  } catch (error) {
    next(error);
  }
};

export const markDeliveryFailed = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;
    if (!reason) throw createError("reason is required", 400);
    const booking = await bookingService.markDeliveryFailed(id, req.user!.uid, reason);
    res.json({ success: true, data: { booking: stripForRider(req.user!.uid)(booking) } });
  } catch (error) {
    next(error);
  }
};

export const markReturned = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const booking = await bookingService.markReturned(id, req.user!.uid);
    res.json({ success: true, data: { booking: stripForRider(req.user!.uid)(booking) } });
  } catch (error) {
    next(error);
  }
};

export const resendDropOtp = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    await bookingService.resendDropOtp(id, "rider");
    res.json({ success: true, message: "OTP resent to recipient" });
  } catch (error) {
    next(error);
  }
};

export const cancelJob = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;
    if (!reason) throw createError("reason is required", 400);
    const { cancelBooking } = await import("../services/cancellationService");
    const result = await cancelBooking(id, "rider", reason, req.user!.uid);
    res.json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
};

export const updateKycDocuments = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { licensePhotoUrl, rcPhotoUrl, aadhaarPhotoUrl, selfieUrl } = req.body;
    await riderService.updateRiderKycDocuments(req.user!.uid, {
      licensePhotoUrl, rcPhotoUrl, aadhaarPhotoUrl, selfieUrl,
    });
    res.json({ success: true, message: "Documents updated" });
  } catch (error) {
    next(error);
  }
};

export const updateBankDetails = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { bankAccountNumber, ifscCode, bankName, accountHolderName, upiId } = req.body;
    await riderService.updateRiderBankDetails(req.user!.uid, {
      bankAccountNumber, ifscCode, bankName, accountHolderName, upiId,
    });
    res.json({ success: true, message: "Bank details updated" });
  } catch (error) {
    next(error);
  }
};

export const getEarnings = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { getWalletSummary } = await import("../services/earningsService");
    const summary = await getWalletSummary(req.user!.uid);
    res.json({ success: true, data: summary });
  } catch (error) {
    next(error);
  }
};

export const getWallet = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { getWalletSummary } = await import("../services/earningsService");
    const summary = await getWalletSummary(req.user!.uid);
    res.json({ success: true, data: summary });
  } catch (error) {
    next(error);
  }
};

export const requestWithdrawal = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { amount } = req.body;
    if (!amount || isNaN(Number(amount))) throw createError("Valid amount is required", 400);
    const { requestWithdrawal: reqW } = await import("../services/earningsService");
    const id = await reqW(req.user!.uid, Number(amount));
    res.json({ success: true, data: { requestId: id }, message: "Withdrawal request submitted" });
  } catch (error) {
    next(error);
  }
};

/**
 * The rate card shown in the rider app.
 *
 * Resolved for the rider's own city, so a rider in a city with its own card
 * sees that city's numbers rather than the global defaults.
 */
export const getRiderRateCard = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const rider = await riderService.getRiderById(req.user!.uid);
    const { resolvePricing } = await import("../services/pricingService");
    // Priced where the rider is working, not where they registered.
    const { pricing, rateCard } = await resolvePricing(
      (rider as any)?.currentCity || rider?.city
    );

    res.json({
      success: true,
      data: {
        city: rateCard || (rider as any)?.currentCity || rider?.city || null,
        basePerOrder: pricing.riderBasePerOrder,
        perMinute: pricing.riderPerMinute,
        distanceTiers: [
          {
            label: `0 to ${pricing.riderTier1UptoKm} km`,
            ratePerKm: pricing.riderTier1PerKm,
          },
          {
            label: `${pricing.riderTier1UptoKm} to ${pricing.riderTier2UptoKm} km`,
            ratePerKm: pricing.riderTier2PerKm,
          },
          {
            label: `${pricing.riderTier2UptoKm} km and above`,
            ratePerKm: pricing.riderTier3PerKm,
          },
        ],
      },
    });
  } catch (error) {
    next(error);
  }
};

export const getTransactions = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { getTransactionHistory } = await import("../services/earningsService");
    const txns = await getTransactionHistory(req.user!.uid);
    res.json({ success: true, data: { transactions: txns } });
  } catch (error) {
    next(error);
  }
};

export const submitJobFeedback = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const riderId = req.user!.uid;
    const { feedback } = req.body;
    if (!["good", "okay", "bad"].includes(feedback)) {
      throw createError("feedback must be good, okay, or bad", 400);
    }
    const { db } = await import("../config/firebase");
    const adminFb = await import("firebase-admin");
    await db.collection("bookings").doc(id).update({
      riderFeedback: feedback,
      riderFeedbackAt: adminFb.firestore.FieldValue.serverTimestamp(),
    });
    res.json({ success: true, message: "Feedback recorded" });
  } catch (error) {
    next(error);
  }
};

export const verifyPan = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const riderId = req.user!.uid;
    const { pan } = req.body;
    if (!pan) throw createError("pan is required", 400);

    const { verifyPan: cgpeyVerifyPan } = await import("../services/cgpeyService");
    const result = await cgpeyVerifyPan(String(pan).toUpperCase().trim());

    const { db } = await import("../config/firebase");
    const adminFb = await import("firebase-admin");
    await db.collection("riders").doc(riderId).update({
      panVerified: true,
      panNumber: String(pan).toUpperCase().trim(),
      panName: result.name || null,
      panVerifiedAt: adminFb.firestore.FieldValue.serverTimestamp(),
      updatedAt: adminFb.firestore.FieldValue.serverTimestamp(),
    });

    res.json({ success: true, message: "PAN verified", data: { name: result.name } });
  } catch (error) {
    next(error);
  }
};

export const verifyDl = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const riderId = req.user!.uid;
    const { licenceNumber, dob } = req.body;
    if (!licenceNumber || !dob) throw createError("licenceNumber and dob are required", 400);

    const { verifyDrivingLicence, normalizeLicenceNumber } = await import(
      "../services/cgpeyService"
    );
    // Normalised in the service too; done here so the stored number matches the
    // one that was actually verified rather than whatever spacing was typed.
    const licence = normalizeLicenceNumber(String(licenceNumber));
    const result = await verifyDrivingLicence(licence, String(dob).trim());

    // An expired or suspended licence verifies perfectly well — the record exists
    // and the details match, so `success: true` says nothing about roadworthiness.
    // Accepting it would put a rider on the road without a valid licence.
    if (result.isExpired) {
      throw createError(
        `This driving licence expired on ${result.validUpto}. Please renew it and try again.`,
        422
      );
    }
    if (result.licenceStatus && result.licenceStatus.toLowerCase() !== "active") {
      throw createError(
        `This driving licence is not active (status: ${result.licenceStatus}).`,
        422
      );
    }

    const { db } = await import("../config/firebase");
    const adminFb = await import("firebase-admin");
    await db.collection("riders").doc(riderId).update({
      dlVerified: true,
      licenseNumber: result.licenceNumber || licence,
      dob: String(dob).trim(),
      dlName: result.name || null,
      dlValidUpto: result.validUpto || null,
      dlIssueDate: result.issueDate || null,
      dlStatus: result.licenceStatus || null,
      // MCWG / LMV / TRANS — what the rider is actually licensed to drive.
      dlVehicleClasses: result.vehicleClasses || null,
      dlRtoState: result.rtoState || null,
      dlRtoAuthority: result.rtoAuthority || null,
      dlAddress: result.address || null,
      dlVerifiedAt: adminFb.firestore.FieldValue.serverTimestamp(),
      updatedAt: adminFb.firestore.FieldValue.serverTimestamp(),
    });

    res.json({
      success: true,
      message: "Driving licence verified",
      data: {
        name: result.name,
        licenceNumber: result.licenceNumber,
        validUpto: result.validUpto,
        issueDate: result.issueDate,
        vehicleClasses: result.vehicleClasses,
        licenceStatus: result.licenceStatus,
        rtoState: result.rtoState,
        rtoAuthority: result.rtoAuthority,
      },
    });
  } catch (error) {
    next(error);
  }
};

export const initiateDigilocker = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const riderId = req.user!.uid;
    const { mobileNumber } = req.body;
    if (!mobileNumber) throw createError("mobileNumber is required", 400);

    const { ENV } = await import("../config/env");
    const redirectUrl = `${ENV.BACKEND_URL}/kyc/digilocker-callback?riderId=${riderId}`;

    const { initiateDigilocker: cgpeyInitiate } = await import("../services/cgpeyService");
    const result = await cgpeyInitiate(String(mobileNumber).trim(), redirectUrl);

    if (result.requestId) {
      const { db } = await import("../config/firebase");
      const adminFb = await import("firebase-admin");
      await db.collection("riders").doc(riderId).update({
        digilockerRequestId: result.requestId,
        updatedAt: adminFb.firestore.FieldValue.serverTimestamp(),
      });
    }

    res.json({ success: true, data: { url: result.url, requestId: result.requestId } });
  } catch (error) {
    next(error);
  }
};

const kycPage = (title: string, body: string, color: string) =>
  "<html><body style='font-family:sans-serif;text-align:center;padding:40px'>" +
  `<h2 style='color:${color}'>${title}</h2>` +
  `<p>${body}</p>` +
  "</body></html>";

/**
 * Where DigiLocker sends the rider's browser when the consent flow ends.
 *
 * This used to mark the rider verified purely because something hit the URL
 * with a riderId on it. That is not a verification — it is a GET request.
 * Anyone who knew a rider id could have opened this link and passed their KYC.
 *
 * So the redirect is now treated as nothing more than a hint that it is worth
 * asking the provider. The provider's answer decides.
 */
export const digilockerCallback = async (req: Request, res: Response, next: NextFunction) => {
  try {
    // Logged in full because the provider decides what comes back here. Our
    // riderId is on the redirect URL we handed over, but it only survives if
    // the provider preserves the query string — and when it does not, this is
    // the only record of what it sent instead.
    console.log(`[kyc] digilocker callback query: ${JSON.stringify(req.query)}`);

    let riderId = String(req.query.riderId || "");

    // Fall back to the record itself. Every initiation stores its recordId on
    // the rider, so a callback carrying one identifies the rider without our
    // query parameter surviving the round trip.
    if (!riderId) {
      const recordId = String(
        req.query.recordId || req.query.record_id || req.query.state || ""
      );
      if (recordId) {
        const { db } = await import("../config/firebase");
        const match = await db
          .collection("riders")
          .where("digilockerRequestId", "==", recordId)
          .limit(1)
          .get();
        if (!match.empty) {
          riderId = match.docs[0].id;
          console.log(`[kyc] resolved rider ${riderId} from recordId ${recordId}`);
        }
      }
    }

    if (!riderId) {
      // Not an error the rider can act on, and not necessarily a failure: the
      // app checks the real status itself when they come back.
      console.warn(`[kyc] callback could not identify a rider — query=${JSON.stringify(req.query)}`);
      return res.send(
        kycPage(
          "Almost done",
          "Please return to the ParcelWalah app — it will confirm your Aadhaar automatically.",
          "#B45309"
        )
      );
    }

    // DigiLocker sent the authorization code here, because we asked it to.
    // The provider cannot exchange a code it has never seen, so forward it
    // before asking for the result — without this, every record stayed PENDING.
    const code = req.query.code || req.query.authCode || req.query.auth_code;
    if (code) {
      const rider = await riderService.getRiderById(riderId);
      const { submitDigilockerCode } = await import("../services/cgpeyService");
      await submitDigilockerCode({
        ...req.query,
        code: String(code),
        recordId: (rider as any)?.digilockerRequestId,
      });
    } else {
      console.warn(`[kyc] callback carried no authorization code — query=${JSON.stringify(req.query)}`);
    }

    const result = await riderService.reconcileDigilocker(riderId);

    if (result.verified) {
      return res.send(
        kycPage("Aadhaar Verified", "You may now return to the ParcelWalah app.", "#15803D")
      );
    }
    return res.send(
      kycPage(
        "Aadhaar Not Verified",
        `${result.reason || "The DigiLocker consent did not complete."} Please return to the app and try again.`,
        "#B91C1C"
      )
    );
  } catch (error) {
    next(error);
  }
};

/**
 * Lets the app ask for the real status when the rider comes back from the
 * browser, instead of assuming the flow worked.
 */
export const getDigilockerStatus = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await riderService.reconcileDigilocker(req.user!.uid);
    res.json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
};

export const saveFcmToken = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { fcmToken } = req.body;
    const { db } = await import("../config/firebase");
    const adminFb = await import("firebase-admin");

    // An explicit null/empty token means "this device is signing out". The token
    // used to be left on the profile forever, so a logged-out phone kept getting
    // job offers — push is addressed to the device, not the session.
    const clearing = fcmToken === null || fcmToken === "";
    if (!clearing && (!fcmToken || typeof fcmToken !== "string")) {
      throw createError("fcmToken is required", 400);
    }

    await db.collection("riders").doc(req.user!.uid).update({
      fcmToken: clearing ? adminFb.firestore.FieldValue.delete() : fcmToken,
      // Signing out also ends the shift: a rider who is not in the app cannot
      // take a job, and leaving them "online" skews dispatch and city metrics.
      ...(clearing ? { isOnline: false } : {}),
      updatedAt: adminFb.firestore.FieldValue.serverTimestamp(),
    });

    res.json({
      success: true,
      message: clearing ? "FCM token cleared" : "FCM token saved",
    });
  } catch (error) {
    next(error);
  }
};

export const uploadKycDocument = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { docType, imageBase64, mimeType } = req.body;
    if (!docType || !imageBase64) throw createError("docType and imageBase64 are required", 400);
    if (!["license", "rc", "aadhaar", "selfie"].includes(docType)) {
      throw createError("Invalid docType", 400);
    }
    const { uploadRiderDocument } = await import("../services/riderService");
    const url = await uploadRiderDocument(req.user!.uid, docType, imageBase64, mimeType || "image/jpeg");
    res.json({ success: true, data: { url }, message: "Document uploaded" });
  } catch (error) {
    next(error);
  }
};
