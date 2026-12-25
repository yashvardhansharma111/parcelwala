/**
 * Server Entry Point
 * Start the Express server
 */

import app from "./app";
import { ENV } from "./config/env";
import { seedDemoAccounts } from "./services/seedService";

const PORT = ENV.PORT || 8080;
const HOST = "0.0.0.0"; // Listen on all interfaces for device access

/**
 * Background sweeps.
 *
 * Offer timeouts and payout reconciliation used to run only when something
 * happened to call them — a rider going online, a health check, an admin
 * clicking a button. So an order nobody accepted was auto-cancelled only if a
 * rider happened to poll afterwards, and a payout that settled an hour later
 * stayed "approved" until someone noticed. Both are time-based, so they need a
 * clock, not a visitor.
 *
 * Deliberately interval-based rather than cron: this process is already the one
 * doing the work, and a missed tick simply happens on the next one.
 */
const startBackgroundSweeps = () => {
  const SWEEP_MS = 15_000;        // each rider ring lasts 30s, so the sweep has to be finer than that
  const RECONCILE_MS = 15 * 60_000; // payouts settle in minutes, not seconds
  const KYC_MS = 5 * 60_000;        // a rider waiting on KYC should not wait long

  setInterval(async () => {
    try {
      const { checkOfferTimeouts } = await import("./services/dispatchService");
      await checkOfferTimeouts();
    } catch (e: any) {
      console.error("[sweep] offer timeouts failed:", e?.message || e);
    }
  }, SWEEP_MS).unref?.();

  setInterval(async () => {
    try {
      const { isPayoutEnabled } = await import("./services/payoutService");
      if (!isPayoutEnabled()) return;
      const { reconcilePayouts } = await import("./services/earningsService");
      await reconcilePayouts();
    } catch (e: any) {
      console.error("[sweep] payout reconcile failed:", e?.message || e);
    }
  }, RECONCILE_MS).unref?.();

  // DigiLocker only reports back by redirecting the rider's browser, and a rider
  // who closes the tab never delivers that message — leaving them unverified in
  // the admin portal while the app had already told them they were done. This
  // asks the provider directly so the result does not depend on the rider
  // finding their way back.
  setInterval(async () => {
    try {
      const { reconcilePendingDigilocker } = await import("./services/riderService");
      await reconcilePendingDigilocker();
    } catch (e: any) {
      console.error("[sweep] digilocker reconcile failed:", e?.message || e);
    }
  }, KYC_MS).unref?.();

  console.log("⏱️  Background sweeps started (offers 60s, KYC 5m, payouts 15m)");
};

app.listen(PORT, HOST, () => {
  startBackgroundSweeps();
  console.log(`🚀 Server is running on port ${PORT}`);
  console.log(`📱 Environment: ${ENV.NODE_ENV}`);
  console.log(`🔗 Health check: http://localhost:${PORT}/health`);
  console.log(`📲 Device access: http://<your-ip>:${PORT}/health`);
  console.log(`   Make sure devices are on the same network`);

  seedDemoAccounts().catch((err) =>
    console.error("🌱 Demo account seed failed:", err?.message || err)
  );
});
