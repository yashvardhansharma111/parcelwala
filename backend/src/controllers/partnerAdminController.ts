/**
 * Operator endpoints for managing partners.
 *
 * Mounted under /admin, so every handler here already sits behind authenticate
 * + requireRole("admin"). Each one that moves money records which admin did it,
 * taken from the token — never from the body, so the audit trail cannot be
 * written by the request it is meant to describe.
 */

import { Request, Response, NextFunction } from "express";
import { createError } from "../utils/errorHandler";
import * as partnerAdmin from "../services/partnerAdminService";
import * as orders from "../services/partnerOrderService";
import { createPartner } from "../services/partnerAuthService";

/** The admin performing the action, from the token. */
const actor = (req: Request): string => {
  const id = req.user?.uid;
  if (!id) throw createError("Authentication required", 401);
  return id;
};

// ── partners ─────────────────────────────────────────────────────────────────

export const list = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const [partners, summary] = await Promise.all([
      partnerAdmin.listPartners({
        search: req.query.search ? String(req.query.search) : undefined,
        city: req.query.city ? String(req.query.city) : undefined,
        status: req.query.status ? String(req.query.status) : undefined,
      }),
      partnerAdmin.partnersSummary(),
    ]);
    res.json({ success: true, data: { partners, summary } });
  } catch (e) {
    next(e);
  }
};

export const detail = async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json({
      success: true,
      data: await partnerAdmin.getPartnerDetail(String(req.params.merchantId)),
    });
  } catch (e) {
    next(e);
  }
};

export const create = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { name, email, password, ownerName, phone, city, businessType } = req.body;
    const created = await createPartner({
      name: String(name || ""),
      email: String(email || ""),
      password: String(password || ""),
      ownerName: ownerName ? String(ownerName) : undefined,
      phone: phone ? String(phone) : undefined,
      city: String(city || ""),
      businessType: businessType ? String(businessType) : undefined,
    });

    // Wallets start empty. An opening balance goes through the adjustment path
    // so it appears in the passbook like every other credit.
    const opening = Number(req.body.openingBalance) || 0;
    if (opening > 0) {
      await partnerAdmin.adjustWallet(
        created.id,
        opening,
        "Opening balance on account creation",
        actor(req)
      );
    }

    res.json({
      success: true,
      data: { partner: await partnerAdmin.getPartner(created.id) },
      message: `Partner created. Share the sign-in with ${created.email}.`,
    });
  } catch (e) {
    next(e);
  }
};

export const update = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const partner = await partnerAdmin.updatePartner(
      String(req.params.merchantId),
      req.body ?? {}
    );
    res.json({ success: true, data: { partner } });
  } catch (e) {
    next(e);
  }
};

export const resetPassword = async (req: Request, res: Response, next: NextFunction) => {
  try {
    await partnerAdmin.resetPartnerPassword(
      String(req.params.merchantId),
      String(req.body?.password || "")
    );
    res.json({
      success: true,
      message: "Password changed. Share it with the partner over a channel they trust.",
    });
  } catch (e) {
    next(e);
  }
};

export const partnerOrders = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const q = req.query;
    // Reuses the partner's own list function with their id, so an operator and a
    // partner looking at the same account see exactly the same orders.
    res.json({
      success: true,
      data: {
        orders: await orders.listOrders(String(req.params.merchantId), {
          status: q.status ? String(q.status) : undefined,
          codOnly: String(q.codOnly) === "true",
          from: q.from ? String(q.from) : undefined,
          to: q.to ? String(q.to) : undefined,
          search: q.search ? String(q.search) : undefined,
        }),
      },
    });
  } catch (e) {
    next(e);
  }
};

// ── wallet ───────────────────────────────────────────────────────────────────

export const adjustWallet = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await partnerAdmin.adjustWallet(
      String(req.params.merchantId),
      Number(req.body?.amount),
      String(req.body?.reason || ""),
      actor(req)
    );
    res.json({
      success: true,
      data: result,
      message: `Wallet ${result.amount > 0 ? "credited" : "debited"} — balance is now ₹${result.after}`,
    });
  } catch (e) {
    next(e);
  }
};

// ── top-up requests ──────────────────────────────────────────────────────────

export const listTopups = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const requests = await partnerAdmin.listAllTopups(
      req.query.status ? String(req.query.status) : undefined
    );
    res.json({ success: true, data: { requests } });
  } catch (e) {
    next(e);
  }
};

export const reviewTopup = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const action = String(req.body?.action || "");
    const result = await partnerAdmin.reviewTopup(
      String(req.params.requestId),
      action as "approve" | "reject",
      actor(req),
      req.body?.reason ? String(req.body.reason) : undefined
    );
    res.json({
      success: true,
      data: result,
      message:
        result.status === "approved"
          ? `₹${result.credited} credited to the partner's wallet`
          : "Request rejected",
    });
  } catch (e) {
    next(e);
  }
};

// ── rate cards ───────────────────────────────────────────────────────────────

export const listRateCards = async (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.json({ success: true, data: { cards: await partnerAdmin.listRateCards() } });
  } catch (e) {
    next(e);
  }
};

export const saveRateCard = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await partnerAdmin.upsertRateCard({
      id: req.params.id || req.body?.id,
      city: String(req.body?.city || ""),
      slabs: req.body?.slabs,
      foodFlatFee: req.body?.foodFlatFee,
      foodUpToKm: req.body?.foodUpToKm,
    });
    res.json({
      success: true,
      data: result,
      message: result.created ? "Rate card created" : "Rate card updated",
    });
  } catch (e) {
    next(e);
  }
};

export const deleteRateCard = async (req: Request, res: Response, next: NextFunction) => {
  try {
    await partnerAdmin.deleteRateCard(String(req.params.id));
    res.json({ success: true, message: "Rate card removed" });
  } catch (e) {
    next(e);
  }
};
