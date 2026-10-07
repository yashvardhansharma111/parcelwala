/**
 * Admin Controller
 * Handles admin management operations
 */

import { Request, Response, NextFunction } from "express";
import * as adminService from "../services/adminService";
import * as riderService from "../services/riderService";
import * as dispatchService from "../services/dispatchService";
import { createError } from "../utils/errorHandler";

/**
 * Appoint a co-admin (Super admin only)
 * POST /admin/co-admins
 */
export const appointCoAdmin = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const superAdminId = req.user!.uid;
    const { phoneNumber, name } = req.body;

    if (!phoneNumber || typeof phoneNumber !== "string") {
      throw createError("Phone number is required", 400);
    }

    if (!name || typeof name !== "string" || name.trim().length === 0) {
      throw createError("Name is required", 400);
    }

    const coAdmin = await adminService.appointCoAdmin(superAdminId, phoneNumber, name);

    res.status(201).json({
      success: true,
      data: { coAdmin },
      message: "Co-admin appointed successfully",
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Remove a co-admin (Super admin only)
 * DELETE /admin/co-admins/:id
 */
export const removeCoAdmin = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const superAdminId = req.user!.uid;
    const { id } = req.params;

    if (!id) {
      throw createError("Co-admin ID is required", 400);
    }

    await adminService.removeCoAdmin(superAdminId, id);

    res.json({
      success: true,
      message: "Co-admin removed successfully",
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Get all co-admins (Super admin only)
 * GET /admin/co-admins
 */
export const getAllCoAdmins = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const superAdminId = req.user!.uid;

    const coAdmins = await adminService.getAllCoAdmins(superAdminId);

    res.json({
      success: true,
      data: { coAdmins },
    });
  } catch (error: any) {
    next(error);
  }
};

export const createRider = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { phoneNumber, name, city, vehicleInfo } = req.body;
    if (!phoneNumber || !name) {
      throw createError("phoneNumber and name are required", 400);
    }
    const rider = await riderService.createRider(
      req.user!.uid,
      phoneNumber,
      name,
      city,
      vehicleInfo
    );
    res.status(201).json({
      success: true,
      data: { rider },
      message: "Rider created successfully",
    });
  } catch (error) {
    next(error);
  }
};

export const listRiders = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const riders = await riderService.getAllRiders();
    res.json({ success: true, data: { riders } });
  } catch (error) {
    next(error);
  }
};

export const updateRider = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const { isActive, name, city, vehicleInfo } = req.body;
    const rider = await riderService.updateRider(id, { isActive, name, city, vehicleInfo });
    res.json({ success: true, data: { rider } });
  } catch (error) {
    next(error);
  }
};

export const assignRiderToBooking = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const { id } = req.params;
    const { riderId } = req.body;
    if (!riderId) throw createError("riderId is required", 400);
    const booking = await dispatchService.adminAssignRider(id, riderId);
    res.json({ success: true, data: { booking }, message: "Rider assigned" });
  } catch (error) {
    next(error);
  }
};

export const unassignRiderFromBooking = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const { id } = req.params;
    const reoffer = req.body?.reoffer !== false;
    const booking = await dispatchService.adminUnassignRider(id, reoffer);
    res.json({ success: true, data: { booking }, message: "Rider unassigned" });
  } catch (error) {
    next(error);
  }
};

export const getAllRiders = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const riders = await riderService.getAllRiders();
    res.json({ success: true, data: { riders } });
  } catch (error) {
    next(error);
  }
};

export const reviewKyc = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { riderId } = req.params;
    const { action, rejectionReason } = req.body;
    if (!["approved", "rejected"].includes(action)) throw createError("action must be approved or rejected", 400);
    if (action === "rejected" && !rejectionReason) throw createError("rejectionReason is required when rejecting", 400);
    await riderService.reviewRiderKyc(riderId, action, rejectionReason, req.user!.uid);
    res.json({ success: true, message: `KYC ${action}` });
  } catch (error) {
    next(error);
  }
};

export const suspendRider = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { riderId } = req.params;
    const { suspended, reason } = req.body;
    if (typeof suspended !== "boolean") throw createError("suspended (boolean) is required", 400);
    if (suspended && !reason) throw createError("reason is required when suspending", 400);
    await riderService.setRiderSuspension(riderId, suspended, reason || "", req.user!.uid);
    res.json({ success: true, message: suspended ? "Rider suspended" : "Rider reactivated" });
  } catch (error) {
    next(error);
  }
};

export const getPricingSettings = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { db } = await import("../config/firebase");
    const doc = await db.collection("settings").doc("pricing").get();
    const { AppCreds } = await import("../config/creds");
    const defaults = AppCreds.pricing;
    const data = doc.exists ? doc.data() : {};
    res.json({ success: true, data: { pricing: { ...defaults, ...data } } });
  } catch (error) {
    next(error);
  }
};

export const updatePricingSettings = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { db } = await import("../config/firebase");
    const adminFb = await import("firebase-admin");
    const {
      baseFare, perKmRate, waitingRatePerMin, waitingFreeMinutes,
      platformCommissionPct, cancellationFeeAfterAssign,
      // pricingService fields
      baseKmIncluded, waitingPerMin, handlingFee, applyHandlingFeeByDefault,
      minWithdrawalAmount, returnTripRiderPct,
    } = req.body;
    await db.collection("settings").doc("pricing").set({
      ...(baseFare != null && { baseFare: Number(baseFare) }),
      ...(baseKmIncluded != null && { baseKmIncluded: Number(baseKmIncluded) }),
      ...(perKmRate != null && { perKmRate: Number(perKmRate) }),
      ...(waitingRatePerMin != null && { waitingPerMin: Number(waitingRatePerMin) }),
      ...(waitingPerMin != null && { waitingPerMin: Number(waitingPerMin) }),
      ...(waitingFreeMinutes != null && { waitingFreeMinutes: Number(waitingFreeMinutes) }),
      ...(handlingFee != null && { handlingFee: Number(handlingFee) }),
      ...(applyHandlingFeeByDefault != null && { applyHandlingFeeByDefault: Boolean(applyHandlingFeeByDefault) }),
      ...(platformCommissionPct != null && { platformCommissionPct: Number(platformCommissionPct) }),
      ...(cancellationFeeAfterAssign != null && { cancellationFeeAfterAssign: Number(cancellationFeeAfterAssign) }),
      ...(minWithdrawalAmount != null && { minWithdrawalAmount: Number(minWithdrawalAmount) }),
      ...(returnTripRiderPct != null && { returnTripRiderPct: Number(returnTripRiderPct) }),
      updatedAt: adminFb.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });
    res.json({ success: true, message: "Pricing updated" });
  } catch (error) {
    next(error);
  }
};

export const creditRiderBonus = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { riderId } = req.params;
    const { amount, note } = req.body;
    if (!riderId) throw new Error("riderId is required");
    if (!amount || Number(amount) <= 0) throw new Error("amount must be a positive number");
    if (!note?.trim()) throw new Error("note is required");
    const { creditBonus } = await import("../services/earningsService");
    await creditBonus(riderId, Number(amount), String(note).trim());
    res.json({ success: true, message: `₹${amount} bonus credited to rider ${riderId}` });
  } catch (error) {
    next(error);
  }
};

export const getRestrictedAreas = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { getAllRestrictedAreas } = await import("../services/restrictedAreaService");
    const areas = await getAllRestrictedAreas();
    res.json({ success: true, areas });
  } catch (error) {
    next(error);
  }
};

export const createRestrictedArea = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { name, lat, lon, radiusKm, isActive } = req.body;
    if (!name?.trim()) throw createError("name is required", 400);
    if (lat == null || lon == null) throw createError("lat and lon are required", 400);
    if (!radiusKm || Number(radiusKm) <= 0) throw createError("radiusKm must be a positive number", 400);
    const { createRestrictedArea: createArea } = await import("../services/restrictedAreaService");
    const area = await createArea(
      String(name).trim(),
      Number(lat),
      Number(lon),
      Number(radiusKm),
      isActive !== false
    );
    res.json({ success: true, area });
  } catch (error) {
    next(error);
  }
};

export const updateRestrictedArea = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const { name, lat, lon, radiusKm, isActive } = req.body;
    const updates: any = {};
    if (name != null) updates.name = String(name).trim();
    if (lat != null) updates.lat = Number(lat);
    if (lon != null) updates.lon = Number(lon);
    if (radiusKm != null) updates.radiusKm = Number(radiusKm);
    if (isActive != null) updates.isActive = Boolean(isActive);
    const { updateRestrictedArea: updateArea } = await import("../services/restrictedAreaService");
    await updateArea(id, updates);
    res.json({ success: true, message: "Restricted area updated" });
  } catch (error) {
    next(error);
  }
};

export const deleteRestrictedArea = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const { deleteRestrictedArea: deleteArea } = await import("../services/restrictedAreaService");
    await deleteArea(id);
    res.json({ success: true, message: "Restricted area deleted" });
  } catch (error) {
    next(error);
  }
};

export const getServiceAreas = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { getAllServiceAreas } = await import("../services/serviceAreaService");
    const areas = await getAllServiceAreas();
    res.json({ success: true, areas });
  } catch (error) {
    next(error);
  }
};

export const createServiceArea = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { name, city, lat, lon, radiusKm, isActive } = req.body;
    if (!name?.trim()) throw createError("name is required", 400);
    if (lat == null || lon == null) throw createError("lat and lon are required", 400);
    if (!radiusKm || Number(radiusKm) <= 0) throw createError("radiusKm must be a positive number", 400);
    const { createServiceArea: createArea } = await import("../services/serviceAreaService");
    const area = await createArea(
      String(name).trim(),
      Number(lat),
      Number(lon),
      Number(radiusKm),
      city ? String(city).trim() : undefined,
      isActive !== false
    );
    res.json({ success: true, area });
  } catch (error) {
    next(error);
  }
};

export const updateServiceArea = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const { name, city, lat, lon, radiusKm, isActive } = req.body;
    const updates: any = {};
    if (name != null) updates.name = String(name).trim();
    if (city != null) updates.city = String(city).trim();
    if (lat != null) updates.lat = Number(lat);
    if (lon != null) updates.lon = Number(lon);
    if (radiusKm != null) updates.radiusKm = Number(radiusKm);
    if (isActive != null) updates.isActive = Boolean(isActive);
    const { updateServiceArea: updateArea } = await import("../services/serviceAreaService");
    await updateArea(id, updates);
    res.json({ success: true, message: "Service area updated" });
  } catch (error) {
    next(error);
  }
};

export const deleteServiceArea = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const { deleteServiceArea: deleteArea } = await import("../services/serviceAreaService");
    await deleteArea(id);
    res.json({ success: true, message: "Service area deleted" });
  } catch (error) {
    next(error);
  }
};

export const getDispatchSettings = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { getDispatchSettings: fetchSettings } = await import("../services/riderService");
    const settings = await fetchSettings();
    res.json({ success: true, data: settings });
  } catch (error) {
    next(error);
  }
};

export const updateDispatchSettings = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { db } = await import("../config/firebase");
    const adminFb = await import("firebase-admin");
    const { radiusKm, offerTimeoutMinutes, locationStaleSeconds } = req.body;
    await db.collection("settings").doc("dispatch").set({
      ...(radiusKm != null && { radiusKm: Number(radiusKm) }),
      ...(offerTimeoutMinutes != null && { offerTimeoutMinutes: Number(offerTimeoutMinutes) }),
      ...(locationStaleSeconds != null && { locationStaleSeconds: Number(locationStaleSeconds) }),
      updatedAt: adminFb.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });
    res.json({ success: true, message: "Dispatch settings updated" });
  } catch (error) {
    next(error);
  }
};
