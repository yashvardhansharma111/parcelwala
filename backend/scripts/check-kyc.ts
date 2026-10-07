/**
 * Probes the KYC provider through the real service layer. No PII needed.
 *
 * ABCPE1234F, not ABCDE1234F: CGPEY validates the 4th character as the PAN entity
 * type (P = individual), so a D there is rejected as a format error before any
 * lookup happens — which looks like a failure but never reaches the provider.
 */
import "../src/config/env";
import { verifyPan } from "../src/services/cgpeyService";

(async () => {
  try {
    const r = await verifyPan("ABCPE1234F");
    console.log("✓ PAN call succeeded:", JSON.stringify(r).slice(0, 300));
  } catch (e: any) {
    console.log(`✗ status=${e.statusCode || e.status || "?"}`);
    console.log(`  message: ${e.message}`);
  }
  process.exit(0);
})();
