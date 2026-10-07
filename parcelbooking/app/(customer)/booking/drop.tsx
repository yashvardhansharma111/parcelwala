/**
 * Step 2 redirect — Pickup & Drop are now handled together in new.tsx (Step 1).
 * This file redirects any legacy navigation to the combined address screen.
 */

import { useEffect } from "react";
import { useRouter } from "expo-router";

export default function DropRedirect() {
  const router = useRouter();
  useEffect(() => {
    router.replace("/(customer)/booking/new");
  }, []);
  return null;
}
