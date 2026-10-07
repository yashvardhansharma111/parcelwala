/**
 * Environment Variable Loader
 * Loads .env and provides a centralized ENV object
 */

import dotenv from "dotenv";
dotenv.config();

export const ENV = {
  NODE_ENV: process.env.NODE_ENV || "development",
  PORT: process.env.PORT ? parseInt(process.env.PORT, 10) : 8080,

  // Firebase
  FIREBASE_PROJECT_ID: process.env.FIREBASE_PROJECT_ID || "",
  FIREBASE_CLIENT_EMAIL: process.env.FIREBASE_CLIENT_EMAIL || "",
  FIREBASE_PRIVATE_KEY: process.env.FIREBASE_PRIVATE_KEY || "",

  // Renflair SMS
  RENFLAIR_API_KEY: process.env.RENFLAIR_API_KEY || "",
  RENFLAIR_API_URL: process.env.RENFLAIR_API_URL || "https://sms.renflair.in/V1.php",
  // OTP Development Mode: Set to "true" to log OTPs to console instead of sending real SMS
  // Set to "false" or leave empty to send real SMS (requires RENFLAIR_API_KEY)
  OTP_DEV_MODE: process.env.OTP_DEV_MODE || "",

  // JWT
  JWT_SECRET: process.env.JWT_SECRET || "",
  JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET || "",
  ACCESS_TOKEN_EXPIRY: process.env.ACCESS_TOKEN_EXPIRY || "15m",
  REFRESH_TOKEN_EXPIRY: process.env.REFRESH_TOKEN_EXPIRY || "7d",

  // Admin
  ADMIN_PHONE_NUMBER: process.env.ADMIN_PHONE_NUMBER || "+918462044151",

  // PayU Payment Gateway
  PAYU_KEY: process.env.PAYU_KEY || "",
  PAYU_SALT: process.env.PAYU_SALT || "",
  // Production: https://secure.payu.in/_payment  |  Test: https://test.payu.in/_payment
  PAYU_BASE_URL: process.env.PAYU_BASE_URL || "https://secure.payu.in/_payment",
  // Public backend base URL — used to build the payu-checkout and callback URLs
  BACKEND_URL: process.env.BACKEND_URL || "",

  // Cgpey KYC Verification
  CGPEY_MERCHANT_ID: process.env.CGPEY_MERCHANT_ID || "",
  CGPEY_API_KEY: process.env.CGPEY_API_KEY || "",
  CGPEY_SECRET_KEY: process.env.CGPEY_SECRET_KEY || "",

  // OneSignal Push Notifications
  ONESIGNAL_APP_ID: process.env.ONESIGNAL_APP_ID || "c7f1124b-786d-475c-b94c-1c62ed315197",
  ONESIGNAL_REST_API_KEY: process.env.ONESIGNAL_REST_API_KEY || "",

  // Google Places / Geocoding (server key — enable Places API + Geocoding API)
  GOOGLE_MAPS_API_KEY:
    process.env.GOOGLE_MAPS_API_KEY ||
    process.env.EXPO_PUBLIC_GOOGLE_MAPS_API_KEY ||
    "",
};

// Log environment variable status (without exposing sensitive values)
console.log(`✅ Environment loaded for: ${ENV.NODE_ENV}`);
console.log(`🔐 PayU KEY configured: ${ENV.PAYU_KEY ? "Yes" : "No"}`);
console.log(`🔐 PayU SALT configured: ${ENV.PAYU_SALT ? "Yes" : "No"}`);
console.log(`🌐 PayU BASE URL: ${ENV.PAYU_BASE_URL}`);
console.log(`🌐 Backend URL: ${ENV.BACKEND_URL || "(not set — will use request host)"}`);
console.log(`📱 Renflair API Key configured: ${ENV.RENFLAIR_API_KEY ? "Yes" : "No"}`);
console.log(
  `🗺️ Google Places key configured: ${ENV.GOOGLE_MAPS_API_KEY ? "Yes" : "No (using Photon fallback)"}`
);
console.log(`🪪 Cgpey KYC configured: ${ENV.CGPEY_API_KEY ? "Yes" : "No"}`);

