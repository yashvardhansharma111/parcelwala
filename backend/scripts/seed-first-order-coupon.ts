/**
 * Seed the "first order free" coupon.
 *
 *   npx ts-node scripts/seed-first-order-coupon.ts          # show what it would do
 *   npx ts-node scripts/seed-first-order-coupon.ts --write  # actually create it
 *
 * 100% off, first order only, no cap — a customer's first delivery is free
 * whatever it costs. That is deliberate but worth understanding: on a long
 * intercity trip the whole fare is waived. Set MAX_DISCOUNT below to put a
 * ceiling on it without changing anything else.
 */

import "../src/config/env";
import "../src/config/firebase";
import { db } from "../src/config/firebase";
import { createCoupon } from "../src/services/couponService";

const CODE = "FIRST100";
/** null = uncapped. Set to e.g. 150 to limit the rupees given away per order. */
const MAX_DISCOUNT: number | null = null;
/** How long the offer runs. */
const VALID_DAYS = 365;

async function main() {
  const write = process.argv.includes("--write");

  const existing = await db
    .collection("coupons")
    .where("code", "==", CODE)
    .limit(1)
    .get();

  if (!existing.empty) {
    const c = existing.docs[0].data();
    console.log(`\n✓ ${CODE} already exists — nothing to do.`);
    console.log(
      `  ${c.discountValue}% off · firstOrderOnly=${c.firstOrderOnly === true} · active=${c.isActive}`
    );
    console.log(`  cap: ${c.maxDiscountAmount ?? "none"} · used ${c.usageCount ?? 0} times\n`);
    process.exit(0);
  }

  const validFrom = new Date();
  const validUntil = new Date(Date.now() + VALID_DAYS * 24 * 60 * 60 * 1000);

  console.log(`\nCoupon to create:
  code             ${CODE}
  discount         100% (free)
  firstOrderOnly   true
  max discount     ${MAX_DISCOUNT ?? "uncapped"}
  valid            ${validFrom.toDateString()} → ${validUntil.toDateString()}
`);

  if (!write) {
    console.log("(dry run — re-run with --write to create it)\n");
    process.exit(0);
  }

  const coupon = await createCoupon({
    code: CODE,
    discountType: "percentage",
    discountValue: 100,
    validFrom,
    validUntil,
    firstOrderOnly: true,
    ...(MAX_DISCOUNT != null ? { maxDiscountAmount: MAX_DISCOUNT } : {}),
  });

  console.log(`✓ Created ${coupon.code} (id ${coupon.id})\n`);
  process.exit(0);
}

main().catch((e) => {
  console.error("\n✗ Failed:", e?.message || e, "\n");
  process.exit(1);
});
