/**
 * Read-only audit of push tokens on Firestore users.
 * Prints counts only — never token values.
 */
import { db } from "../src/config/firebase";

const isPlayer = (v: unknown): v is string =>
  typeof v === "string" && v.length === 36 && v.includes("-");

const run = async () => {
  const snap = await db.collection("users").get();
  const byToken = new Map<string, string[]>();
  let customers = 0;
  let customersWithToken = 0;
  let tokenSlots = 0;
  const fieldCounts: Record<string, number> = {};

  for (const doc of snap.docs) {
    const d = doc.data();
    const role = d.role || "customer";
    if (role !== "customer" && role !== undefined) {
      // still count all roles below separately
    }
    if (role === "customer" || !d.role) customers++;

    const slots: string[] = [];
    for (const key of ["oneSignalPlayerId", "pushToken", "fcmToken", "expoPushToken"]) {
      const v = d[key];
      if (typeof v === "string" && v.length > 8) {
        fieldCounts[key] = (fieldCounts[key] || 0) + 1;
        slots.push(`${key}:${v}`);
        tokenSlots++;
      }
      if (Array.isArray(v)) {
        fieldCounts[`${key}[]`] = (fieldCounts[`${key}[]`] || 0) + v.length;
        for (const item of v) {
          if (typeof item === "string") {
            slots.push(`${key}:${item}`);
            tokenSlots++;
          } else if (item && typeof item === "object" && typeof item.token === "string") {
            slots.push(`${key}:${item.token}`);
            tokenSlots++;
          }
        }
      }
    }

    if ((role === "customer" || !d.role) && slots.length > 0) customersWithToken++;

    for (const slot of slots) {
      const token = slot.split(":").slice(1).join(":");
      const list = byToken.get(token) || [];
      list.push(doc.id);
      byToken.set(token, list);
    }
  }

  let dupTokens = 0;
  let extraCopies = 0;
  const dupUserSamples: number[] = [];
  for (const ids of byToken.values()) {
    const uniqueUsers = new Set(ids);
    if (uniqueUsers.size > 1) {
      dupTokens++;
      extraCopies += uniqueUsers.size - 1;
      dupUserSamples.push(uniqueUsers.size);
    }
  }

  // Same user holding two different token fields
  let usersWithMultipleFields = 0;
  for (const doc of snap.docs) {
    const d = doc.data();
    const present = ["oneSignalPlayerId", "pushToken", "fcmToken"].filter(
      (k) => typeof d[k] === "string" && (d[k] as string).length > 8
    );
    if (present.length > 1) usersWithMultipleFields++;
  }

  console.log(
    JSON.stringify(
      {
        users: snap.size,
        customers,
        customersWithToken,
        tokenSlots,
        fieldCounts,
        distinctTokens: byToken.size,
        tokensSharedByMultipleUsers: dupTokens,
        extraCopies,
        usersWithMultipleTokenFields: usersWithMultipleFields,
        playerIdCount: [...byToken.keys()].filter((t) => isPlayer(t)).length,
      },
      null,
      2
    )
  );
  process.exit(0);
};

run().catch((e) => {
  console.error(e?.message || e);
  process.exit(1);
});
