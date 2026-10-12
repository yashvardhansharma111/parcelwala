/**
 * Exercises DL verification through the real service layer.
 *
 *   npx ts-node scripts/check-dl.ts                      # provider's doc example
 *   npx ts-node scripts/check-dl.ts <licence> <dob>      # a specific licence
 */
import "../src/config/env";
import { verifyDrivingLicence, normalizeLicenceNumber } from "../src/services/cgpeyService";

const licence = process.argv[2] || "MH4720190020741";
const dob = process.argv[3] || "1994-08-15";

(async () => {
  console.log(`\ninput    : "${licence}"  ->  normalised "${normalizeLicenceNumber(licence)}"`);
  console.log(`dob      : ${dob}\n`);
  try {
    const r = await verifyDrivingLicence(licence, dob);
    console.log("✓ verified");
    console.log(`  name       : ${r.name}`);
    console.log(`  licence    : ${r.licenceNumber}`);
    console.log(`  dob        : ${r.dob}`);
    console.log(`  guardian   : ${r.dependentName}`);
    console.log(`  issued     : ${r.issueDate}`);
    console.log(`  valid upto : ${r.validUpto}   expired=${r.isExpired}`);
    console.log(`  status     : ${r.licenceStatus}`);
    console.log(`  classes    : ${(r.vehicleClasses || []).join(", ") || "—"}`);
    console.log(`  rto        : ${r.rtoAuthority ?? "—"}, ${r.rtoState ?? "—"}`);
    console.log(`  pincode    : ${r.pincode}`);
    console.log(`  address    : ${r.address}`);
  } catch (e: any) {
    console.log(`✗ status=${e.statusCode || e.status || "?"}`);
    console.log(`  ${e.message}`);
  }
  process.exit(0);
})();
