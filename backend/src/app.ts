/**
 * Express App Setup
 * Configure Express application with middleware and routes
 */

// ✅ Load environment first
import "./config/env";

// ✅ Then import Firebase (depends on env)
import "./config/firebase";

import express, { Express } from "express";
import cors from "cors";
import bodyParser from "body-parser";
import { errorHandler } from "./utils/errorHandler";
import authRoutes from "./routes/authRoutes";
import userRoutes from "./routes/userRoutes";
import adminRoutes from "./routes/adminRoutes";
import bookingRoutes from "./routes/bookingRoutes";
import mapRoutes from "./routes/mapRoutes";
import paymentRoutes from "./routes/paymentRoutes";
import analyticsRoutes from "./routes/analyticsRoutes";
import couponRoutes from "./routes/couponRoutes";
import riderRoutes from "./routes/riderRoutes";
import partnerRoutes from "./routes/partnerRoutes";
import citiesRoutes from "./routes/citiesRoutes";

const app: Express = express();

// Middleware - CORS configuration for mobile apps
app.use(
  cors({
    origin: true, // Allow all origins (for development)
    credentials: false, // Set to false when using origin: "*" or origin: true
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "ngrok-skip-browser-warning"],
    exposedHeaders: ["Content-Type"],
  })
);

// Handle preflight requests
app.options("*", cors());

/**
 * Body limits.
 *
 * bodyParser.json() defaults to 100kb, which is far below any real photo: a
 * camera selfie base64-encodes to several hundred kB at least, so uploads were
 * rejected with "request entity too large" before the handler ran — and well
 * before R2 was involved, which made it look like a storage problem.
 *
 * Image routes get a limit sized to the 8MB cap in storageService plus base64's
 * ~33% overhead. Everything else stays small deliberately: a large global limit
 * would let any endpoint accept multi-megabyte bodies.
 *
 * These are mounted BEFORE the global parser because body-parser marks a request
 * as parsed and later instances skip it — so the first one to match wins.
 */
/** KYC document uploads and proof-of-delivery signatures — the only base64 routes. */
const isImageUpload = (path: string) => /\/kyc\/upload$|\/pod$/.test(path);

const largeJson = bodyParser.json({ limit: "12mb" });
app.use((req, res, next) =>
  isImageUpload(req.path) ? largeJson(req, res, next) : next()
);

app.use(bodyParser.json({ limit: "1mb" }));
app.use(bodyParser.urlencoded({ extended: true, limit: "1mb" }));

// Health check
app.get("/health", async (req, res) => {
  // Best-effort dispatch timeout sweep (non-blocking for response)
  try {
    const { checkOfferTimeouts } = await import("./services/dispatchService");
    checkOfferTimeouts().catch(() => {});
  } catch {
    /* ignore */
  }
  res.status(200).json({
    success: true,
    message: "Server is running",
    timestamp: new Date().toISOString(),
  });
});

// Routes
app.use("/auth", authRoutes);
app.use("/user", userRoutes);
app.use("/admin", adminRoutes);
app.use("/bookings", bookingRoutes);
app.use("/rider", riderRoutes);
app.use("/partner", partnerRoutes);
app.use("/map", mapRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/analytics", analyticsRoutes);
app.use("/coupons", couponRoutes);
app.use("/api/cities", citiesRoutes);

// Public DigiLocker OAuth callback — called by cgpey after Aadhaar auth
app.get("/kyc/digilocker-callback", async (req, res, next) => {
  const { digilockerCallback } = await import("./controllers/riderController");
  return digilockerCallback(req, res, next);
});

// 404 fallback
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: { message: "Route not found" },
  });
});

// Global error handler
app.use(errorHandler);

export default app;
