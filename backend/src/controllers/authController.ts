/**
 * Authentication Controller
 * Handles authentication endpoints
 */

import { Request, Response, NextFunction } from "express";
import { sendOTP, verifyOTP } from "../services/otpService";
import {
  generateAccessToken,
  generateRefreshToken,
  verifyRefreshToken,
} from "../services/tokenService";
import {
  createOrGetUser,
  updateRefreshToken,
  removeRefreshToken,
  getUserById,
  getUserByPhoneNumber,
} from "../services/userService";
import { selfRegisterRider } from "../services/riderService";
import { db } from "../config/firebase";
import * as admin from "firebase-admin";
import { createError } from "../utils/errorHandler";

/**
 * Send OTP to phone number
 * POST /auth/send-otp
 */
export const sendOtp = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const { phoneNumber, name } = req.body;

    // Validate phone number
    if (!phoneNumber || typeof phoneNumber !== "string") {
      throw createError("Phone number is required", 400);
    }

    // Validate phone number format (basic validation)
    const phoneRegex = /^\+?[1-9]\d{1,14}$/;
    if (!phoneRegex.test(phoneNumber)) {
      throw createError("Invalid phone number format", 400);
    }

    // Normalize phone number for demo user check
    const normalizePhone = (phone: string): string => {
      const digits = phone.replace(/\D/g, "");
      if (digits.startsWith("91") && digits.length === 12) {
        return `+91${digits.slice(2)}`;
      } else if (digits.length === 10) {
        return `+91${digits}`;
      }
      return phone.startsWith("+") ? phone : `+91${phone}`;
    };
    const normalizedPhone = normalizePhone(phoneNumber);

    // Check if user exists with this phone number (try normalized form too)
    let existingUser = await getUserByPhoneNumber(phoneNumber);
    if (!existingUser && normalizedPhone !== phoneNumber) {
      existingUser = await getUserByPhoneNumber(normalizedPhone);
    }
    
    // Check if this is a signup request (name is provided)
    const isSignupRequest = name && typeof name === "string" && name.trim().length > 0;
    
    // If user doesn't exist AND this is NOT a signup request (login attempt)
    // Don't send OTP, return requiresSignup flag to route to signup
    if (!existingUser && !isSignupRequest) {
      return res.status(200).json({
        success: true,
        data: {
          requiresSignup: true,
        },
        message: "Account not found. Please sign up to create an account.",
      });
    }

    // Send OTP for:
    // 1. Existing users (login)
    // 2. New users with name (signup)
    await sendOTP(phoneNumber);
    
    // Return success - OTP sent successfully
    res.status(200).json({
      success: true,
      data: {},
      message: "OTP sent successfully",
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Verify OTP and create/login user
 * POST /auth/verify-otp
 */
export const verifyOtp = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const { phoneNumber, otp, name } = req.body;

    // Validate inputs
    if (!phoneNumber || typeof phoneNumber !== "string") {
      throw createError("Phone number is required", 400);
    }

    // Normalize phone number for demo user check
    const normalizePhone = (phone: string): string => {
      const digits = phone.replace(/\D/g, "");
      if (digits.startsWith("91") && digits.length === 12) {
        return `+91${digits.slice(2)}`;
      } else if (digits.length === 10) {
        return `+91${digits}`;
      }
      return phone.startsWith("+") ? phone : `+91${phone}`;
    };
    const normalizedPhone = normalizePhone(phoneNumber);

    // Validate OTP format (6 digits for all users)
    if (!otp || typeof otp !== "string") {
      throw createError("OTP is required", 400);
    }

    if (otp.length !== 6) {
      throw createError("Valid 6-digit OTP is required", 400);
    }

    // Verify OTP
    const isValid = verifyOTP(phoneNumber, otp);

    if (!isValid) {
      // Provide more helpful error message
      throw createError("Invalid or expired OTP. Please request a new OTP.", 401);
    }

    // Check if user exists (normalized phone used by seed)
    let existingUser = await getUserByPhoneNumber(phoneNumber);
    if (!existingUser && normalizedPhone !== phoneNumber) {
      existingUser = await getUserByPhoneNumber(normalizedPhone);
    }
    
    // If user doesn't exist and name is not provided, tell them to sign up
    if (!existingUser && (!name || typeof name !== "string" || name.trim().length === 0)) {
      return res.status(200).json({
        success: false,
        requiresSignup: true,
        requiresName: true,
        message: "User not found. Please sign up with your name to create an account.",
      });
    }

    // Create or get user (prefer seeded +91 format)
    const user = await createOrGetUser(
      existingUser?.phoneNumber || normalizedPhone,
      name?.trim()
    );

    // Generate tokens.
    //
    // Whether this account can use the rider API is a different question from
    // its primary role, and one account can answer yes to both: an admin who
    // also signed up to ride has role "admin" and a rider profile. Resolved
    // once here, carried in the token, and returned to the app below, so the
    // rider routes need no lookup per request.
    const { db: fdb } = await import("../config/firebase");
    const isRider = (await fdb.collection("riders").doc(user.id).get()).exists;

    const tokenPayload = {
      uid: user.id,
      phoneNumber: user.phoneNumber,
      role: user.role,
      isRider,
    };

    const accessToken = generateAccessToken(tokenPayload);
    const refreshToken = generateRefreshToken(tokenPayload);

    // Store refresh token in Firestore
    await updateRefreshToken(user.id, refreshToken);

    res.status(200).json({
      success: true,
      data: {
        user: {
          id: user.id,
          phoneNumber: user.phoneNumber,
          name: user.name,
          role: user.role,
          isRider,
          createdAt: user.createdAt,
          updatedAt: user.updatedAt,
        },
        accessToken,
        refreshToken,
      },
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Refresh access token
 * POST /auth/refresh
 */
export const refresh = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const { refreshToken } = req.body;

    if (!refreshToken || typeof refreshToken !== "string") {
      throw createError("Refresh token is required", 400);
    }

    // Verify refresh token
    const payload = verifyRefreshToken(refreshToken);

    // Get user from Firestore to verify refresh token matches
    const user = await getUserById(payload.uid);

    if (!user) {
      throw createError("User not found", 404);
    }

    // Verify stored refresh token matches
    if (user.refreshToken !== refreshToken) {
      throw createError("Invalid refresh token", 401);
    }

    // Generate new access token
    // Resolved once here so the rider routes need no lookup per request. An
    // account can be both an admin and a rider; the role says which it mainly
    // is, this says whether the rider API applies.
    const { db: fdb } = await import("../config/firebase");
    const isRider = (await fdb.collection("riders").doc(user.id).get()).exists;

    const tokenPayload = {
      uid: user.id,
      phoneNumber: user.phoneNumber,
      role: user.role,
      isRider,
    };

    const accessToken = generateAccessToken(tokenPayload);

    res.status(200).json({
      success: true,
      data: {
        accessToken,
      },
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Logout - invalidate refresh token
 * POST /auth/logout
 */
export const logout = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const { refreshToken } = req.body;

    if (!refreshToken || typeof refreshToken !== "string") {
      throw createError("Refresh token is required", 400);
    }

    // Verify refresh token to get user ID
    const payload = verifyRefreshToken(refreshToken);

    // Remove refresh token from Firestore
    await removeRefreshToken(payload.uid);

    res.status(200).json({
      success: true,
      message: "Logged out successfully",
    });
  } catch (error: any) {
    // Even if token is invalid/expired, consider it logged out
    if (error.statusCode === 401) {
      return res.status(200).json({
        success: true,
        message: "Logged out successfully",
      });
    }
    next(error);
  }
};

const normalizePhone = (phone: string): string => {
  const digits = phone.replace(/\D/g, "");
  if (digits.startsWith("91") && digits.length === 12) return `+91${digits.slice(2)}`;
  if (digits.length === 10) return `+91${digits}`;
  return phone.startsWith("+") ? phone : `+91${phone}`;
};

/**
 * Send OTP for rider login — only succeeds if the phone has a rider account
 * POST /auth/rider/login/send-otp
 */
export const riderLoginSendOtp = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { phoneNumber } = req.body;
    if (!phoneNumber || typeof phoneNumber !== "string") {
      throw createError("Phone number is required", 400);
    }
    const normalized = normalizePhone(phoneNumber);
    const phoneRegex = /^\+91[6-9]\d{9}$/;
    if (!phoneRegex.test(normalized)) {
      throw createError("Enter a valid 10-digit Indian mobile number", 400);
    }

    const existing = await getUserByPhoneNumber(normalized);
    // A rider profile is what makes someone a rider here, not the primary role
    // on the user record — see the note in verifyOtp.
    const hasRiderProfile = existing
      ? (await db.collection("riders").doc(existing.id).get()).exists
      : false;

    if (!existing || (existing.role !== "rider" && !hasRiderProfile)) {
      return res.status(200).json({
        success: true,
        data: { requiresRegistration: true },
        message: "No rider account found for this number.",
      });
    }

    await sendOTP(normalized);
    res.status(200).json({ success: true, data: {}, message: "OTP sent successfully" });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Send OTP for rider self-registration
 * POST /auth/rider/send-otp
 */
export const riderSendOtp = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { phoneNumber } = req.body;
    if (!phoneNumber || typeof phoneNumber !== "string") {
      throw createError("Phone number is required", 400);
    }
    const normalized = normalizePhone(phoneNumber);
    const phoneRegex = /^\+91[6-9]\d{9}$/;
    if (!phoneRegex.test(normalized)) {
      throw createError("Enter a valid 10-digit Indian mobile number", 400);
    }

    const existing = await getUserByPhoneNumber(normalized);
    if (existing?.role === "rider") {
      // Check if this is a partial self-registration (never submitted KYC)
      const riderDoc = await db.collection("riders").doc(existing.id).get();
      const isSelfPending = riderDoc.exists &&
        riderDoc.data()?.selfRegistered === true &&
        riderDoc.data()?.kycStatus === "pending";

      if (isSelfPending) {
        // Let them login to continue their incomplete registration
        throw createError(
          "You have an incomplete registration. Please use the Login screen to continue where you left off.",
          400
        );
      }
      throw createError("This number is already registered as a rider. Please login.", 400);
    }

    await sendOTP(normalized);
    res.status(200).json({ success: true, message: "OTP sent successfully" });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Verify OTP and create rider account (self-registration)
 * POST /auth/rider/register
 */
export const riderRegister = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { phoneNumber, otp, name } = req.body;

    if (!phoneNumber || typeof phoneNumber !== "string") throw createError("Phone number is required", 400);
    if (!otp || typeof otp !== "string" || otp.length !== 6) throw createError("Valid 6-digit OTP is required", 400);
    if (!name || typeof name !== "string" || !name.trim()) throw createError("Full name is required", 400);

    const normalized = normalizePhone(phoneNumber);

    const isValid = verifyOTP(normalized, otp);
    if (!isValid) throw createError("Invalid or expired OTP. Please request a new OTP.", 401);

    const existing = await getUserByPhoneNumber(normalized);
    if (existing?.role === "rider") {
      throw createError("Already registered as a rider. Please login.", 400);
    }

    // Create/update user with role "rider"
    const user = await createOrGetUser(normalized, name.trim());
    await db.collection("users").doc(user.id).update({
      role: "rider",
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    // Create pending rider document
    await selfRegisterRider(user.id, name.trim(), normalized);

    const tokenPayload = { uid: user.id, phoneNumber: normalized, role: "rider" as const };
    const accessToken = generateAccessToken(tokenPayload);
    const refreshToken = generateRefreshToken(tokenPayload);
    await updateRefreshToken(user.id, refreshToken);

    res.status(200).json({
      success: true,
      data: {
        user: { id: user.id, phoneNumber: normalized, name: name.trim(), role: "rider" },
        accessToken,
        refreshToken,
      },
    });
  } catch (error: any) {
    next(error);
  }
};
