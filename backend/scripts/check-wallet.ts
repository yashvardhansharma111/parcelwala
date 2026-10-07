/**
 * Reconcile rider wallets: does the stored balance equal the sum of its
 * transactions?
 *
 * Every balance change should have a matching ledger row. A mismatch means money
 * moved without a record (or vice versa) — which is exactly the class of bug that
 * made withdrawals vanish from history.
 *
 *   npx ts-node scripts/check-wallet.ts                 # all riders
 *   npx ts-node scripts/check-wallet.ts +919589708682   # one rider, with detail
 */

import "../src/config/env";
import "../src/config/firebase";
import { db } from "../src/config/firebase";

const normalizePhone = (p: string) => {
  const d = p.replace(/\D/g, "");
  if (d.startsWith("91") && d.length === 12) return `+91${d.slice(2)}`;
  if (d.length === 10) return `+91${d}`;
  return p.startsWith("+") ? p : `+91${p}`;
};

type Row = { type: string; amount: number; status: string; note?: string; at?: Date };

async function ledgerFor(riderId: string): Promise<Row[]> {
  const snap = await db
    .collection("riderEarnings")
    .doc(riderId)
    .collection("transactions")
    .get();
  return snap.docs.map((d) => {
    const x = d.data();
    return {
      type: x.type,
      amount: Number(x.amount) || 0,
      status: x.status,
      note: x.note,
      at: x.createdAt?.toDate?.(),
    };
  });
}

async function balanceFor(riderId: string): Promise<number> {
  const w = await db.collection("riderWallets").doc(riderId).get();
  return Number(w.data()?.balance) || 0;
}

async function main() {
  const phoneArg = process.argv[2];

  let riderIds: string[] = [];
  let names: Record<string, string> = {};

  if (phoneArg) {
    const phone = normalizePhone(phoneArg);
    const u = await db
      .collection("users")
      .where("phoneNumber", "==", phone)
      .limit(1)
      .get();
    if (u.empty) {
      console.error(`No user for ${phone}`);
      process.exit(1);
    }
    riderIds = [u.docs[0].id];
    names[u.docs[0].id] = u.docs[0].data().name || phone;
  } else {
    const riders = await db.collection("riders").get();
    riderIds = riders.docs.map((d) => d.id);
    riders.docs.forEach((d) => (names[d.id] = d.data().name || d.id));
  }

  console.log(`\nChecking ${riderIds.length} rider wallet(s)…\n`);

  let mismatches = 0;

  for (const id of riderIds) {
    const [balance, rows] = await Promise.all([balanceFor(id), ledgerFor(id)]);

    // Every row affects the balance, including failed withdrawals — a rejected
    // withdrawal keeps its negative row and gains an offsetting reversal, so the
    // pair nets to zero exactly as the balance does.
    const sum = rows.reduce((t, r) => t + r.amount, 0);
    const diff = balance - sum;
    const ok = Math.abs(diff) < 0.5;

    if (!ok) mismatches++;

    if (!ok || phoneArg) {
      console.log(`${ok ? "✓" : "✗"} ${names[id]} (${id})`);
      console.log(`    wallet balance   : ₹${balance}`);
      console.log(`    sum of ${String(rows.length).padStart(3)} txns : ₹${sum}`);
      if (!ok) console.log(`    DIFFERENCE       : ₹${diff}`);

      if (phoneArg) {
        const byType: Record<string, { n: number; total: number }> = {};
        rows.forEach((r) => {
          byType[r.type] = byType[r.type] || { n: 0, total: 0 };
          byType[r.type].n++;
          byType[r.type].total += r.amount;
        });
        console.log("    breakdown:");
        Object.entries(byType).forEach(([t, v]) =>
          console.log(`      ${t.padEnd(20)} ${String(v.n).padStart(3)} × → ₹${v.total}`)
        );

        const pendingCod = rows
          .filter((r) => r.type === "cod_deduction" && r.status === "pending")
          .reduce((t, r) => t + Math.abs(r.amount), 0);
        if (pendingCod) {
          console.log(`    cash owed to company: ₹${pendingCod} (not yet deposited)`);
        }
      }
      console.log();
    }
  }

  if (mismatches === 0) {
    console.log("✓ All wallets reconcile — every balance matches its ledger.\n");
  } else {
    console.log(`✗ ${mismatches} wallet(s) do NOT reconcile.\n`);
  }
  process.exit(mismatches === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("Failed:", e?.message || e);
  process.exit(1);
});
