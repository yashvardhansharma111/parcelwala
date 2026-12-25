/**
 * Notification Service
 * Handles push notifications using OneSignal (Free & Easy)
 */

import axios from "axios";
import * as admin from "firebase-admin";
import { db } from "../config/firebase";
import { createError } from "../utils/errorHandler";
import { BookingStatus } from "./bookingService";
import { AppCreds } from "../config/creds";

interface NotificationData {
  title: string;
  body: string;
  data?: any;
}

/**
 * OneSignal API endpoints
 */
const ONESIGNAL_API_URL = "https://onesignal.com/api/v1/notifications";
const ONESIGNAL_PLAYERS_API_URL = "https://onesignal.com/api/v1/players";

const onesignalKeyAuth = (): string => {
  const key = AppCreds.onesignal.restApiKey || "";
  return key.startsWith("os_v2_") ? `Key ${key}` : `Basic ${key}`;
};

/**
 * One person, one device record.
 *
 * OneSignal keeps every install. Logging in again does not retire the previous
 * subscription, so a later send that targets the person (not one subscription)
 * is delivered once per leftover install. Drop every subscription except the
 * one the app just registered.
 */
export const dropStaleSubscriptions = async (
  userId: string,
  keepSubscriptionId: string
): Promise<void> => {
  const appId = AppCreds.onesignal.appId;
  const key = AppCreds.onesignal.restApiKey;
  if (!appId || !key || !keepSubscriptionId) return;

  let subscriptions: Array<{ id?: string }> = [];
  try {
    const res = await axios.get(
      `https://api.onesignal.com/apps/${appId}/users/by/external_id/${encodeURIComponent(userId)}`,
      { headers: { Authorization: onesignalKeyAuth() }, timeout: 10000 }
    );
    subscriptions = res.data?.subscriptions || [];
  } catch (e: any) {
    if (e?.response?.status !== 404) {
      console.warn(`[OneSignal] could not list subscriptions for ${userId}: ${e.message}`);
    }
    return;
  }

  for (const sub of subscriptions) {
    if (!sub.id || sub.id === keepSubscriptionId) continue;
    try {
      await axios.delete(
        `https://api.onesignal.com/apps/${appId}/subscriptions/${sub.id}`,
        { headers: { Authorization: onesignalKeyAuth() }, timeout: 10000 }
      );
    } catch (e: any) {
      if (e?.response?.status !== 404) {
        console.warn(`[OneSignal] could not delete stale subscription: ${e.message}`);
      }
    }
  }
};

/** A token OneSignal has already rejected should not stay on a user document. */
const forgetInvalidPlayerIds = async (playerIds: string[]): Promise<void> => {
  const unique = [...new Set(playerIds.filter(Boolean))];
  if (unique.length === 0) return;
  for (const playerId of unique) {
    try {
      const snap = await db
        .collection("users")
        .where("oneSignalPlayerId", "==", playerId)
        .get();
      for (const doc of snap.docs) {
        await doc.ref.update({
          oneSignalPlayerId: admin.firestore.FieldValue.delete(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      }
    } catch (e: any) {
      console.warn(`[OneSignal] could not clear invalid player: ${e.message}`);
    }
  }
};

/**
 * Create or update OneSignal player with external user ID
 * This registers the user in OneSignal so we can send notifications
 * 
 * IMPORTANT: OneSignal requires users to be registered before sending notifications
 * We'll create a "placeholder" player with just the external user ID
 * The actual push token will be registered when the OneSignal SDK is used
 */
const createOrUpdateOneSignalPlayer = async (
  userId: string,
  pushToken: string,
  platform: "ios" | "android" = "android"
): Promise<void> => {
  try {
    if (!AppCreds.onesignal.appId || !AppCreds.onesignal.restApiKey) {
      console.warn("OneSignal credentials not configured, skipping player registration");
      return;
    }

    // Check if this is an Expo Push Token
    const isExpoToken = pushToken.startsWith("ExponentPushToken[");
    
    if (isExpoToken) {
      // An Expo token is not an OneSignal subscription. Posting a player with
      // only an external user id creates another dead subscription, which is
      // how one send turned into two or three deliveries.
      console.log(
        `[OneSignal] Skipping player create for Expo token on ${userId}`
      );
    } else {
      // This might be a native FCM token or OneSignal Player ID
      console.log(`📝 Registering native token/Player ID for user ${userId}`);
      
      // If this is a OneSignal Player ID (UUID format), update the player to set external_user_id
      const isOneSignalPlayerId = pushToken.length === 36 && pushToken.includes("-");
      
      if (isOneSignalPlayerId) {
        console.log(`📝 Updating OneSignal player ${pushToken.substring(0, 8)}... with external_user_id: ${userId}`);
        
        try {
          // Update the existing player to set external_user_id
          // This allows us to send notifications even if player is not subscribed
          const updateData: any = {
            app_id: AppCreds.onesignal.appId,
            external_user_id: userId, // Set Firebase UID as external user ID
          };

          const response = await axios.put(
            `${ONESIGNAL_PLAYERS_API_URL}/${pushToken}`,
            updateData,
            {
              headers: {
                "Content-Type": "application/json",
                Authorization: `Basic ${AppCreds.onesignal.restApiKey}`,
              },
              timeout: 10000,
            }
          );

          if (response.data.success !== false) {
            console.log(`✅ OneSignal player updated with external_user_id for user ${userId}`);
          } else {
            console.warn(`⚠️ OneSignal player update returned:`, response.data);
          }
        } catch (updateError: any) {
          // If player doesn't exist or update fails, try to create it
          if (updateError.response?.status === 404 || updateError.response?.status === 400) {
            console.log(`📝 Player might not exist, attempting to create with external_user_id...`);
            try {
              const playerData: any = {
                app_id: AppCreds.onesignal.appId,
                id: pushToken, // Use the Player ID as the player ID
                external_user_id: userId,
                device_type: platform === "ios" ? 0 : 1,
              };

              const createResponse = await axios.post(
                ONESIGNAL_PLAYERS_API_URL,
                playerData,
                {
                  headers: {
                    "Content-Type": "application/json",
                    Authorization: `Basic ${AppCreds.onesignal.restApiKey}`,
                  },
                  timeout: 10000,
                }
              );

              if (createResponse.data.id) {
                console.log(`✅ OneSignal player created/updated with external_user_id for user ${userId}`);
              }
            } catch (createError: any) {
              console.log(`⚠️ Could not create/update player, but external_user_id will work for notifications:`, createError.message);
            }
          } else {
            console.error("Error updating OneSignal player:", updateError.response?.data || updateError.message);
          }
        }
      } else {
        // Not a OneSignal subscription id. Creating a player here with only an
        // external user id used to add a new dead subscription on every login,
        // and those piled up until one send arrived once per leftover.
        console.log(
          `[OneSignal] Skipping extra player create for ${userId} — waiting for a real subscription id`
        );
      }
    }
    
  } catch (error: any) {
    console.error("Error in createOrUpdateOneSignalPlayer:", error);
    // Don't throw - this is not critical, notifications might still work
  }
};

/**
 * Save push token for user (can be OneSignal Player ID or Expo Push Token)
 * We'll use external user IDs with OneSignal, so we just need to store the user ID
 */
export const saveFCMToken = async (
  userId: string,
  token: string
): Promise<void> => {
  try {
    // Validate token format
    if (!token || typeof token !== "string" || token.length < 10) {
      throw createError("Invalid token format", 400);
    }

    console.log(`📝 Saving push token for user ${userId}:`, {
      tokenPrefix: token.substring(0, 20) + "...",
      tokenLength: token.length,
    });

    // Store token in Firestore
    // OneSignal Player IDs are UUIDs (36 chars), Expo tokens are longer
    const isOneSignalPlayerId = token.length === 36 && token.includes("-");
    
    const updateData: any = {
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };
    
    if (isOneSignalPlayerId) {
      // Store as oneSignalPlayerId (preferred for OneSignal SDK)
      updateData.oneSignalPlayerId = token;
      console.log(`[OneSignal] Storing as oneSignalPlayerId: ${token.substring(0, 8)}...`);
    } else {
      // Store as pushToken (fallback for Expo tokens or other formats)
      updateData.pushToken = token;
      console.log(`[OneSignal] Storing as pushToken: ${token.substring(0, 20)}...`);
    }
    
    await db.collection("users").doc(userId).update(updateData);

    // The same install must not stay attached to a previous account.
    if (isOneSignalPlayerId) {
      const others = await db
        .collection("users")
        .where("oneSignalPlayerId", "==", token)
        .get();
      for (const doc of others.docs) {
        if (doc.id === userId) continue;
        await doc.ref.update({
          oneSignalPlayerId: admin.firestore.FieldValue.delete(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      }
      await dropStaleSubscriptions(userId, token);
    }

    console.log(`✅ Push token saved for user: ${userId}`);

    // Try to register with OneSignal (non-blocking)
    await createOrUpdateOneSignalPlayer(userId, token);
  } catch (error: any) {
    console.error("Error saving push token:", error);
    throw createError("Failed to save push token", 500);
  }
};

/**
 * Get user's OneSignal Player ID from Firestore
 */
const getUserOneSignalPlayerId = async (userId: string): Promise<string | null> => {
  try {
    const userDoc = await db.collection("users").doc(userId).get();
    if (!userDoc.exists) {
      return null;
    }
    const userData = userDoc.data();
    // Check for oneSignalPlayerId (from SDK) or pushToken (fallback)
    return userData?.oneSignalPlayerId || userData?.pushToken || null;
  } catch (error) {
    console.error("Error getting OneSignal Player ID:", error);
    return null;
  }
};

/**
 * Send notification via OneSignal using Player IDs or external user IDs
 */
const sendOneSignalNotification = async (
  playerIdsOrExternalIds: string[],
  notification: NotificationData,
  useExternalIds: boolean = false
): Promise<{ sent: number; failed: number }> => {
  try {
    if (!AppCreds.onesignal.appId || !AppCreds.onesignal.restApiKey) {
      throw createError("OneSignal credentials not configured", 500);
    }

    const uniqueTargets = [...new Set(playerIdsOrExternalIds.filter(Boolean))];
    if (uniqueTargets.length === 0) {
      return { sent: 0, failed: 0 };
    }
    playerIdsOrExternalIds = uniqueTargets;

    const message: any = {
      app_id: AppCreds.onesignal.appId,
      headings: { en: notification.title || "Notification" },
      contents: { en: notification.body || "" },
      data: {
        ...(notification.data || {}),
        title: notification.title,
        body: notification.body,
      },
      priority: 10, // High priority
    };

    // Use Player IDs if available, otherwise fall back to external user IDs
    if (useExternalIds) {
      message.include_external_user_ids = playerIdsOrExternalIds;
    } else {
      message.include_player_ids = playerIdsOrExternalIds;
    }

    // Only add android_channel_id if it exists in OneSignal
    // For now, we'll let OneSignal use the default channel
    // If you create a custom channel in OneSignal dashboard, add it here:
    // message.android_channel_id = "your-channel-id";

    console.log(`📤 Sending OneSignal notification to ${playerIdsOrExternalIds.length} users:`, {
      title: notification.title,
      body: notification.body,
      method: useExternalIds ? "external_user_ids" : "player_ids",
    });

    const response = await axios.post(
      ONESIGNAL_API_URL,
      message,
      {
        headers: {
          "Content-Type": "application/json",
          Authorization: `Basic ${AppCreds.onesignal.restApiKey}`,
        },
        timeout: 10000,
      }
    );

    const invalidPlayers: string[] = []
      .concat(response.data.invalid_player_ids || [])
      .concat(response.data.errors?.invalid_player_ids || []);
    if (invalidPlayers.length > 0) {
      forgetInvalidPlayerIds(invalidPlayers).catch(() => {});
    }

    // Check for warnings about unsubscribed users
    if (response.data.warnings?.invalid_external_user_ids) {
      const unsubscribedUsers = response.data.warnings.invalid_external_user_ids;
      console.log(`ℹ️  Some users are unsubscribed: ${unsubscribedUsers} - this is expected if permissions not granted`);
      // Continue to check errors below
    }

    // Check response for errors
    if (response.data.errors && response.data.errors.length > 0) {
      const errorMessages = response.data.errors.map((e: any) => typeof e === 'string' ? e : e.message || JSON.stringify(e));
      
      // Check if error is "not subscribed" - this is recoverable
      const hasNotSubscribedError = errorMessages.some((msg: string) => 
        msg.toLowerCase().includes("not subscribed") ||
        msg.toLowerCase().includes("unsubscribed")
      );
      
      if (hasNotSubscribedError) {
        // This is expected - user hasn't granted permissions or SDK hasn't initialized
        // Don't log as error, just as info
        console.log(`ℹ️  Players are not subscribed - user may need to grant notification permissions in app`);
        // If we have a successful response ID, count as sent (OneSignal accepted the request)
        // Only count unsubscribed users as failed if we can determine the count
        if (response.data.id) {
          // OneSignal accepted the request, so notifications were queued/sent
          // Unsubscribed users won't receive it, but the request was successful
          const unsubscribedCount = response.data.warnings?.invalid_external_user_ids?.length || 0;
          const sent = playerIdsOrExternalIds.length - unsubscribedCount;
          return { sent, failed: unsubscribedCount };
        }
        // If no ID, the entire request failed
        return { sent: 0, failed: playerIdsOrExternalIds.length };
      }
      
      // For other errors, log as error
      console.error("❌ OneSignal API Errors:", errorMessages);
      // Log full response for debugging (but not for unsubscribed errors)
      console.error("📋 Full OneSignal Response:", JSON.stringify(response.data, null, 2));
      return { sent: 0, failed: playerIdsOrExternalIds.length };
    }

    // If we have a successful response ID, the notification was accepted by OneSignal
    if (response.data.id) {
      console.log("✅ OneSignal notification sent successfully:", response.data.id);
      console.log("📊 Response:", {
        id: response.data.id,
        recipients: response.data.recipients,
        errors: response.data.errors,
        warnings: response.data.warnings,
      });
      
      // OneSignal successfully accepted the notification request
      // When OneSignal returns an ID, it means the notification was queued/sent successfully
      // The key insight: If OneSignal accepted the request (returned an ID), the notification
      // was sent to all valid subscribers. Warnings about invalid IDs are informational only.
      
      // Priority 1: Use recipients count if available (most accurate)
      if (response.data.recipients !== undefined && response.data.recipients !== null) {
        const recipients = typeof response.data.recipients === 'number' 
          ? response.data.recipients 
          : parseInt(String(response.data.recipients), 10) || 0;
        const sent = Math.max(0, Math.min(recipients, playerIdsOrExternalIds.length));
        const failed = Math.max(0, playerIdsOrExternalIds.length - sent);
        console.log(`ℹ️  OneSignal reported ${recipients} recipients out of ${playerIdsOrExternalIds.length} users`);
        return { sent, failed };
      }
      
      // Priority 2: If no recipients count, assume all were sent
      // Key insight: If OneSignal returned an ID, it means the notification request was accepted
      // Warnings about invalid IDs are informational only - they don't mean the notification failed
      // The notification was queued/sent to all valid subscribers
      // Only actual errors (in the errors array) should be counted as failures
      console.log(`ℹ️  OneSignal accepted notification request - counting all ${playerIdsOrExternalIds.length} as sent`);
      console.log(`ℹ️  Note: Warnings about invalid IDs are informational only and don't indicate failure`);
      return { sent: playerIdsOrExternalIds.length, failed: 0 };
    }

    // No ID means the request wasn't accepted
    return { sent: 0, failed: playerIdsOrExternalIds.length };
  } catch (error: any) {
    console.error("❌ Error sending OneSignal notification:", error);
    if (error.response?.data) {
      console.error("OneSignal API Error Response:", JSON.stringify(error.response.data, null, 2));
    } else {
      console.error("Error details:", error.message);
    }
    throw createError(`Failed to send notification: ${error.message || "Unknown error"}`, 500);
  }
};

/**
 * Send notification to specific user
 * Tries Player ID first, falls back to external user ID
 */
export const sendNotificationToUser = async (
  userId: string,
  notification: NotificationData
): Promise<void> => {
  try {
    const playerId = await getUserOneSignalPlayerId(userId);

    if (playerId) {
      try {
        // Send via Player ID. If this doesn't throw, OneSignal accepted the request —
        // do NOT also send via external user ID or the customer gets a duplicate.
        await sendOneSignalNotification([playerId], notification, false);
        console.log(`[sendNotificationToUser] ✅ sent to ${userId} via Player ID`);
        return;
      } catch (playerIdError: any) {
        console.log(`[sendNotificationToUser] Player ID send failed, falling back: ${playerIdError.message}`);
      }
    }

    // Only reached when: no Player ID stored, or Player ID call threw an exception.
    await sendOneSignalNotification([userId], notification, true);
    console.log(`[sendNotificationToUser] ✅ sent to ${userId} via external user ID`);
  } catch (error: any) {
    console.error("[sendNotificationToUser] failed (non-critical):", error.message);
  }
};

/**
 * Broadcast notification to all users with OneSignal Player IDs
 */
/**
 * Broadcast notification to all users
 * Uses Player IDs when available, falls back to external user IDs
 */
export const broadcastNotification = async (
  notification: NotificationData
): Promise<{ sent: number; failed: number; total: number }> => {
  try {
    // Get all users
    const usersSnapshot = await db.collection("users").get();

    console.log(`[broadcastNotification] Found ${usersSnapshot.size} users`);

    if (usersSnapshot.empty) {
      console.warn("[broadcastNotification] No users found.");
      return { sent: 0, failed: 0, total: 0 };
    }

    // Separate users with Player IDs and those without
    const playerIds: string[] = [];
    const externalUserIds: string[] = [];

    usersSnapshot.docs.forEach((doc) => {
      const userData = doc.data();
      
      // Check for OneSignal Player ID (UUID format: 36 chars with dashes)
      // Priority: oneSignalPlayerId first, then check if pushToken is a Player ID
      let playerId: string | null = null;
      
      if (userData?.oneSignalPlayerId) {
        // Check if it's a valid UUID format (36 chars with dashes)
        const isPlayerId = userData.oneSignalPlayerId.length === 36 && userData.oneSignalPlayerId.includes("-");
        if (isPlayerId) {
          playerId = userData.oneSignalPlayerId;
        }
      }
      
      // If no oneSignalPlayerId, check if pushToken is a Player ID
      if (!playerId && userData?.pushToken) {
        const isPlayerId = userData.pushToken.length === 36 && userData.pushToken.includes("-");
        if (isPlayerId) {
          playerId = userData.pushToken;
        }
      }
      
      if (playerId) {
        // Valid OneSignal Player ID found
        playerIds.push(playerId);
      } else {
        // No Player ID available, use external user ID (Firebase UID)
        externalUserIds.push(doc.id);
      }
    });

    // One device, one copy.
    //
    // A player id belongs to an install, not to an account, so the same id can
    // sit on two user docs — someone who signed in again under a new number, a
    // test account on a real phone. Each doc was pushed separately, so those
    // phones got every broadcast twice. Deduping here fixes it for the data we
    // have now and for the data we will have later, which a one-off cleanup of
    // the two current rows would not.
    const uniquePlayerIds = [...new Set(playerIds)];
    const uniqueExternalIds = [...new Set(externalUserIds)];

    const droppedPlayers = playerIds.length - uniquePlayerIds.length;
    const droppedExternals = externalUserIds.length - uniqueExternalIds.length;
    if (droppedPlayers > 0 || droppedExternals > 0) {
      console.log(
        `[broadcastNotification] 🔁 Skipped ${droppedPlayers + droppedExternals} duplicate target(s) — ` +
          `${droppedPlayers} repeated player id(s), ${droppedExternals} repeated external id(s)`
      );
    }

    playerIds.length = 0;
    playerIds.push(...uniquePlayerIds);
    externalUserIds.length = 0;
    externalUserIds.push(...uniqueExternalIds);

    console.log(`[broadcastNotification] 📊 User breakdown: ${playerIds.length} devices with Player IDs, ${externalUserIds.length} users with external IDs (total: ${usersSnapshot.size})`);

    let totalSent = 0;
    let totalFailed = 0;
    const batchSize = 2000;

    // Send to users with Player IDs first (more reliable)
    if (playerIds.length > 0) {
      const totalBatches = Math.ceil(playerIds.length / batchSize);
      console.log(`[broadcastNotification] 📤 Sending to ${playerIds.length} users with Player IDs (${totalBatches} batch${totalBatches > 1 ? 'es' : ''})`);
      
      for (let i = 0; i < playerIds.length; i += batchSize) {
        const batch = playerIds.slice(i, i + batchSize);
        const batchNum = Math.floor(i / batchSize) + 1;
        try {
          console.log(`[broadcastNotification] 📤 Sending batch ${batchNum}/${totalBatches} (Player IDs): ${batch.length} users`);
          const result = await sendOneSignalNotification(batch, notification, false);
          totalSent += result.sent;
          totalFailed += result.failed;
          console.log(`[broadcastNotification] ✅ Batch ${batchNum} (Player IDs): ${result.sent} sent, ${result.failed} failed`);
        } catch (error: any) {
          console.error(`[broadcastNotification] ❌ Error sending Player ID batch ${batchNum}:`, error.message || error);
          totalFailed += batch.length;
        }
      }
    } else {
      console.log(`[broadcastNotification] ⚠️  No users with Player IDs found`);
    }

    // Send to users with external IDs (fallback)
    if (externalUserIds.length > 0) {
      const totalBatches = Math.ceil(externalUserIds.length / batchSize);
      console.log(`[broadcastNotification] 📤 Sending to ${externalUserIds.length} users with external IDs (${totalBatches} batch${totalBatches > 1 ? 'es' : ''})`);
      
      for (let i = 0; i < externalUserIds.length; i += batchSize) {
        const batch = externalUserIds.slice(i, i + batchSize);
        const batchNum = Math.floor(i / batchSize) + 1;
        try {
          console.log(`[broadcastNotification] 📤 Sending batch ${batchNum}/${totalBatches} (External IDs): ${batch.length} users`);
          const result = await sendOneSignalNotification(batch, notification, true);
          totalSent += result.sent;
          totalFailed += result.failed;
          console.log(`[broadcastNotification] ✅ Batch ${batchNum} (External IDs): ${result.sent} sent, ${result.failed} failed`);
        } catch (error: any) {
          console.error(`[broadcastNotification] ❌ Error sending External ID batch ${batchNum}:`, error.message || error);
          totalFailed += batch.length;
        }
      }
    } else {
      console.log(`[broadcastNotification] ⚠️  No users with external IDs found`);
    }

    console.log(`[broadcastNotification] 📊 Final result: ${totalSent} sent, ${totalFailed} failed, ${usersSnapshot.size} total users`);

    return { sent: totalSent, failed: totalFailed, total: usersSnapshot.size };
  } catch (error: any) {
    console.error("Error broadcasting notification:", error);
    throw createError("Failed to broadcast notification", 500);
  }
};

/**
 * Send booking status change notification
 */
export const sendBookingStatusNotification = async (
  userId: string,
  bookingId: string,
  trackingNumber: string | undefined,
  oldStatus: BookingStatus,
  newStatus: BookingStatus
): Promise<void> => {
  try {
    console.log(`[sendBookingStatusNotification] 📬 Starting notification for booking status change:`, {
      userId,
      bookingId,
      trackingNumber,
      oldStatus,
      newStatus,
    });
    
    const statusMessages: Record<BookingStatus, { title: string; body: string }> = {
      PendingPayment: {
        title: "Booking Created",
        body: `Your booking ${trackingNumber || bookingId} has been created and is pending payment.`,
      },
      Created: {
        title: "Booking Confirmed",
        body: `Your booking ${trackingNumber || bookingId} has been confirmed and is ready for pickup.`,
      },
      Picked: {
        title: "Parcel Picked Up",
        body: `Your parcel ${trackingNumber || bookingId} has been picked up and is on its way.`,
      },
      Shipped: {
        title: "Parcel In Transit",
        body: `Your parcel ${trackingNumber || bookingId} is now in transit to the destination.`,
      },
      Delivered: {
        title: "Parcel Delivered",
        body: `Your parcel ${trackingNumber || bookingId} has been delivered successfully!`,
      },
      DeliveryFailed: {
        title: "Delivery Failed",
        body: `Your parcel ${trackingNumber || bookingId} could not be delivered. We will attempt a return.`,
      },
      ReturnInProgress: {
        title: "Return In Progress",
        body: `Your parcel ${trackingNumber || bookingId} is being returned to the sender.`,
      },
      Returned: {
        title: "Parcel Returned",
        body: `Your parcel ${trackingNumber || bookingId} has been returned.`,
      },
      Cancelled: {
        title: "Booking Cancelled",
        body: `Your booking ${trackingNumber || bookingId} has been cancelled.`,
      },
    };

    const message = statusMessages[newStatus];
    if (!message) {
      console.warn(`[sendBookingStatusNotification] ⚠️  No notification message for status: ${newStatus}`);
      return;
    }

    console.log(`[sendBookingStatusNotification] 📝 Notification message prepared:`, {
      title: message.title,
      body: message.body,
    });

    await sendNotificationToUser(userId, {
      title: message.title,
      body: message.body,
      data: {
        type: "booking_status_update",
        bookingId,
        trackingNumber,
        oldStatus,
        newStatus,
      },
    });
    
    console.log(`[sendBookingStatusNotification] ✅ Notification request completed for user ${userId}, booking ${bookingId}`);
  } catch (error: any) {
    // Don't throw error - notification failure shouldn't break booking flow
    console.error(`[sendBookingStatusNotification] ❌ Error sending booking status notification for user ${userId}, booking ${bookingId}:`, error);
  }
};

/**
 * Send payment status notification
 */
export const sendPaymentStatusNotification = async (
  userId: string,
  bookingId: string,
  paymentStatus: "paid" | "pending"
): Promise<void> => {
  try {
    const statusMessages: Record<"paid" | "pending", { title: string; body: string }> = {
      paid: {
        title: "Payment Received",
        body: `Your payment for booking ${bookingId} has been received successfully.`,
      },
      pending: {
        title: "Payment Pending",
        body: `Your payment for booking ${bookingId} is still pending. Please complete the payment.`,
      },
    };

    const message = statusMessages[paymentStatus];
    if (!message) {
      console.warn(`No notification message for payment status: ${paymentStatus}`);
      return;
    }

    await sendNotificationToUser(userId, {
      title: message.title,
      body: message.body,
      data: {
        type: "payment_status_update",
        bookingId,
        paymentStatus,
      },
    });
  } catch (error: any) {
    // Don't throw error - notification failure shouldn't break payment flow
    console.error("Error sending payment status notification:", error);
  }
};

/**
 * Get rider's FCM token from the riders collection
 */
const getRiderFcmToken = async (riderId: string): Promise<string | null> => {
  try {
    const doc = await db.collection("riders").doc(riderId).get();
    return (doc.data()?.fcmToken as string) || null;
  } catch {
    return null;
  }
};

// Android notification channels are immutable once created on a device, so changing
// the alert sound requires a new channel id. Keep this in sync with the rider app's
// notifeeService.ts — both must name the same channel or the sound silently reverts.
const JOB_OFFER_CHANNEL_ID = "job_offers_v3";
// Resolves to android/app/src/main/res/raw/order_alert.* — no file extension here.
const JOB_OFFER_SOUND = "order_alert";

/**
 * Send job offer via Firebase Cloud Messaging (rider app v2+)
 * All data values must be strings for FCM.
 */
const sendJobOfferViaFCM = async (
  fcmToken: string,
  booking: { id: string; trackingNumber?: string; fare?: number; paymentMethod?: string; codAmount?: number; pickup: any; drop: any; parcelDetails?: any },
  distanceKm?: number | null,
  pickupToDropKm?: number | null
): Promise<void> => {
  const distText = distanceKm != null ? ` (${distanceKm.toFixed(1)} km away)` : "";
  // Estimate ETAs at 15 km/h city speed
  const pickupEtaMin = distanceKm != null ? Math.max(1, Math.round(distanceKm * 4)) : null;
  const dropEtaMin = pickupToDropKm != null ? Math.max(1, Math.round(pickupToDropKm * 4)) : null;
  const fareText = booking.fare != null ? `₹${booking.fare}` : "";
  const routeText = `${booking.pickup?.city || "Pickup"} → ${booking.drop?.city || "Drop"}`;

  // Data-only, deliberately. Adding a `notification` block made Android draw its
  // own banner AND notifee draw the rich card — two notifications, and the first
  // one consumed the channel's alert so the second arrived silently.
  //
  // This is safe now that the rider app registers setBackgroundMessageHandler at
  // its JS entry (index.js). It previously registered inside the router, too late
  // for the headless task, which is why the fallback existed at all.
  await admin.messaging().send({
    token: fcmToken,
    data: {
      type: "job_offer",
      bookingId: booking.id,
      trackingNumber: booking.trackingNumber ?? "",
      fare: String(booking.fare ?? ""),
      paymentMethod: booking.paymentMethod ?? "",
      // Cash the rider will have to collect for the merchant on a portal order.
      // Worth knowing before accepting: it is money they carry and owe back,
      // not part of the fare.
      codAmount: booking.codAmount ? String(booking.codAmount) : "",
      pickupCity: booking.pickup?.city ?? "",
      dropCity: booking.drop?.city ?? "",
      pickupAddress: booking.pickup?.address ?? "",
      dropAddress: booking.drop?.address ?? "",
      distanceKm: distanceKm != null ? String(distanceKm) : "",
      pickupToDropKm: pickupToDropKm != null ? String(pickupToDropKm) : "",
      pickupEtaMin: pickupEtaMin != null ? String(pickupEtaMin) : "",
      dropEtaMin: dropEtaMin != null ? String(dropEtaMin) : "",
      parcelType: booking.parcelDetails?.type ?? "",
      parcelWeight: booking.parcelDetails?.weight != null ? String(booking.parcelDetails.weight) : "",
      parcelNote: booking.parcelDetails?.description ?? "",
      pickupLat: booking.pickup?.lat != null ? String(booking.pickup.lat) : "",
      pickupLon: booking.pickup?.lon != null ? String(booking.pickup.lon) : "",
      dropLat: booking.drop?.lat != null ? String(booking.drop.lat) : "",
      dropLon: booking.drop?.lon != null ? String(booking.drop.lon) : "",
    },
    // Truly data-only. An `android.notification` block here is enough for FCM to
    // render its own notification even with no top-level `notification`, which is
    // what was producing a second card and stealing the channel's alert sound.
    // notifee sets the channel and sound itself when it displays.
    android: {
      priority: "high",
      ttl: 600000,
    },
  });
};

/**
 * Send a job offer push notification to a specific rider.
 * Uses FCM for riders on the new app; falls back to OneSignal for old app versions.
 */
export const sendJobOfferNotification = async (
  riderId: string,
  booking: { id: string; trackingNumber?: string; fare?: number; paymentMethod?: string; codAmount?: number; pickup: any; drop: any; parcelDetails?: any },
  distanceKm?: number | null,
  pickupToDropKm?: number | null
): Promise<void> => {
  try {
    // FCM path — rider app v2+ with google-services.json
    const fcmToken = await getRiderFcmToken(riderId);
    if (fcmToken) {
      await sendJobOfferViaFCM(fcmToken, booking, distanceKm, pickupToDropKm);
      return;
    }

    // OneSignal fallback — riders still on old app build
    const playerId = await getUserOneSignalPlayerId(riderId);
    const distText = distanceKm != null ? ` (${distanceKm.toFixed(1)} km away)` : "";

    const message: any = {
      app_id: AppCreds.onesignal.appId,
      headings: { en: "🚚 New Delivery Job" },
      contents: {
        en: `₹${booking.fare ?? "—"} · ${booking.pickup?.city} → ${booking.drop?.city}${distText}. Tap Accept to grab it!`,
      },
      data: {
        type: "job_offer",
        bookingId: booking.id,
        trackingNumber: booking.trackingNumber,
        fare: booking.fare,
        pickupCity: booking.pickup?.city,
        dropCity: booking.drop?.city,
        pickupAddress: booking.pickup?.address,
        dropAddress: booking.drop?.address,
        distanceKm,
        pickupToDropKm,
      },
      priority: 10,
      android_visibility: 1,
      android_channel_id: "job_offers",
      ttl: 600,
      buttons: [
        { id: "accept_job", text: "✅ Accept" },
        { id: "decline_job", text: "✗ Skip" },
      ],
    };

    if (playerId) {
      message.include_player_ids = [playerId];
    } else {
      message.include_external_user_ids = [riderId];
    }

    await axios.post(ONESIGNAL_API_URL, message, {
      headers: {
        "Content-Type": "application/json",
        Authorization: `Basic ${AppCreds.onesignal.restApiKey}`,
      },
      timeout: 10000,
    });
  } catch (e: any) {
    console.error("[sendJobOfferNotification] failed:", e.message);
  }
};

/**
 * Notify all admin users that no rider accepted a job
 */
export const notifyAdminsNoRider = async (
  bookingId: string,
  trackingNumber?: string
): Promise<void> => {
  try {
    const snapshot = await db.collection("users").where("role", "==", "admin").get();
    const title = "No rider accepted job";
    const body = `Booking ${trackingNumber || bookingId} has no rider. Please assign manually.`;

    for (const doc of snapshot.docs) {
      sendNotificationToUser(doc.id, {
        title,
        body,
        data: {
          type: "no_rider_accepted",
          bookingId,
          trackingNumber,
        },
      }).catch(() => {});
    }
  } catch (error: any) {
    console.error("Error notifying admins (no rider):", error);
  }
};

// ── announcements to riders ──────────────────────────────────────────────────

/**
 * An announcement to a captain, from an operator.
 *
 * Deliberately NOT the data-only shape that job offers use. A job offer is
 * data-only because the rider app draws its own rich card with Accept and
 * Decline, and a `notification` block alongside it made Android draw a second
 * banner that stole the channel's alert. An announcement has no card to draw:
 * the app's handlers only act on `type === "job_offer"` and ignore everything
 * else, so a `notification` block is displayed once by Android and nothing
 * else touches it. That also means this works on the builds riders already
 * have, with no app update.
 *
 * The cost of that choice: Android does not display a notification block while
 * the app is in the foreground, and the rider app's foreground handler ignores
 * anything that is not a job offer. A captain staring at the app right now will
 * not see it until the next build teaches the handler to show announcements.
 */
export const sendAnnouncementToRider = async (
  riderId: string,
  notification: NotificationData
): Promise<boolean> => {
  const title = notification.title || "Parcelwalah";
  const body = notification.body || "";

  const fcmToken = await getRiderFcmToken(riderId);
  if (fcmToken) {
    try {
      await admin.messaging().send({
        token: fcmToken,
        notification: { title, body },
        data: {
          // Named so the app can tell an announcement from an offer. Nothing in
          // the current builds reads it; a future one can.
          type: "announcement",
          ...Object.fromEntries(
            Object.entries(notification.data || {}).map(([k, v]) => [k, String(v)])
          ),
        },
        android: {
          priority: "normal",
          notification: {
            // Must match ANNOUNCEMENT_CHANNEL_ID in the rider app's
            // notifeeService.ts. Not the job offer channel: that one loops a
            // siren because an offer expires in thirty seconds, and "surge this
            // evening" must not sound like one.
            //
            // On a build from before that channel existed, FCM falls back to
            // the id in the rider app's manifest — which IS the job offer
            // channel — so announcements are loud until the next rider build
            // reaches a device. There is no way to override that from here:
            // on Android 8+ the sound belongs to the channel, not the message.
            channelId: "announcements",
            priority: "default",
          },
        },
      });
      return true;
    } catch (e: any) {
      // A token that the device has replaced is the usual reason. Fall through
      // to OneSignal rather than reporting a delivery that did not happen.
      console.log(`[sendAnnouncementToRider] FCM failed for ${riderId}: ${e.message}`);
    }
  }

  // Riders on builds from before FCM was wired up.
  const playerId = await getUserOneSignalPlayerId(riderId);
  if (!playerId) return false;
  try {
    await sendOneSignalNotification([playerId], { title, body, data: notification.data }, false);
    return true;
  } catch (e: any) {
    console.log(`[sendAnnouncementToRider] OneSignal failed for ${riderId}: ${e.message}`);
    return false;
  }
};

/**
 * The same announcement to many captains.
 *
 * Sent one at a time and counted honestly: a rider with no token on file is
 * reported as unreachable rather than quietly folded into "sent". An operator
 * deciding whether to also phone people needs the real number.
 */
export const broadcastToRiders = async (
  riderIds: string[],
  notification: NotificationData
): Promise<{ sent: number; failed: number; total: number }> => {
  const unique = [...new Set(riderIds)];
  let sent = 0;

  // Twenty at a time: enough to be quick, few enough that a large fleet does
  // not open hundreds of sockets at once.
  const size = 20;
  for (let i = 0; i < unique.length; i += size) {
    const batch = unique.slice(i, i + size);
    const results = await Promise.all(
      batch.map((id) => sendAnnouncementToRider(id, notification).catch(() => false))
    );
    sent += results.filter(Boolean).length;
  }

  console.log(
    `[broadcastToRiders] ${sent} of ${unique.length} captains reached ("${notification.title}")`
  );
  return { sent, failed: unique.length - sent, total: unique.length };
};
