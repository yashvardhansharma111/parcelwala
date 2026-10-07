/**
 * Authentication Routes
 * /auth endpoints
 */

import { Router } from "express";
import * as authController from "../controllers/authController";

const router = Router();

// Send OTP
router.post("/send-otp", authController.sendOtp);

// Verify OTP
router.post("/verify-otp", authController.verifyOtp);

// Refresh token
router.post("/refresh", authController.refresh);

// Logout
router.post("/logout", authController.logout);

// Rider login (only for existing rider accounts)
router.post("/rider/login/send-otp", authController.riderLoginSendOtp);

// Rider self-registration
router.post("/rider/send-otp", authController.riderSendOtp);
router.post("/rider/register", authController.riderRegister);

export default router;

