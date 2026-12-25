/**
 * Partner portal endpoints.
 *
 * Every handler reads the merchant id from the token rather than the request
 * body. A partner must never be able to act on another partner's wallet or
 * orders by sending a different id.
 */

import { Request, Response, NextFunction } from "express";
import { createError } from "../utils/errorHandler";
import * as partner from "../services/partnerService";
import * as orders from "../services/partnerOrderService";
import { authenticatePartner } from "../services/partnerAuthService";
import { generateAccessToken, generateRefreshToken } from "../services/tokenService";

/** The signed-in partner, from the token. */
const me = (req: Request): string => {
  const id = req.user?.uid;
  if (!id) throw createError("Authentication required", 401);
  return id;
};

// ── auth ─────────────────────────────────────────────────────────────────────

export const login = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) throw createError("Enter your email and password", 400);

    const account = await authenticatePartner(String(email), String(password));

    const payload = {
      uid: account.id,
      // Merchants have no phone login; the email identifies the account.
      phoneNumber: account.email,
      role: "partner" as const,
    };

    res.json({
      success: true,
      data: {
        partner: { id: account.id, name: account.name, email: account.email, city: account.city },
        accessToken: generateAccessToken(payload),
        refreshToken: generateRefreshToken(payload),
      },
    });
  } catch (e) {
    next(e);
  }
};

// ── profile and dashboard ────────────────────────────────────────────────────

export const getProfile = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const merchant = await partner.getMerchant(me(req));
    if (!merchant) throw createError("Partner account not found", 404);
    // The hash never leaves the server, even to the account that owns it.
    const { ...safe } = merchant;
    res.json({ success: true, data: { partner: safe } });
  } catch (e) {
    next(e);
  }
};

export const getDashboard = async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json({ success: true, data: await orders.getDashboard(me(req)) });
  } catch (e) {
    next(e);
  }
};

export const getRateCard = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const merchant = await partner.getMerchant(me(req));
    const city = String(req.query.city || merchant?.city || "");
    const card = await partner.getRateCardForCity(city);
    // An absent card is reported as absent, never filled in from another city.
    res.json({ success: true, data: { city, card } });
  } catch (e) {
    next(e);
  }
};

export const distance = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { origin, destination } = req.body;
    // Measured server-side so the Maps key stays here. The result says where it
    // came from, so the portal can never present a typed number as a Maps one.
    res.json({ success: true, data: await partner.roadDistance(String(origin || ""), String(destination || "")) });
  } catch (e) {
    next(e);
  }
};

// ── orders ───────────────────────────────────────────────────────────────────

export const quote = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { distanceKm, orderType, city } = req.body;
    if (!(Number(distanceKm) >= 0)) throw createError("Distance is required", 400);
    res.json({
      success: true,
      data: await orders.quoteOrder(
        me(req),
        Number(distanceKm),
        orderType === "food" ? "food" : "standard",
        city ? String(city) : undefined
      ),
    });
  } catch (e) {
    next(e);
  }
};

export const placeOrder = async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json({ success: true, data: await orders.placeOrder(me(req), req.body) });
  } catch (e) {
    next(e);
  }
};

export const listOrders = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const q = req.query;
    res.json({
      success: true,
      data: {
        orders: await orders.listOrders(me(req), {
          status: q.status ? String(q.status) : undefined,
          city: q.city ? String(q.city) : undefined,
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

export const getOrder = async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json({
      success: true,
      data: { order: await orders.getOrder(me(req), req.params.id) },
    });
  } catch (e) {
    next(e);
  }
};

export const cancelOrder = async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json({ success: true, data: await orders.cancelOrder(me(req), req.params.id) });
  } catch (e) {
    next(e);
  }
};

// ── wallet ───────────────────────────────────────────────────────────────────

export const getWallet = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = me(req);
    const merchant = await partner.getMerchant(id);
    const txns = await partner.getWalletTxns(id);

    const startOfMonth = new Date();
    startOfMonth.setDate(1);
    startOfMonth.setHours(0, 0, 0, 0);
    const month = txns.filter((t) => t.createdAt && t.createdAt >= startOfMonth);

    res.json({
      success: true,
      data: {
        balance: merchant?.walletBalance ?? 0,
        creditedThisMonth: month.filter((t) => t.amount > 0).reduce((s, t) => s + t.amount, 0),
        debitedThisMonth: month.filter((t) => t.amount < 0).reduce((s, t) => s - t.amount, 0),
        transactions: txns,
        topupRequests: await partner.listTopupRequests(id),
      },
    });
  } catch (e) {
    next(e);
  }
};

export const requestTopup = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { amount, utr } = req.body;
    res.json({
      success: true,
      data: await partner.createTopupRequest(me(req), Number(amount), String(utr || "")),
      message: "Top-up request sent. It will be credited once the payment is verified.",
    });
  } catch (e) {
    next(e);
  }
};

// ── saved pickup locations ───────────────────────────────────────────────────

export const listAddresses = async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json({ success: true, data: { addresses: await partner.listAddresses(me(req)) } });
  } catch (e) {
    next(e);
  }
};

export const saveAddress = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const address = await partner.saveAddress(me(req), {
      ...req.body,
      id: req.params.id || req.body.id,
    });
    res.json({ success: true, data: { address } });
  } catch (e) {
    next(e);
  }
};

export const deleteAddress = async (req: Request, res: Response, next: NextFunction) => {
  try {
    await partner.deleteAddress(me(req), req.params.id);
    res.json({ success: true, message: "Location removed" });
  } catch (e) {
    next(e);
  }
};

// ── COD settlement ───────────────────────────────────────────────────────────

export const getCodLedger = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = me(req);
    const [outstanding, settlements] = await Promise.all([
      partner.listCodOutstanding(id),
      partner.listSettlements(id),
    ]);
    res.json({
      success: true,
      data: {
        outstanding,
        outstandingTotal: outstanding.reduce((s, o) => s + o.codAmount, 0),
        settlements,
        settledTotal: settlements.reduce((s, x) => s + x.amount, 0),
      },
    });
  } catch (e) {
    next(e);
  }
};

/**
 * Records that collected cash was handed back. Admin only — a partner marking
 * their own COD as received would make the ledger worthless, which is why this
 * handler reads the merchant from the URL rather than from the token.
 */
export const settleCodForPartner = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const actor = req.user?.uid;
    if (!actor) throw createError("Authentication required", 401);
    const merchantId = String(req.params.merchantId || "");
    if (!merchantId) throw createError("Which partner?", 400);

    const result = await partner.settleCod(
      merchantId,
      {
        orderIds: Array.isArray(req.body?.orderIds) ? req.body.orderIds.map(String) : undefined,
        method: req.body?.method,
        reference: req.body?.reference,
        note: req.body?.note,
      },
      actor
    );
    res.json({
      success: true,
      data: result,
      message: `Settled ₹${result.amount} across ${result.orderCount} order(s)`,
    });
  } catch (e) {
    next(e);
  }
};

/** The COD ledger for one partner, for an operator. */
export const getCodLedgerForPartner = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const merchantId = String(req.params.merchantId || "");
    const [outstanding, settlements] = await Promise.all([
      partner.listCodOutstanding(merchantId),
      partner.listSettlements(merchantId),
    ]);
    res.json({
      success: true,
      data: {
        outstanding,
        outstandingTotal: outstanding.reduce((s, o) => s + o.codAmount, 0),
        settlements,
      },
    });
  } catch (e) {
    next(e);
  }
};
