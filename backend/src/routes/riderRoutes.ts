/**
 * Rider Routes
 */

import { Router } from "express";
import * as riderController from "../controllers/riderController";
import { authenticate } from "../middleware/authMiddleware";
import { requireRider } from "../middleware/roleMiddleware";

const router = Router();
router.use(authenticate);
// Authorised by having a rider profile rather than by the primary role
// string, so an admin who also rides is not locked out of their own profile.
router.use(requireRider);

router.get("/me", riderController.getMyProfile);
router.patch("/me/fcm-token", riderController.saveFcmToken);
router.patch("/me/online", riderController.setOnline);
router.patch("/me/location", riderController.updateLocation);
router.post("/me/kyc", riderController.submitKyc);
router.patch("/me/kyc/documents", riderController.updateKycDocuments);
router.patch("/me/bank", riderController.updateBankDetails);
router.post("/me/kyc/upload", riderController.uploadKycDocument);
router.post("/me/kyc/verify-pan", riderController.verifyPan);
router.post("/me/kyc/verify-dl", riderController.verifyDl);
router.post("/me/kyc/initiate-digilocker", riderController.initiateDigilocker);
// Asks the provider for the real outcome — the browser redirect is not reliable.
router.get("/me/kyc/digilocker-status", riderController.getDigilockerStatus);

router.get("/jobs/open", riderController.getOpenJobs);
router.get("/jobs/mine", riderController.getMyJobs);
router.get("/jobs/:id", riderController.getJobById);
router.post("/jobs/:id/accept", riderController.acceptJob);
router.post("/jobs/:id/decline", riderController.declineJob);
router.patch("/jobs/:id/status", riderController.updateJobStatus);
router.post("/jobs/:id/trip", riderController.advanceTrip);
router.patch("/jobs/:id/pod", riderController.updateJobPod);
router.patch("/jobs/:id/cod", riderController.markCodCollected);
router.post("/jobs/:id/cannot-deliver", riderController.markDeliveryFailed);
router.post("/jobs/:id/mark-returned", riderController.markReturned);
router.post("/jobs/:id/resend-drop-otp", riderController.resendDropOtp);
router.post("/jobs/:id/cancel", riderController.cancelJob);
router.post("/jobs/:id/feedback", riderController.submitJobFeedback);

router.get("/earnings", riderController.getEarnings);
router.get("/wallet", riderController.getWallet);
router.post("/wallet/withdraw", riderController.requestWithdrawal);
router.get("/wallet/transactions", riderController.getTransactions);
router.get("/rate-card", riderController.getRiderRateCard);

export default router;
