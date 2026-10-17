/**
 * City Controller
 * Handles city and city route management (Admin only)
 */

import { Request, Response, NextFunction } from "express";
import * as cityService from "../services/cityService";
import { createError } from "../utils/errorHandler";

/**
 * Create a new city (Admin only)
 * POST /admin/cities
 */
export const createCity = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { name, state } = req.body;

    if (!name || typeof name !== "string" || name.trim().length === 0) {
      throw createError("City name is required", 400);
    }

    const city = await cityService.createCity({ name, state });

    res.status(201).json({
      success: true,
      data: { city },
      message: "City created successfully",
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Get all cities
 * GET /admin/cities
 */
export const getAllCities = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const cities = await cityService.getAllCities();

    res.json({
      success: true,
      data: { cities },
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Update city (Admin only)
 * PUT /admin/cities/:id
 */
export const updateCity = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { id } = req.params;
    const updates = req.body;

    const city = await cityService.updateCity(id, updates);

    res.json({
      success: true,
      data: { city },
      message: "City updated successfully",
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Delete city (Admin only)
 * DELETE /admin/cities/:id
 */
export const deleteCity = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { id } = req.params;
    await cityService.deleteCity(id);

    res.json({
      success: true,
      message: "City deleted successfully",
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Create or update city route pricing (Admin only)
 * POST /admin/cities/routes
 */
/**
 * Launch-playbook fields for one city: stage, targets, pricing preset,
 * checklist. Kept separate from createCity/updateCity so the simple
 * name/state/isActive path stays unchanged.
 */
export const updateCityPlaybook = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { id } = req.params;
    const {
      stage,
      launchDate,
      targetRiders,
      targetOrdersPerDay,
      baseFare,
      perKmRate,
      minFare,
      baseKmIncluded,
      waitingPerMin,
      handlingFee,
      intercityDocFare,
      intercityUpto3Fare,
      intercityAbove3Fare,
      intercityGstPct,
      riderBasePerOrder,
      riderTier1UptoKm,
      riderTier1PerKm,
      riderTier2UptoKm,
      riderTier2PerKm,
      riderTier3PerKm,
      riderPerMinute,
      checklist,
      notes,
    } = req.body;

    const { db } = await import("../config/firebase");
    const adminFb = await import("firebase-admin");
    const admin0 = adminFb;

    const update: Record<string, any> = {
      updatedAt: adminFb.firestore.FieldValue.serverTimestamp(),
    };

    if (stage !== undefined) {
      if (!["planned", "launching", "live", "paused"].includes(stage)) {
        throw createError("Invalid stage", 400);
      }
      update.stage = stage;
      // A city that is not live must not take orders, so the two stay in step
      // rather than relying on an admin to remember to flip both.
      update.isActive = stage === "live";
    }
    if (launchDate !== undefined) {
      update.launchDate = launchDate ? new Date(launchDate) : null;
    }
    // null clears an override so the city falls back to global pricing for that
    // field; undefined leaves it untouched. The two must stay distinguishable.
    for (const [key, val] of Object.entries({
      targetRiders,
      targetOrdersPerDay,
      baseFare,
      perKmRate,
      minFare,
      baseKmIncluded,
      waitingPerMin,
      handlingFee,
      intercityDocFare,
      intercityUpto3Fare,
      intercityAbove3Fare,
      intercityGstPct,
      riderBasePerOrder,
      riderTier1UptoKm,
      riderTier1PerKm,
      riderTier2UptoKm,
      riderTier2PerKm,
      riderTier3PerKm,
      riderPerMinute,
    })) {
      if (val !== undefined) {
        update[key] =
          val === null || val === "" ? admin0.firestore.FieldValue.delete() : Number(val);
      }
    }
    if (notes !== undefined) update.notes = String(notes);
    if (Array.isArray(checklist)) {
      update.checklist = checklist.map((c: any) => ({
        key: String(c.key),
        label: String(c.label),
        done: !!c.done,
        doneAt: c.done ? c.doneAt ?? new Date() : null,
      }));
    }

    await db.collection("cities").doc(id).update(update);
    res.json({ success: true, message: "City playbook updated" });
  } catch (error) {
    next(error);
  }
};

/**
 * Targets vs actuals, per city, on one payload.
 *
 * Counts are derived from bookings and riders rather than stored, so they can
 * never drift out of step with reality the way a cached counter would.
 */
export const getCityMetrics = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { db } = await import("../config/firebase");
    const { DEFAULT_CHECKLIST } = await import("../services/cityService");

    const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 90);
    const since = new Date(Date.now() - days * 86400000);

    const [citySnap, riderSnap, bookingSnap] = await Promise.all([
      db.collection("cities").get(),
      db.collection("riders").get(),
      db.collection("bookings").where("createdAt", ">=", since).get(),
    ]);

    const norm = (v: any) => String(v || "").trim().toLowerCase();

    const cities = citySnap.docs.map((d) => {
      const c = d.data();
      const key = norm(c.name);

      const riders = riderSnap.docs
        .map((r) => r.data())
        .filter((r) => norm(r.city) === key);

      const bookings = bookingSnap.docs
        .map((b) => b.data())
        .filter((b) => norm(b.pickup?.city) === key || norm(b.drop?.city) === key);

      const delivered = bookings.filter((b) => b.status === "Delivered");
      const cancelled = bookings.filter((b) => b.status === "Cancelled");
      const revenue = delivered.reduce((n, b) => n + (Number(b.fare) || 0), 0);

      const checklist = Array.isArray(c.checklist) && c.checklist.length
        ? c.checklist
        : DEFAULT_CHECKLIST;

      return {
        id: d.id,
        name: c.name,
        state: c.state || "",
        stage: c.stage || (c.isActive ? "live" : "planned"),
        isActive: c.isActive ?? true,
        launchDate: c.launchDate?.toDate?.() || null,
        notes: c.notes || "",

        targetRiders: c.targetRiders ?? null,
        targetOrdersPerDay: c.targetOrdersPerDay ?? null,
        baseFare: c.baseFare ?? null,
        perKmRate: c.perKmRate ?? null,
        minFare: c.minFare ?? null,
        baseKmIncluded: c.baseKmIncluded ?? null,
        waitingPerMin: c.waitingPerMin ?? null,
        handlingFee: c.handlingFee ?? null,
        intercityDocFare: c.intercityDocFare ?? null,
        intercityUpto3Fare: c.intercityUpto3Fare ?? null,
        intercityAbove3Fare: c.intercityAbove3Fare ?? null,
        intercityGstPct: c.intercityGstPct ?? null,
        riderBasePerOrder: c.riderBasePerOrder ?? null,
        riderTier1UptoKm: c.riderTier1UptoKm ?? null,
        riderTier1PerKm: c.riderTier1PerKm ?? null,
        riderTier2UptoKm: c.riderTier2UptoKm ?? null,
        riderTier2PerKm: c.riderTier2PerKm ?? null,
        riderTier3PerKm: c.riderTier3PerKm ?? null,
        riderPerMinute: c.riderPerMinute ?? null,
        checklist,

        actual: {
          riders: riders.length,
          ridersApproved: riders.filter((r) => r.kycStatus === "approved").length,
          ridersOnline: riders.filter((r) => r.isOnline).length,
          orders: bookings.length,
          ordersPerDay: Number((bookings.length / days).toFixed(1)),
          delivered: delivered.length,
          cancelled: cancelled.length,
          revenue,
        },
      };
    });

    cities.sort((a, b) => a.name.localeCompare(b.name));

    // Cities that riders and bookings already reference but which have no city
    // record yet. Without this the screen opens empty on a live operation —
    // `city` is free text on riders and addresses, so places get used long
    // before anyone formally adds them here.
    const known = new Set(cities.map((c) => norm(c.name)));
    const discovered = new Map<string, { name: string; riders: number; orders: number }>();

    const note = (raw: any, kind: "riders" | "orders") => {
      const name = String(raw || "").trim();
      if (!name || known.has(norm(name))) return;
      const entry = discovered.get(norm(name)) || { name, riders: 0, orders: 0 };
      entry[kind]++;
      discovered.set(norm(name), entry);
    };

    riderSnap.docs.forEach((d) => note(d.data().city, "riders"));
    bookingSnap.docs.forEach((d) => note(d.data().pickup?.city, "orders"));

    res.json({
      success: true,
      data: {
        cities,
        unmanaged: Array.from(discovered.values()).sort((a, b) => b.riders - a.riders),
        windowDays: days,
      },
    });
  } catch (error) {
    next(error);
  }
};

export const upsertCityRoute = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { fromCity, toCity, baseFare, heavyFare, gstPercent } = req.body;

    if (!fromCity || !toCity) {
      throw createError("From city and to city are required", 400);
    }

    if (!baseFare || typeof baseFare !== "number" || baseFare <= 0) {
      throw createError("Base fare must be a positive number", 400);
    }

    if (!heavyFare || typeof heavyFare !== "number" || heavyFare <= 0) {
      throw createError("Heavy fare must be a positive number", 400);
    }

    const route = await cityService.upsertCityRoute({
      fromCity,
      toCity,
      baseFare,
      heavyFare,
      gstPercent,
    });

    res.json({
      success: true,
      data: { route },
      message: "City route pricing updated successfully",
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Get all city routes (Admin only)
 * GET /admin/cities/routes
 */
export const getAllCityRoutes = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    // The admin panel asks for everything so a closed route can be reopened;
    // the apps ask for the open ones.
    const routes = await cityService.getAllCityRoutes(
      String(req.query.includeInactive) === "true"
    );

    res.json({
      success: true,
      data: { routes },
    });
  } catch (error: any) {
    next(error);
  }
};

/**
 * Delete city route (Admin only)
 * DELETE /admin/cities/routes/:id
 */
export const deleteCityRoute = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const { id } = req.params;
    await cityService.deleteCityRoute(id);

    res.json({
      success: true,
      message: "City route deleted successfully",
    });
  } catch (error: any) {
    next(error);
  }
};

