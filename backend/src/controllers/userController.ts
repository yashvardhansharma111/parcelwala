/**
 * User Controller
 * Handles user profile and admin dashboard endpoints
 */

import { Request, Response, NextFunction } from "express";
import { getUserById, updateUserProfile } from "../services/userService";
import { saveFCMToken } from "../services/notificationService";
import { createError } from "../utils/errorHandler";

/**
 * Get user profile
 * GET /user/profile
 */
export const getProfile = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    if (!req.user) {
      throw createError("User not authenticated", 401);
    }

    const user = await getUserById(req.user.uid);

    if (!user) {
      throw createError("User not found", 404);
    }

    // Remove sensitive data
    const { refreshToken, ...userData } = user;

    // Carried alongside the role so the rider app can tell, on every launch,
    // whether this account has a rider profile. Without it the app re-checks
    // the role, finds "admin" on an account that is also a rider, and signs
    // them out again the moment they get in.
    const { db } = await import("../config/firebase");
    const isRider = (await db.collection("riders").doc(user.id).get()).exists;

    res.status(200).json({
      success: true,
      data: {
        user: { ...userData, isRider },
      },
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Update user profile
 * PUT /user/profile
 */
export const updateProfile = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    if (!req.user) {
      throw createError("User not authenticated", 401);
    }

    const { name } = req.body;

    if (name !== undefined && (typeof name !== "string" || name.trim().length === 0)) {
      throw createError("Name must be a non-empty string", 400);
    }

    const updatedUser = await updateUserProfile(req.user.uid, { name });

    // Remove sensitive data
    const { refreshToken, ...userData } = updatedUser;

    res.status(200).json({
      success: true,
      data: {
        user: userData,
      },
      message: "Profile updated successfully",
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Save OneSignal Player ID for push notifications
 * POST /user/onesignal-player-id
 */
export const saveOneSignalPlayerIdEndpoint = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    if (!req.user) {
      throw createError("User not authenticated", 401);
    }

    const { playerId } = req.body;

    if (!playerId || typeof playerId !== "string") {
      throw createError("Player ID is required", 400);
    }

    await saveFCMToken(req.user.uid, playerId);

    res.status(200).json({
      success: true,
      message: "OneSignal Player ID saved successfully",
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * @deprecated Use saveOneSignalPlayerIdEndpoint instead
 * Save FCM Token for push notifications
 * POST /user/fcm-token
 */
export const saveFCMTokenEndpoint = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    if (!req.user) {
      throw createError("User not authenticated", 401);
    }

    const { token } = req.body;

    if (!token || typeof token !== "string") {
      throw createError("FCM Token is required", 400);
    }

    await saveFCMToken(req.user.uid, token);

    res.status(200).json({
      success: true,
      message: "FCM Token saved successfully",
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Get admin dashboard data
 * GET /admin/dashboard
 */
export const getAdminDashboard = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    if (!req.user) {
      throw createError("User not authenticated", 401);
    }

    // This is a placeholder - implement actual dashboard logic
    // You can add booking statistics, revenue, etc.

    res.status(200).json({
      success: true,
      data: {
        message: "Admin dashboard data",
        user: {
          id: req.user.uid,
          phoneNumber: req.user.phoneNumber,
          role: req.user.role,
        },
        // Add more dashboard data here
      },
    });
  } catch (error: any) {
    next(error);
  }
};

