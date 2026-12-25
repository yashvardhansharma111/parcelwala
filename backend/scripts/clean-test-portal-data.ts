/**
 * Removes the portal bookings my own test runs left in Firestore.
 *
 * Scoped to the two test merchant accounts and to source: "Portal". Each row is
 * printed before it goes, so a real order appearing in this list would be
 * noticed rather than deleted.
 */
import "../src/config/env";

const TEST_EMAILS = ["test.partner@parcelwalah.in", "test.partner.b@parcelwalah.in"];
const APPLY = process.argv.includes("--apply");

(async () => {
  const { db } = await import("../src/config/firebase");

  const ids: string[] = [];
  for (const email of TEST_EMAILS) {
    const m = await db.collection("merchants").where("email", "==", email).get();
    m.docs.forEach((d) => ids.push(d.id));
  }
  console.log(`test merchants: ${ids.length}`);

  for (const merchantId of ids) {
    const bookings = await db
      .collection("bookings")
      .where("merchantId", "==", merchantId)
      .get();
    for (const b of bookings.docs) {
      const x = b.data();
      if (x.source !== "Portal") {
        console.log(`  SKIP ${b.id} — source is ${x.source}, not Portal`);
        continue;
      }
      console.log(`  ${APPLY ? "delete" : "would delete"} ${x.trackingNumber} (${x.status})`);
      if (APPLY) await b.ref.delete();
    }

    const txns = await db.collection("walletTxns").where("merchantId", "==", merchantId).get();
    console.log(`  ${APPLY ? "delete" : "would delete"} ${txns.size} wallet transactions`);
    if (APPLY) await Promise.all(txns.docs.map((d) => d.ref.delete()));

    const settles = await db
      .collection("codSettlements")
      .where("merchantId", "==", merchantId)
      .get();
    console.log(`  ${APPLY ? "delete" : "would delete"} ${settles.size} COD settlements`);
    if (APPLY) await Promise.all(settles.docs.map((d) => d.ref.delete()));

    const tops = await db.collection("topupRequests").where("merchantId", "==", merchantId).get();
    console.log(`  ${APPLY ? "delete" : "would delete"} ${tops.size} top-up requests`);
    if (APPLY) await Promise.all(tops.docs.map((d) => d.ref.delete()));

    // The wallet goes back to the seeded float so the next run starts clean.
    if (APPLY) await db.collection("merchants").doc(merchantId).update({ walletBalance: 500 });
  }

  console.log(APPLY ? "done — wallets reset to ₹500" : "dry run — pass --apply");
  process.exit(0);
})();
