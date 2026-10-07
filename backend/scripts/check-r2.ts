/**
 * Verify the R2 credentials actually work — uploads a tiny test image, fetches
 * it back over the public URL, then deletes it.
 *
 *   npx ts-node scripts/check-r2.ts
 */

import "../src/config/env";
import { isR2Configured, uploadImage, deleteImage } from "../src/services/storageService";

// 1x1 transparent PNG
const TINY_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const show = (k: string, v?: string) =>
  console.log(`  ${k.padEnd(22)} ${v ? "set" : "** MISSING **"}`);

(async () => {
  console.log("\nR2 configuration:");
  show("R2_ACCOUNT_ID", process.env.R2_ACCOUNT_ID);
  show("R2_ACCESS_KEY_ID", process.env.R2_ACCESS_KEY_ID);
  show("R2_SECRET_ACCESS_KEY", process.env.R2_SECRET_ACCESS_KEY);
  show("R2_BUCKET", process.env.R2_BUCKET);
  show("R2_PUBLIC_URL", process.env.R2_PUBLIC_URL);

  if (!isR2Configured()) {
    console.error("\n✗ Fill in every R2_* value in backend/.env first.\n");
    process.exit(1);
  }

  let url = "";
  try {
    console.log("\nUploading test image…");
    url = await uploadImage("_healthcheck", "test", TINY_PNG, "image/png");
    console.log(`✓ uploaded: ${url}`);
  } catch (e: any) {
    console.error(`\n✗ Upload failed: ${e.message}`);
    console.error(
      "  Usual causes: wrong account id, token lacks Object Read & Write, or bucket name mismatch.\n"
    );
    process.exit(1);
  }

  try {
    console.log("Fetching it back over the public URL…");
    const res = await fetch(url);
    if (res.ok) {
      console.log(`✓ publicly readable (${res.status})`);
    } else {
      console.warn(`✗ not readable (${res.status}).`);
      console.warn(
        "  The upload worked, so credentials are fine — but R2_PUBLIC_URL is wrong, or the"
      );
      console.warn(
        "  bucket has no public access. Enable the Public Development URL or attach a custom domain.\n"
      );
    }
  } catch (e: any) {
    console.warn(`✗ Could not fetch: ${e.message}`);
  }

  await deleteImage(url);
  console.log("✓ cleaned up test object\n");
  process.exit(0);
})();
