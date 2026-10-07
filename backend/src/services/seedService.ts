/**
 * Seed hardcoded admin + rider into Firestore on startup
 */

import * as admin from "firebase-admin";
import { db } from "../config/firebase";
import { DEMO_ACCOUNTS } from "../config/demoAccounts";
import { getUserByPhoneNumber } from "./userService";

export const seedDemoAccounts = async (): Promise<void> => {
  console.log("🌱 Seeding hardcoded demo accounts...");

  for (const account of DEMO_ACCOUNTS) {
    try {
      let user = await getUserByPhoneNumber(account.phone);

      // Try common alternate formats if not found
      if (!user) {
        const ten = account.phone.replace(/\D/g, "").slice(-10);
        user =
          (await getUserByPhoneNumber(ten)) ||
          (await getUserByPhoneNumber(`91${ten}`)) ||
          null;
      }

      let userId: string;

      if (user) {
        userId = user.id;
        const updates: Record<string, unknown> = {
          role: account.role,
          name: account.name,
          phoneNumber: account.phone,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        };
        await db.collection("users").doc(userId).update(updates);
        console.log(
          `🌱 Updated ${account.role}: ${account.phone} (OTP ${account.otp})`
        );
      } else {
        const ref = db.collection("users").doc();
        userId = ref.id;
        await ref.set({
          phoneNumber: account.phone,
          name: account.name,
          role: account.role,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        console.log(
          `🌱 Created ${account.role}: ${account.phone} (OTP ${account.otp})`
        );
      }

      if (account.role === "rider") {
        const riderData: Record<string, unknown> = {
          userId,
          name: account.name,
          phone: account.phone,
          isActive: true,
          isOnline: false,
          city: account.city || "Ujjain",
          vehicleInfo: account.vehicleInfo || "Bike",
          vehicleType: "Bike",
          vehicleNumber: "MP13AB1234",
          licenseNumber: "MP1320110001234",
          aadhaarLast4: "4321",
          kycStatus: "approved",
          kycSubmittedAt: admin.firestore.FieldValue.serverTimestamp(),
          createdBy: "seed",
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        };
        if (account.location) {
          riderData.lastLocation = {
            lat: account.location.lat,
            lon: account.location.lon,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          };
        }
        await db.collection("riders").doc(userId).set(riderData, { merge: true });
        console.log(
          `🌱 Rider profile ready for ${account.phone} @ ${account.city || "Ujjain"}`
        );
      }
    } catch (err: any) {
      console.error(
        `🌱 Failed to seed ${account.phone}:`,
        err?.message || err
      );
    }
  }

  console.log("🌱 Demo accounts seed complete");
  console.log("   Admin  +918462044151  OTP 111111");
  console.log("   Rider  +919876543210  OTP 222222  (Ujjain)");
  console.log("   Demo   +919999999999  OTP 000000");
};
