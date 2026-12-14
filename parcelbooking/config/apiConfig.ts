/**
 * Backend API Configuration
 * Load backend URL from environment variables
 */

/**
 * Resolve the API base URL.
 * - EXPO_PUBLIC_API_BASE_URL when set (.env locally, eas.json at build time)
 * - Otherwise production, so a bundle published without it still works
 */
/**
 * The live backend.
 *
 * This is the fallback, not a last resort: EXPO_PUBLIC_API_BASE_URL is inlined
 * from .env at bundle time, and .env on a developer machine points at an ngrok
 * tunnel, so release bundles routinely reach this constant instead. It has to
 * name a server that is actually serving.
 */
const PRODUCTION_API =
  "https://certain-nonnah-yashvardhan-576ac1dc.cloud.mistral.run";

/** ngrok tunnels, localhost and LAN IPs — only ever valid on a dev machine. */
const isDevOnlyUrl = (url: string): boolean =>
  /ngrok|localhost|127\.0\.0\.1|10\.0\.2\.2|192\.168\.|^https?:\/\/172\.(1[6-9]|2\d|3[01])\./i.test(
    url
  );

const getBaseUrl = (): string => {
  const envUrl = process.env.EXPO_PUBLIC_API_BASE_URL?.trim().replace(/\/+$/, "");

  if (envUrl) {
    // Metro inlines EXPO_PUBLIC_* from .env at bundle time, so a developer's
    // ngrok URL silently ships in any release bundle built or published from
    // their machine. That has shipped a dead tunnel to production twice; this
    // refuses to honour a dev-only address outside a dev build.
    if (!__DEV__ && isDevOnlyUrl(envUrl)) {
      console.warn(
        `[apiConfig] Ignoring dev-only API URL "${envUrl}" in a release bundle; using ${PRODUCTION_API}`
      );
      return PRODUCTION_API;
    }
    return envUrl;
  }

  return PRODUCTION_API;
};

export const apiConfig = {
  baseUrl: getBaseUrl(),
  timeout: 30000, // 30 seconds
};

