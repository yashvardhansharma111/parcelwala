/**
 * Image storage on Cloudflare R2.
 *
 * R2 speaks the S3 API, so this uses the AWS SDK pointed at an R2 endpoint.
 * Chosen over Firebase Storage mainly because R2 charges nothing for egress —
 * KYC photos and PODs are read far more often than written.
 *
 * Required env (see .env.example):
 *   R2_ACCOUNT_ID         Cloudflare account id
 *   R2_ACCESS_KEY_ID      R2 API token key id
 *   R2_SECRET_ACCESS_KEY  R2 API token secret
 *   R2_BUCKET             bucket name, e.g. parcelwalah
 *   R2_PUBLIC_URL         public base URL for reads (r2.dev or custom domain)
 */

import { S3Client, PutObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { createError } from "../utils/errorHandler";

const ACCOUNT_ID = process.env.R2_ACCOUNT_ID || "";
const ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID || "";
const SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY || "";
/** Both spellings accepted — Cloudflare's own UI calls it "bucket name". */
const BUCKET = process.env.R2_BUCKET || process.env.R2_BUCKET_NAME || "";
/** No trailing slash — object keys are appended directly. */
const PUBLIC_URL = (process.env.R2_PUBLIC_URL || "").replace(/\/+$/, "");

export const isR2Configured = (): boolean =>
  !!(ACCOUNT_ID && ACCESS_KEY_ID && SECRET_ACCESS_KEY && BUCKET && PUBLIC_URL);

let client: S3Client | null = null;

const getClient = (): S3Client => {
  if (!isR2Configured()) {
    throw createError(
      "Image storage is not configured. Set the R2_* variables in the backend .env.",
      503
    );
  }
  if (!client) {
    client = new S3Client({
      // R2 ignores the region but the SDK insists on one.
      region: "auto",
      endpoint: `https://${ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: ACCESS_KEY_ID,
        secretAccessKey: SECRET_ACCESS_KEY,
      },
    });
  }
  return client;
};

const EXT_BY_MIME: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/heic": "heic",
};

/** Guard against a client sending a 20 MB "photo" and filling the bucket. */
const MAX_BYTES = 8 * 1024 * 1024;

/**
 * Store a base64 image and return its public URL.
 *
 * `keyPrefix` becomes the folder, e.g. "rider-kyc/<riderId>".
 */
export const uploadImage = async (
  keyPrefix: string,
  name: string,
  imageBase64: string,
  mimeType: string = "image/jpeg"
): Promise<string> => {
  if (!imageBase64) throw createError("No image data provided", 400);

  // Accept both raw base64 and full data URLs.
  const cleaned = imageBase64.replace(/^data:[^;]+;base64,/, "");
  const buffer = Buffer.from(cleaned, "base64");

  if (buffer.length === 0) throw createError("Image data is empty or invalid", 400);
  if (buffer.length > MAX_BYTES) {
    throw createError(
      `Image is too large (${Math.round(buffer.length / 1024 / 1024)}MB). Max 8MB.`,
      400
    );
  }

  const ext = EXT_BY_MIME[mimeType.toLowerCase()] || "jpg";
  const key = `${keyPrefix.replace(/^\/+|\/+$/g, "")}/${name}-${Date.now()}.${ext}`;

  await getClient().send(
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: key,
      Body: buffer,
      ContentType: mimeType,
      // Long cache: object keys are timestamped, so a URL never changes content.
      CacheControl: "public, max-age=31536000, immutable",
    })
  );

  return `${PUBLIC_URL}/${key}`;
};

/** Remove an object given the URL returned by uploadImage. */
export const deleteImage = async (url: string): Promise<void> => {
  if (!isR2Configured() || !url.startsWith(PUBLIC_URL)) return;
  const key = url.slice(PUBLIC_URL.length + 1);
  if (!key) return;
  try {
    await getClient().send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }));
  } catch {
    // Deletion is best-effort — a leftover object is cheaper than a failed request.
  }
};
