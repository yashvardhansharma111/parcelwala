/**
 * Partner sign-in.
 *
 * Partners are businesses, not people with a handset, so they sign in with an
 * email and password rather than a phone OTP. Accounts are created by an admin;
 * there is no public sign-up.
 *
 * Hashing uses scrypt from Node's own crypto. bcrypt would mean adding a native
 * dependency to a deploy that currently has none, and scrypt is a proper
 * password KDF — deliberately slow and memory-hard, which is the whole point.
 */

import { randomBytes, scrypt as _scrypt, timingSafeEqual } from "crypto";
import { promisify } from "util";
import * as admin from "firebase-admin";
import { db } from "../config/firebase";
import { createError } from "../utils/errorHandler";

const scrypt = promisify(_scrypt) as (
  password: string,
  salt: string,
  keylen: number
) => Promise<Buffer>;

const KEY_LEN = 64;

export const hashPassword = async (password: string): Promise<string> => {
  const salt = randomBytes(16).toString("hex");
  const key = await scrypt(password, salt, KEY_LEN);
  return `${salt}:${key.toString("hex")}`;
};

/**
 * Compared with timingSafeEqual rather than ===. A plain comparison returns as
 * soon as two bytes differ, and that timing difference is measurable.
 */
export const verifyPassword = async (
  password: string,
  stored?: string
): Promise<boolean> => {
  if (!stored || !stored.includes(":")) return false;
  const [salt, hex] = stored.split(":");
  try {
    const key = await scrypt(password, salt, KEY_LEN);
    const expected = Buffer.from(hex, "hex");
    return key.length === expected.length && timingSafeEqual(key, expected);
  } catch {
    return false;
  }
};

/**
 * Create a partner login. Admin-only; there is no self-registration.
 *
 * The merchant document is the account: it holds the credentials, the profile
 * and the wallet, so there is one record to block and one balance to trust.
 */
export const createPartner = async (input: {
  name: string;
  email: string;
  password: string;
  ownerName?: string;
  phone?: string;
  city: string;
  businessType?: string;
}) => {
  const email = input.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw createError("Enter a valid email address", 400);
  }
  if ((input.password || "").length < 8) {
    throw createError("Password must be at least 8 characters", 400);
  }
  if (!input.name?.trim()) throw createError("Enter the business name", 400);
  if (!input.city?.trim()) throw createError("Choose a city", 400);

  const existing = await db
    .collection("merchants")
    .where("email", "==", email)
    .limit(1)
    .get();
  if (!existing.empty) {
    throw createError("A partner with this email already exists", 409);
  }

  const ref = await db.collection("merchants").add({
    name: input.name.trim(),
    ownerName: input.ownerName?.trim() || "",
    phone: input.phone?.trim() || "",
    email,
    city: input.city.trim(),
    businessType: input.businessType?.trim() || "",
    status: "active",
    // Prepaid, and it starts empty. A partner tops up before their first order.
    walletBalance: 0,
    passwordHash: await hashPassword(input.password),
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  return { id: ref.id, email };
};

export const setPartnerPassword = async (merchantId: string, password: string) => {
  if ((password || "").length < 8) {
    throw createError("Password must be at least 8 characters", 400);
  }
  await db.collection("merchants").doc(merchantId).update({
    passwordHash: await hashPassword(password),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
};

/**
 * Check an email and password.
 *
 * Every failure returns the same message. Saying "no such account" tells
 * someone probing which emails are real.
 */
export const authenticatePartner = async (email: string, password: string) => {
  const wanted = String(email || "").trim().toLowerCase();
  const snap = await db
    .collection("merchants")
    .where("email", "==", wanted)
    .limit(1)
    .get();

  const generic = createError("Email or password is incorrect", 401);
  if (snap.empty) {
    // Still hash, so a missing account does not answer faster than a wrong
    // password and give itself away.
    await hashPassword(password || "x");
    throw generic;
  }

  const doc = snap.docs[0];
  const data = doc.data();
  if (!(await verifyPassword(password, data.passwordHash))) throw generic;

  if (data.status === "blocked") {
    throw createError("This account is blocked. Please contact Parcelwalah.", 403);
  }

  return { id: doc.id, email: wanted, name: data.name as string, city: data.city as string };
};
