/**
 * Notification Controller
 * Handles push notification operations
 */

import { Request, Response, NextFunction } from "express";
import * as notificationService from "../services/notificationService";
import { createError } from "../utils/errorHandler";

/**
 * Send broadcast notification to all users (Super admin only)
 * POST /admin/notifications/broadcast
 */
export const broadcastNotification = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { title, body, data } = req.body;

    if (!title || typeof title !== "string" || title.trim().length === 0) {
      throw createError("Title is required", 400);
    }

    if (!body || typeof body !== "string" || body.trim().length === 0) {
      throw createError("Body is required", 400);
    }

    const result = await notificationService.broadcastNotification({
      title: title.trim(),
      body: body.trim(),
      data: data || {},
    });

    res.json({
      success: true,
      data: {
        sent: result.sent,
        failed: result.failed,
        total: result.total,
      },
      message: `Notification sent to ${result.sent} users`,
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Send notification to specific user (Super admin only)
 * POST /admin/notifications/send
 */
export const sendNotificationToUser = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { userId, title, body, data } = req.body;

    if (!userId || typeof userId !== "string") {
      throw createError("User ID is required", 400);
    }

    if (!title || typeof title !== "string" || title.trim().length === 0) {
      throw createError("Title is required", 400);
    }

    if (!body || typeof body !== "string" || body.trim().length === 0) {
      throw createError("Body is required", 400);
    }

    await notificationService.sendNotificationToUser(userId, {
      title: title.trim(),
      body: body.trim(),
      data: data || {},
    });

    res.json({
      success: true,
      message: "Notification sent successfully",
    });
  } catch (error: any) {
    next(error);
  }
};


// ── captains ─────────────────────────────────────────────────────────────────

/**
 * Who an announcement could reach.
 *
 * Returns the captains with filters applied and says, per rider, whether we
 * actually hold a push token for them. The admin screen counts reachable
 * captains rather than total captains, because an audience figure that includes
 * people who cannot receive anything is a figure that lies.
 *
 * GET /admin/notifications/riders
 */
export const listRiderAudience = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { db } = await import("../config/firebase");
    const snap = await db.collection("riders").get();

    const city = req.query.city ? String(req.query.city).toLowerCase() : "";
    const status = req.query.status ? String(req.query.status) : "";

    const riders = snap.docs
      .map((d) => {
        const x = d.data();
        const isPlayerId =
          typeof x.oneSignalPlayerId === "string" &&
          x.oneSignalPlayerId.length === 36 &&
          x.oneSignalPlayerId.includes("-");
        return {
          id: d.id,
          name: x.name || "",
          phone: x.phone || "",
          city: x.city || "",
          isOnline: x.isOnline === true,
          isSuspended: x.isSuspended === true,
          kycStatus: x.kycStatus || "pending",
          // Either channel counts as reachable — FCM for current builds,
          // OneSignal for riders still on an older one.
          hasPushToken: Boolean(x.fcmToken) || isPlayerId,
        };
      })
      .filter((r) => {
        if (city && String(r.city).toLowerCase() !== city) return false;
        if (status === "online" && !r.isOnline) return false;
        if (status === "offline" && r.isOnline) return false;
        if (status === "suspended" && !r.isSuspended) return false;
        if (status === "active" && r.isSuspended) return false;
        return true;
      })
      .sort((a, b) => a.name.localeCompare(b.name));

    res.json({
      success: true,
      data: {
        riders,
        reachable: riders.filter((r) => r.hasPushToken).length,
        total: riders.length,
      },
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Send an announcement to captains.
 *
 * Takes explicit rider ids rather than a filter, so the operator sends to the
 * same list the screen counted and showed them — a filter re-evaluated on the
 * server could quietly include someone who came online in between.
 *
 * POST /admin/notifications/riders
 */
export const notifyRiders = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { title, body, data, riderIds } = req.body;

    if (!title || typeof title !== "string" || !title.trim()) {
      throw createError("Title is required", 400);
    }
    if (!body || typeof body !== "string" || !body.trim()) {
      throw createError("Message is required", 400);
    }
    if (!Array.isArray(riderIds) || riderIds.length === 0) {
      throw createError("Choose at least one captain to send to", 400);
    }

    const result = await notificationService.broadcastToRiders(
      riderIds.map(String),
      { title: title.trim(), body: body.trim(), data: data || {} }
    );

    res.json({
      success: true,
      data: result,
      message:
        result.failed === 0
          ? `Sent to ${result.sent} captain(s)`
          : `Sent to ${result.sent} of ${result.total} — ${result.failed} had no reachable device`,
    });
  } catch (error: any) {
    next(error);
  }
};
