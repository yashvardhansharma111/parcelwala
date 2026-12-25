/**
 * Application Credentials
 * Centralized configuration for all sensitive keys and settings
 */

/**
 * An environment variable that has no safe default.
 *
 * A signing secret used to fall back to a constant written into this file.
 * That is fine until the file is readable — then anyone can mint a token for
 * any account, including an admin one, and nothing in the system can tell the
 * difference. Refusing to start is the only honest behaviour: a server running
 * on a publicly known signing key is worse than one that is down.
 */
const required = (name: string): string => {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `${name} is not set. It has no default — set it before starting the server.`
    );
  }
  return value;
};

export const AppCreds = {
  firebase: {
    projectId: process.env.FIREBASE_PROJECT_ID || "",
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL || "",
    privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, "\n") || "",
    storage: { bucket: process.env.FIREBASE_STORAGE_BUCKET || "" },
  },
  renflair: {
    apiKey: process.env.RENFLAIR_API_KEY || "",
    apiUrl: process.env.RENFLAIR_API_URL || "https://sms.renflair.in/V1.php",
  },
  auth: {
    jwtSecret: required("JWT_SECRET"),
    jwtRefreshSecret: required("JWT_REFRESH_SECRET"),
    accessTokenExpiry: process.env.ACCESS_TOKEN_EXPIRY || "15m",
    refreshTokenExpiry: process.env.REFRESH_TOKEN_EXPIRY || "7d",
  },
  admin: {
    phoneNumber: process.env.ADMIN_PHONE_NUMBER || "+918462044151",
  },
  onesignal: {
    appId: process.env.ONESIGNAL_APP_ID || "",
    restApiKey: process.env.ONESIGNAL_REST_API_KEY,
  },
  fast2sms: {
    apiKey: process.env.FAST2SMS_API_KEY || "",
  },
  cgpey: {
    merchantId: process.env.CGPEY_MERCHANT_ID || "",
    apiKey: process.env.CGPEY_API_KEY || "",
    secretKey: process.env.CGPEY_SECRET_KEY || "",
    // KYC API host. CGPEY moved the portal from portal.cgpey.com to api.cgpey.com.
    // Override with CGPEY_BASE_URL if they issue a different host.
    baseUrl: process.env.CGPEY_BASE_URL || "https://api.cgpey.com",
  },
  pricing: {
    baseFare: Number(process.env.PRICING_BASE_FARE) || 30,
    perKmRate: Number(process.env.PRICING_PER_KM) || 8,
    waitingRatePerMin: Number(process.env.PRICING_WAITING_PER_MIN) || 2,
    waitingFreeMinutes: Number(process.env.PRICING_WAITING_FREE_MIN) || 5,
    platformCommissionPct: Number(process.env.PLATFORM_COMMISSION_PCT) || 20,
    cancellationFeeAfterAssign: Number(process.env.CANCELLATION_FEE) || 30,
  },
};

