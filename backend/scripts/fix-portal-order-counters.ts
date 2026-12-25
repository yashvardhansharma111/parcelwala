/**
 * Repair for the duplicate-tracking-number bug.
 *
 * Portal order numbers used to come from a count query that needed a composite
 * index nobody had created. The failure was caught and turned into zero, so
 * every order placed on a given day was numbered ...-0001. They now come from a
 * counter document instead, and this brings those counters up to the highest
 * number already issued so the next order cannot land on a used one.
 *
 * Existing duplicates are listed, not rewritten: a tracking number may already
 * be on a partner's own records, and silently renumbering someone's order is
 * worse than leaving a collision visible in a report.
 *
 *   npx tsx scripts/fix-portal-order-counters.ts            # report only
 *   npx tsx scripts/fix-portal-order-counters.ts --apply     # write counters
 */

import "../src/config/env";
import * as admin from "firebase-admin";

const APPLY = process.argv.includes("--apply");

const main = async () => {
  const { db } = await import("../src/config/firebase");

  const snap = await db.collection("bookings").where("source", "==", "Portal").get();
  console.log(`Portal bookings: ${snap.size}\n`);

  // tracking numbers look like PWB-DDMMYY-NNNN
  const highest = new Map<string, number>();
  const seen = new Map<string, string[]>();

  snap.docs.forEach((d) => {
    const tn = String(d.data().trackingNumber || "");
    const m = tn.match(/^PWB-(\d{6})-(\d{4})$/);
    if (!m) return;
    const [, stamp, seqStr] = m;
    const seq = Number(seqStr);
    highest.set(stamp, Math.max(highest.get(stamp) ?? 0, seq));
    seen.set(tn, [...(seen.get(tn) ?? []), d.id]);
  });

  const dupes = [...seen.entries()].filter(([, ids]) => ids.length > 1);
  if (dupes.length === 0) {
    console.log("no duplicate tracking numbers");
  } else {
    console.log("duplicate tracking numbers:");
    dupes.forEach(([tn, ids]) => console.log(`  ${tn}  on ${ids.length} bookings: ${ids.join(", ")}`));
  }

  console.log("\ncounters needed:");
  for (const [stamp, seq] of [...highest.entries()].sort()) {
    const ref = db.collection("counters").doc(`portalOrders-${stamp}`);
    const cur = Number((await ref.get()).data()?.seq) || 0;
    const needs = seq > cur;
    console.log(
      `  portalOrders-${stamp}: highest issued ${seq}, counter at ${cur}${needs ? "  -> raising" : "  (fine)"}`
    );
    if (needs && APPLY) {
      await ref.set(
        { seq, updatedAt: admin.firestore.FieldValue.serverTimestamp() },
        { merge: true }
      );
    }
  }

  console.log(APPLY ? "\ncounters written" : "\nreport only — pass --apply to write");
  process.exit(0);
};

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
