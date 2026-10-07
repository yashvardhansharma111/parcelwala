/**
 * Application Credentials
 * Centralized configuration for all sensitive keys and settings
 */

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
    jwtSecret: process.env.JWT_SECRET || "super-secret-key-change-in-production",
    jwtRefreshSecret:
      process.env.JWT_REFRESH_SECRET || "super-refresh-secret-change-in-production",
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
    // The API host. portal.cgpey.com is the dashboard — its SPA fallback returns
    // 200 text/html for every unknown path, which silently breaks JSON parsing.
    baseUrl: process.env.CGPEY_BASE_URL || "https://verify.cgpey.com",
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

