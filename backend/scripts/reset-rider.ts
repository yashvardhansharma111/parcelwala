/**
 * One-time script: reset rider registration for a phone number
 * Usage: npx ts-node -r tsconfig-paths/register scripts/reset-rider.ts +919589708682
 *
 * What it does:
 *  - Finds the user by phone number
 *  - Prints current user doc + rider doc
 *  - Deletes the rider document
 *  - Resets user.role to "customer" (preserves all other user fields)
 *
 * Customer app data is NOT touched.
 */

import * as dotenv from "dotenv";
dotenv.config();

import { db } from "../src/config/firebase";

const phone = process.argv[2];

if (!phone) {
  console.error("Usage: npx ts-node scripts/reset-rider.ts +919589708682");
  process.exit(1);
}

(async () => {
  console.log(`\n🔍 Looking up phone: ${phone}\n`);

  // ── 1. Find user ──────────────────────────────────────────────────────────
  const snap = await db.collection("users")
    .where("phoneNumber", "==", phone)
    .limit(1)
    .get();

  if (snap.empty) {
    console.error(`❌ No user found with phone ${phone}`);
    process.exit(1);
  }

  const userDoc = snap.docs[0];
  const userData = userDoc.data();
  console.log("👤 User document:");
  console.log(JSON.stringify({ id: userDoc.id, ...userData }, null, 2));

  // ── 2. Check rider doc ────────────────────────────────────────────────────
  const riderDoc = await db.collection("riders").doc(userDoc.id).get();
  if (riderDoc.exists) {
    console.log("\n🏍️  Rider document:");
    console.log(JSON.stringify({ id: riderDoc.id, ...riderDoc.data() }, null, 2));
  } else {
    console.log("\n⚠️  No rider document found for this user.");
  }

  // ── 3. Delete rider doc ───────────────────────────────────────────────────
  if (riderDoc.exists) {
    await db.collection("riders").doc(userDoc.id).delete();
    console.log("\n✅ Rider document deleted.");
  }

  // ── 4. Reset user role to customer ───────────────────────────────────────
  await db.collection("users").doc(userDoc.id).update({
    role: "customer",
  });
  console.log("✅ User role reset to 'customer'.");
  console.log(`\n✔  Done. ${phone} can now register as a rider again.\n`);

  process.exit(0);
})().catch((e) => {
  console.error("Error:", e.message);
  process.exit(1);
});
