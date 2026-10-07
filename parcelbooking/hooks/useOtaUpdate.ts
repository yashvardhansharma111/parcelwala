/**
 * Applies a pending OTA update on first open instead of the one after.
 *
 * expo-updates defaults to launching from the cached bundle and downloading the
 * new one in the background, so new code only runs on the *next* launch — the
 * "open it, close it, open it again" behaviour. This checks at startup and, if
 * an update exists, reloads into it straight away.
 *
 * Runs once at startup only, never on resume, so it can't interrupt someone
 * mid-task. Every failure path falls through to the current bundle: a missed
 * update is a far smaller problem than an app stuck behind a spinner.
 */

import { useEffect, useState } from "react";
import * as Updates from "expo-updates";

/** Give up and start the app if the network is too slow to finish in time. */
const UPDATE_TIMEOUT_MS = 12000;

const withTimeout = <T,>(p: Promise<T>, ms: number): Promise<T> =>
  Promise.race([
    p,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error("update-timeout")), ms)
    ),
  ]);

export function useOtaUpdate() {
  const [updating, setUpdating] = useState(false);
  const [checking, setChecking] = useState(true);

  useEffect(() => {
    let cancelled = false;

    (async () => {
      // No updates in dev (Metro serves the bundle) or in Expo Go.
      if (__DEV__ || !Updates.isEnabled) {
        if (!cancelled) setChecking(false);
        return;
      }

      try {
        const result = await withTimeout(
          Updates.checkForUpdateAsync(),
          UPDATE_TIMEOUT_MS
        );
        if (cancelled) return;

        if (!result.isAvailable) {
          setChecking(false);
          return;
        }

        setUpdating(true);
        await withTimeout(Updates.fetchUpdateAsync(), UPDATE_TIMEOUT_MS);
        if (cancelled) return;

        // Replaces the running bundle — nothing after this line executes.
        await Updates.reloadAsync();
      } catch {
        if (!cancelled) {
          setUpdating(false);
          setChecking(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  return { updating, checking };
}
