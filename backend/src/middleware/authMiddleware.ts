/**
 * Authentication Middleware
 * Verifies access token and attaches user to request
 */

import { Request, Response, NextFunction } from "express";
import { verifyAccessToken } from "../services/tokenService";
import { getUserById } from "../services/userService";
import { createError } from "../utils/errorHandler";

// Extend Express Request type to include user
declare global {
  namespace Express {
    interface Request {
      user?: {
        uid: string;
        phoneNumber: string;
        role: "admin" | "customer" | "rider" | "partner";
        /** Has a rider profile — see TokenPayload. */
        isRider?: boolean;
      };
    }
  }
}

/**
 * Populates req.user when a valid token is present, but never rejects.
 *
 * For endpoints that are public by design yet behave differently for a known
 * user — coupon validation needs the user id to apply first-order-only rules,
 * but must still work for a guest checking a code.
 */
export const optionalAuthenticate = async (
  req: Request,
  _res: Response,
  next: NextFunction
) => {
  try {
    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith("Bearer ")) {
      const payload = verifyAccessToken(authHeader.substring(7));
      req.user = {
        uid: payload.uid,
        phoneNumber: payload.phoneNumber,
        role: payload.role,
        isRider: payload.isRider,
      };
    }
  } catch {
    // Expired or malformed token — carry on as an anonymous request.
  }
  next();
};

export const authenticate = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    // Get token from Authorization header
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      throw createError("Authorization token missing", 401);
    }

    const token = authHeader.substring(7); // Remove "Bearer " prefix

    // Verify token
    const payload = verifyAccessToken(token);

    // Attach user to request
    req.user = {
      uid: payload.uid,
      phoneNumber: payload.phoneNumber,
      role: payload.role,
      isRider: payload.isRider,
    };

    next();
  } catch (error: any) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({
        success: false,
        error: { message: error.message },
      });
    }
    next(createError("Authentication failed", 401));
  }
};

