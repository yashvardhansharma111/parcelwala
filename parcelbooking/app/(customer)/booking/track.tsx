/**
 * Track Booking Screen
 * Track parcel status
 */

import React, { useEffect, useState } from "react";
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  Linking,
  TextInput,
  Alert,
  Modal,
} from "react-native";
import { useRouter, useLocalSearchParams, useFocusEffect } from "expo-router";
import { useBooking } from "../../../hooks/useBooking";
import { Card } from "../../../components/Card";
import { StatusBadge } from "../../../components/StatusBadge";
import { Header } from "../../../components/Header";
import { Loader } from "../../../components/Loader";
import { EmptyState } from "../../../components/EmptyState";
import { colors } from "../../../theme/colors";
import { formatDateTime } from "../../../utils/formatters";
import { STATUS_TYPES, STATUS_COLORS } from "../../../utils/constants";
import { Feather } from "@expo/vector-icons";
import { BookingStatus } from "../../../utils/types";
import * as bookingService from "../../../services/bookingService";
import { useFocusRefresh } from "../../../hooks/useFocusRefresh";
import { LiveTrackingMap } from "../../../components/LiveTrackingMap";

// ─── Horizontal progress stepper ──────────────────────────────────────────────

/** Canonical rider phase order. A step is done once the job reaches its phase. */
const PHASE_SEQUENCE = [
  "assigned",
  "arrived_pickup",
  "pickup_verified",
  "started",
  "reached_drop",
  "drop_verified",
  "delivered",
] as const;

type Step = { label: string; phase: (typeof PHASE_SEQUENCE)[number] };

/** Short view: a hyperlocal run is minutes long, so the detail is just noise. */
const HYPERLOCAL_STEPS: Step[] = [
  { label: "On the way", phase: "assigned" },
  { label: "Arrived", phase: "arrived_pickup" },
  { label: "Picked Up", phase: "pickup_verified" },
  { label: "Drop", phase: "delivered" },
];

/** Detailed view: an intercity trip runs for hours, so each leg is worth showing. */
const INTERCITY_STEPS: Step[] = [
  { label: "On the way", phase: "assigned" },
  { label: "Arrived", phase: "arrived_pickup" },
  { label: "Started", phase: "started" },
  { label: "Reached", phase: "reached_drop" },
  { label: "Delivered", phase: "delivered" },
];

const stepsFor = (serviceType?: string): Step[] =>
  serviceType === "intercity" ? INTERCITY_STEPS : HYPERLOCAL_STEPS;

/**
 * How far the job has got, as an index into PHASE_SEQUENCE.
 *
 * `status` is the fallback because intercity bookings are moved by an admin and
 * may never carry a riderPhase at all — without this they would sit on step 0
 * for the whole trip.
 */
function phaseProgress(riderPhase: string | undefined, status: string): number {
  const byPhase = PHASE_SEQUENCE.indexOf(riderPhase as (typeof PHASE_SEQUENCE)[number]);
  if (byPhase >= 0) return byPhase;
  if (status === "Delivered") return PHASE_SEQUENCE.indexOf("delivered");
  if (status === "Shipped") return PHASE_SEQUENCE.indexOf("started");
  if (status === "Picked") return PHASE_SEQUENCE.indexOf("pickup_verified");
  return 0;
}

function HorizontalStepper({
  riderId,
  riderPhase,
  status,
  serviceType,
}: {
  riderId: string | null | undefined;
  riderPhase: string | undefined;
  status: string;
  serviceType?: string;
}) {
  const steps = stepsFor(serviceType);
  const progress = phaseProgress(riderPhase, status);
  // Intercity has no rider to wait for, so it starts progressing immediately.
  const started = !!riderId || serviceType === "intercity";

  return (
    <View style={stepperStyles.container}>
      {steps.map(({ label, phase }, i) => {
        const complete = started && progress >= PHASE_SEQUENCE.indexOf(phase);
        const isLast = i === steps.length - 1;
        return (
          <View key={label} style={stepperStyles.stepWrapper}>
            <View style={stepperStyles.dotRow}>
              <View
                style={[
                  stepperStyles.dot,
                  complete && stepperStyles.dotFilled,
                ]}
              >
                {complete && (
                  <Feather name="check" size={12} color="#fff" />
                )}
              </View>
              {!isLast && (
                <View
                  style={[
                    stepperStyles.line,
                    // The connector fills only once the NEXT step is reached.
                    !isLast &&
                      started &&
                      progress >= PHASE_SEQUENCE.indexOf(steps[i + 1].phase) &&
                      stepperStyles.lineFilled,
                  ]}
                />
              )}
            </View>
            <Text
              style={[
                stepperStyles.label,
                complete && stepperStyles.labelActive,
              ]}
              numberOfLines={2}
            >
              {label}
            </Text>
          </View>
        );
      })}
    </View>
  );
}

const stepperStyles = StyleSheet.create({
  container: {
    flexDirection: "row",
    alignItems: "flex-start",
    paddingHorizontal: 4,
    paddingVertical: 8,
  },
  stepWrapper: {
    flex: 1,
    alignItems: "center",
  },
  dotRow: {
    flexDirection: "row",
    alignItems: "center",
    width: "100%",
    justifyContent: "center",
  },
  dot: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: "#E5E7EB",
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 2,
    borderColor: "#E5E7EB",
    zIndex: 1,
  },
  dotFilled: {
    backgroundColor: colors.primary,
    borderColor: colors.primary,
  },
  line: {
    flex: 1,
    height: 2,
    backgroundColor: "#E5E7EB",
    marginHorizontal: -2,
  },
  lineFilled: {
    backgroundColor: colors.primary,
  },
  label: {
    fontSize: 9,
    color: "#9CA3AF",
    textAlign: "center",
    marginTop: 6,
    lineHeight: 13,
    paddingHorizontal: 2,
  },
  labelActive: {
    color: colors.primary,
    fontWeight: "700",
  },
});

// ─── Live Updates list ─────────────────────────────────────────────────────────
// Mirrors the four stepper stages. Intermediate rider phases (started,
// reached_drop, drop_verified) are internal mechanics — surfacing each one made
// this read like a debug log rather than a status.
const PHASE_EVENTS: { phase: string; label: string }[] = [
  { phase: "assigned",        label: "Rider is on the way to pickup" },
  { phase: "arrived_pickup",  label: "Rider arrived at pickup" },
  { phase: "pickup_verified", label: "Parcel picked up" },
  { phase: "delivered",       label: "Parcel delivered" },
];

const PHASE_ORDER_ALL = [
  "assigned",
  "arrived_pickup",
  "pickup_verified",
  "started",
  "reached_drop",
  "drop_verified",
  "delivered",
];

function LiveUpdates({ riderPhase }: { riderPhase: string | undefined }) {
  if (!riderPhase) return null;
  const currentIndex = PHASE_ORDER_ALL.indexOf(riderPhase);
  const visibleEvents = PHASE_EVENTS.filter((e) => {
    const idx = PHASE_ORDER_ALL.indexOf(e.phase);
    return idx <= currentIndex;
  });
  if (visibleEvents.length === 0) return null;
  return (
    <Card>
      <Text style={liveStyles.title}>Live Updates</Text>
      {visibleEvents.map((e, i) => (
        <View key={e.phase} style={liveStyles.row}>
          <View style={liveStyles.dot} />
          <Text style={liveStyles.text}>{e.label}</Text>
        </View>
      ))}
    </Card>
  );
}

const liveStyles = StyleSheet.create({
  title: {
    fontSize: 16,
    fontWeight: "700",
    color: colors.text,
    marginBottom: 12,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    marginBottom: 8,
    gap: 10,
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: colors.primary,
  },
  text: {
    fontSize: 13,
    color: colors.textSecondary,
    flex: 1,
  },
});

// ─── Main screen ──────────────────────────────────────────────────────────────
export default function TrackBookingScreen() {
  const router = useRouter();
  const { id } = useLocalSearchParams<{ id?: string }>();
  const { selectedBooking, fetchBooking, trackBooking, loading } = useBooking();
  const [trackingNumber, setTrackingNumber] = useState(id || "");
  const [tracking, setTracking] = useState<bookingService.BookingTracking | null>(null);
  const [cancelModal, setCancelModal] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [cancelling, setCancelling] = useState(false);

  useEffect(() => {
    if (id) {
      if (id.startsWith("PW-") || id.includes("PBS")) {
        trackBooking(id);
      } else {
        fetchBooking(id);
      }
    }
  }, [id]);

  useFocusEffect(
    React.useCallback(() => {
      if (id && !id.startsWith("PW-") && !id.includes("PBS")) {
        fetchBooking(id).catch((error) => {
          if (__DEV__) console.error('[TrackBooking] Error refreshing booking:', error);
        });
      }
    }, [id])
  );

  useEffect(() => {
    if (id && selectedBooking && !id.includes("PBS") && id.length <= 20) {
      const needsRefresh = selectedBooking.status === "PendingPayment" && selectedBooking.paymentStatus === "paid";

      if (needsRefresh) {
        let refreshCount = 0;
        const maxRefreshes = 5;

        const refreshInterval = setInterval(() => {
          refreshCount++;
          if (refreshCount > maxRefreshes) {
            clearInterval(refreshInterval);
            return;
          }
          fetchBooking(id).catch((error) => {
            if (__DEV__) console.error('[TrackBooking] Error refreshing booking:', error);
          });
        }, 2000);

        const timeoutId = setTimeout(() => {
          clearInterval(refreshInterval);
        }, 10000);

        return () => {
          clearInterval(refreshInterval);
          clearTimeout(timeoutId);
        };
      }
    }
  }, [id, selectedBooking?.status, selectedBooking?.paymentStatus]);

  useFocusRefresh(
    async () => {
      if (!id || id.startsWith("PW-") || id.includes("PBS")) return;
      try {
        await fetchBooking(id);
      } catch {
        /* ignore */
      }
      try {
        const t = await bookingService.getBookingTracking(id);
        setTracking(t);
      } catch {
        setTracking(null);
      }
    },
    8000,
    !!id
  );

  const submitCancel = async () => {
    if (!selectedBooking) return;
    try {
      setCancelling(true);
      await bookingService.cancelBooking(selectedBooking.id, cancelReason.trim() || "Customer requested cancellation");
      setCancelModal(false);
      setCancelReason("");
      await fetchBooking(selectedBooking.id);
      Alert.alert("Cancelled", "Your booking has been cancelled.");
    } catch (e: any) {
      Alert.alert("Cannot cancel", e.message || "Failed to cancel booking");
    } finally {
      setCancelling(false);
    }
  };

  const getStatusIcon = (status: BookingStatus): keyof typeof Feather.glyphMap => {
    switch (status) {
      case "Created":   return "package";
      case "Picked":    return "truck";
      case "Shipped":   return "truck";
      case "Delivered": return "check-circle";
      default:          return "package";
    }
  };

  if (loading) {
    return (
      <View style={styles.container}>
        <Header title="Track Parcel" showBack />
        <Loader fullScreen color={colors.primary} />
      </View>
    );
  }

  if (!selectedBooking && !id) {
    return (
      <View style={styles.container}>
        <Header title="Track Parcel" showBack />
        <View style={styles.searchContainer}>
          <Text style={styles.label}>Enter Tracking Number</Text>
          <TextInput
            style={styles.trackingInput}
            value={trackingNumber}
            onChangeText={setTrackingNumber}
            placeholder="e.g. PW-270726-0001"
            placeholderTextColor={colors.textLight}
            autoCapitalize="characters"
            autoCorrect={false}
            returnKeyType="search"
            onSubmitEditing={() => {
              const q = trackingNumber.trim();
              if (q) trackBooking(q);
            }}
          />
          <TouchableOpacity
            style={[
              styles.searchButton,
              !trackingNumber.trim() && styles.searchButtonDisabled,
            ]}
            disabled={!trackingNumber.trim()}
            onPress={() => {
              const q = trackingNumber.trim();
              if (q) trackBooking(q);
            }}
          >
            <Text style={styles.searchButtonText}>Track</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  if (!selectedBooking) {
    return (
      <View style={styles.container}>
        <Header title="Track Parcel" showBack />
        <EmptyState
          title="Booking not found"
          message="Please check your tracking number"
        />
      </View>
    );
  }

  const riderPhase: string | undefined = (selectedBooking as any).riderPhase;
  const riderId: string | null | undefined = (selectedBooking as any).riderId;

  const RIDER_PHASE_STEPS = [
    { label: "On the way",  icon: "truck"        as const, phase: "assigned" },
    { label: "Arrived",     icon: "map-pin"      as const, phase: "arrived_pickup" },
    { label: "Started",     icon: "package"      as const, phase: "pickup_verified" },
    { label: "Reached",     icon: "navigation"   as const, phase: "reached_drop" },
    { label: "Delivered",   icon: "check-circle" as const, phase: "drop_verified" },
  ] as const;

  const PHASE_ORDER = ["assigned", "arrived_pickup", "pickup_verified", "started", "reached_drop", "drop_verified", "delivered"];
  const currentPhaseIndex = PHASE_ORDER.indexOf(riderPhase || "");

  const riderDisplayName =
    tracking?.rider?.name || selectedBooking.riderName || "Rider";
  const riderPhone =
    tracking?.rider?.phone || selectedBooking.riderPhone;
  const riderInitial = riderDisplayName.charAt(0).toUpperCase();

  return (
    <View style={styles.container}>
      <Header title="Track Parcel" showBack />
      <ScrollView style={styles.scrollView}>
        <View style={styles.content}>

          {/* ── Tracking number card ── */}
          <Card>
            <View style={styles.trackingHeader}>
              <Text style={styles.trackingNumber}>
                {selectedBooking.trackingNumber || `#${selectedBooking.id.slice(0, 8)}`}
              </Text>
              <StatusBadge status={selectedBooking.status} />
            </View>
            <Text style={styles.trackingDate}>
              Created: {formatDateTime(selectedBooking.createdAt)}
            </Text>
          </Card>

          {/* ── Rider-assigned section ─────────────────────────────────────── */}
          {!!riderId && (
            <>
              {/* Orange banner */}
              <View style={styles.riderBanner}>
                <Feather name="check-circle" size={18} color="#fff" />
                <View style={{ flex: 1 }}>
                  <Text style={styles.riderBannerTitle}>Rider Accepted Your Order</Text>
                  <Text style={styles.riderBannerSub}>
                    Your rider is on the way to pickup
                  </Text>
                </View>
              </View>

              {/* Horizontal 5-step stepper */}
              <Card>
                <HorizontalStepper
                  riderId={riderId}
                  riderPhase={riderPhase}
                  status={selectedBooking.status}
                  serviceType={(selectedBooking as any).serviceType}
                />
              </Card>

              {/* Enhanced rider card */}
              <Card>
                <View style={styles.riderCardRow}>
                  {/* Avatar */}
                  <View style={styles.riderAvatar}>
                    <Text style={styles.riderAvatarText}>{riderInitial}</Text>
                  </View>
                  {/* Name + rating placeholder */}
                  <View style={{ flex: 1 }}>
                    <Text style={styles.riderName}>{riderDisplayName}</Text>
                    <Text style={styles.riderMeta}>Your delivery rider</Text>
                  </View>
                  {/* Call + Chat buttons */}
                  <View style={styles.riderActions}>
                    {!!riderPhone && (
                      <TouchableOpacity
                        style={styles.riderActionBtn}
                        onPress={() =>
                          Linking.openURL(
                            `tel:${riderPhone.replace(/\s/g, "")}`
                          )
                        }
                      >
                        <Feather name="phone" size={16} color={colors.primary} />
                        <Text style={styles.riderActionLabel}>Call</Text>
                      </TouchableOpacity>
                    )}
                    {!!riderPhone && (
                      <TouchableOpacity
                        style={styles.riderActionBtn}
                        onPress={() =>
                          Linking.openURL(
                            `tel:${riderPhone.replace(/\s/g, "")}`
                          )
                        }
                      >
                        <Feather name="message-circle" size={16} color={colors.primary} />
                        <Text style={styles.riderActionLabel}>Chat</Text>
                      </TouchableOpacity>
                    )}
                  </View>
                </View>

                {/* OTP block inside rider card */}
                {((selectedBooking as any).pickupOtp || (selectedBooking as any).dropOtp) && (
                  <View style={styles.otpBlock}>
                    <Text style={styles.otpTitle}>Share OTP with rider</Text>
                    {(selectedBooking as any).pickupOtp &&
                      !["Picked", "Shipped", "Delivered"].includes(selectedBooking.status) && (
                        <Text style={styles.otpLine}>
                          Pickup OTP:{" "}
                          <Text style={styles.otpCode}>
                            {(selectedBooking as any).pickupOtp}
                          </Text>
                        </Text>
                      )}
                    {(selectedBooking as any).dropOtp &&
                      ["Picked", "Shipped"].includes(selectedBooking.status) && (
                        <Text style={styles.otpLine}>
                          Drop OTP:{" "}
                          <Text style={styles.otpCode}>
                            {(selectedBooking as any).dropOtp}
                          </Text>
                        </Text>
                      )}
                  </View>
                )}
              </Card>

              {/* Live Updates */}
              <LiveUpdates riderPhase={riderPhase} />
            </>
          )}

          {/* ── Live Map ─────────────────────────────────────────────────── */}
          {(selectedBooking.pickup?.lat != null ||
            selectedBooking.drop?.lat != null ||
            tracking?.rider?.location) && (
            <Card>
              <Text style={styles.sectionTitle}>Live Map</Text>
              <LiveTrackingMap
                height={260}
                pickup={
                  selectedBooking.pickup?.lat != null &&
                  selectedBooking.pickup?.lon != null
                    ? {
                        latitude: selectedBooking.pickup.lat,
                        longitude: selectedBooking.pickup.lon,
                        title: "Pickup",
                        description: selectedBooking.pickup.address,
                      }
                    : null
                }
                drop={
                  selectedBooking.drop?.lat != null &&
                  selectedBooking.drop?.lon != null
                    ? {
                        latitude: selectedBooking.drop.lat,
                        longitude: selectedBooking.drop.lon,
                        title: "Drop",
                        description: selectedBooking.drop.address,
                      }
                    : null
                }
                rider={
                  tracking?.rider?.location
                    ? {
                        latitude: tracking.rider.location.lat,
                        longitude: tracking.rider.location.lon,
                        title: tracking.rider.name || "Rider",
                        description: "Live location",
                      }
                    : null
                }
              />
              {tracking?.rider?.location?.updatedAt ? (
                <Text style={{ color: colors.textSecondary, fontSize: 12, marginTop: 8 }}>
                  Rider updated {formatDateTime(tracking.rider.location.updatedAt as any)}
                </Text>
              ) : null}
            </Card>
          )}

          {/* ── Legacy rider card (no riderId but tracking data) ─────────── */}
          {!riderId && (selectedBooking.riderId || tracking?.rider) && (
            <Card>
              <Text style={styles.sectionTitle}>Your Rider</Text>
              <Text style={{ fontWeight: "600", color: colors.text, marginBottom: 4 }}>
                {tracking?.rider?.name || selectedBooking.riderName || "Assigned"}
              </Text>
              {((selectedBooking as any).pickupOtp || (selectedBooking as any).dropOtp) ? (
                <View style={{ marginTop: 12, padding: 12, backgroundColor: "#FFF3E6", borderRadius: 12 }}>
                  <Text style={{ fontWeight: "700", color: colors.primary, marginBottom: 6 }}>
                    Share OTP with rider
                  </Text>
                  {(selectedBooking as any).pickupOtp &&
                    !["Picked", "Shipped", "Delivered"].includes(selectedBooking.status) && (
                      <Text style={{ color: colors.text, marginBottom: 4 }}>
                        Pickup OTP:{" "}
                        <Text style={{ fontWeight: "800", letterSpacing: 2 }}>
                          {(selectedBooking as any).pickupOtp}
                        </Text>
                      </Text>
                    )}
                  {(selectedBooking as any).dropOtp &&
                    ["Picked", "Shipped"].includes(selectedBooking.status) && (
                      <Text style={{ color: colors.text }}>
                        Drop OTP:{" "}
                        <Text style={{ fontWeight: "800", letterSpacing: 2 }}>
                          {(selectedBooking as any).dropOtp}
                        </Text>
                      </Text>
                    )}
                </View>
              ) : null}
              {(tracking?.rider?.phone || selectedBooking.riderPhone) && (
                <TouchableOpacity
                  onPress={() =>
                    Linking.openURL(
                      `tel:${(tracking?.rider?.phone || selectedBooking.riderPhone || "").replace(/\s/g, "")}`
                    )
                  }
                  style={{ flexDirection: "row", alignItems: "center", gap: 8, marginBottom: 8 }}
                >
                  <Feather name="phone" size={16} color={colors.primary} />
                  <Text style={{ color: colors.primary }}>
                    {tracking?.rider?.phone || selectedBooking.riderPhone}
                  </Text>
                </TouchableOpacity>
              )}
              {!tracking?.rider?.location && ["Picked", "Shipped"].includes(selectedBooking.status) && (
                <Text style={{ color: colors.textSecondary, fontSize: 13 }}>
                  Waiting for rider location…
                </Text>
              )}
            </Card>
          )}

          {selectedBooking.status === "DeliveryFailed" && (
            <Card style={{ backgroundColor: "#FEE2E2", borderColor: "#DC2626" }}>
              <Text style={{ fontWeight: "700", color: "#DC2626", fontSize: 15 }}>
                Delivery Attempt Failed
              </Text>
              <Text style={{ color: "#7F1D1D", marginTop: 4, fontSize: 13 }}>
                Your rider attempted delivery but couldn't complete it. Another attempt will be made or the parcel may be returned.
              </Text>
            </Card>
          )}

          {selectedBooking.status === "ReturnInProgress" && (
            <Card style={{ backgroundColor: "#FFF7ED", borderColor: "#F97316" }}>
              <Text style={{ fontWeight: "700", color: "#C2410C", fontSize: 15 }}>
                Parcel Being Returned
              </Text>
              <Text style={{ color: "#7C2D12", marginTop: 4, fontSize: 13 }}>
                The rider is returning your parcel. A refund will be processed if payment was made online.
              </Text>
            </Card>
          )}

          {/* Cancel button */}
          {!["Delivered", "Cancelled", "Returned", "DeliveryFailed", "ReturnInProgress", "Picked", "Shipped"].includes(selectedBooking.status) && (
            <TouchableOpacity
              style={styles.cancelBtn}
              onPress={() => setCancelModal(true)}
            >
              <Feather name="x-circle" size={16} color="#DC2626" />
              <Text style={styles.cancelBtnText}>Cancel Booking</Text>
            </TouchableOpacity>
          )}

          {/* Status Timeline */}
          <Card>
            <Text style={styles.sectionTitle}>Status Timeline</Text>
            <View style={styles.timeline}>
              {riderPhase ? (
                RIDER_PHASE_STEPS.map((step, i) => {
                  const stepPhaseIndex = PHASE_ORDER.indexOf(step.phase);
                  const isCompleted = currentPhaseIndex >= stepPhaseIndex;
                  const nextStepPhaseIndex = i < RIDER_PHASE_STEPS.length - 1
                    ? PHASE_ORDER.indexOf(RIDER_PHASE_STEPS[i + 1].phase)
                    : Infinity;
                  const isCurrent = isCompleted && currentPhaseIndex < nextStepPhaseIndex;

                  return (
                    <View key={step.phase} style={styles.timelineItem}>
                      <View style={styles.timelineContent}>
                        <View style={[styles.timelineIcon, isCompleted && { backgroundColor: colors.primary }]}>
                          <Feather
                            name={step.icon}
                            size={20}
                            color={isCompleted ? colors.background : colors.textLight}
                          />
                        </View>
                        <View style={styles.timelineText}>
                          <Text style={[styles.timelineStatus, isCompleted && { color: colors.text }]}>
                            {step.label}
                          </Text>
                          {isCurrent && <Text style={styles.currentStatus}>Current Status</Text>}
                        </View>
                      </View>
                      {i < RIDER_PHASE_STEPS.length - 1 && (
                        <View style={[styles.timelineLine, isCompleted && { backgroundColor: colors.primary }]} />
                      )}
                    </View>
                  );
                })
              ) : (
                STATUS_TYPES.filter(s =>
                  !(s === "PendingPayment" && selectedBooking.paymentStatus === "paid")
                ).map((status, visibleIndex, arr) => {
                  const visibleStatusIndex = arr.indexOf(selectedBooking.status);
                  const isCompleted = visibleIndex <= visibleStatusIndex;
                  const isCurrent = visibleIndex === visibleStatusIndex;
                  return (
                    <View key={status} style={styles.timelineItem}>
                      <View style={styles.timelineContent}>
                        <View style={[styles.timelineIcon, isCompleted && { backgroundColor: STATUS_COLORS[status] }]}>
                          <Feather
                            name={getStatusIcon(status)}
                            size={20}
                            color={isCompleted ? colors.background : colors.textLight}
                          />
                        </View>
                        <View style={styles.timelineText}>
                          <Text style={[styles.timelineStatus, isCompleted && { color: colors.text }]}>
                            {status}
                          </Text>
                          {isCurrent && <Text style={styles.currentStatus}>Current Status</Text>}
                        </View>
                      </View>
                      {visibleIndex < arr.length - 1 && (
                        <View style={[styles.timelineLine, isCompleted && { backgroundColor: STATUS_COLORS[status] }]} />
                      )}
                    </View>
                  );
                })
              )}
            </View>
          </Card>

          <Card>
            <Text style={styles.sectionTitle}>Pickup Address</Text>
            <View style={styles.address}>
              <Text style={styles.addressName}>{selectedBooking.pickup.name}</Text>
              <Text style={styles.addressText}>{selectedBooking.pickup.address}</Text>
              <Text style={styles.addressText}>
                {selectedBooking.pickup.city}, {selectedBooking.pickup.state} -{" "}
                {selectedBooking.pickup.pincode}
              </Text>
              <Text style={styles.addressPhone}>
                Phone: {selectedBooking.pickup.phone}
              </Text>
            </View>
          </Card>

          <Card>
            <Text style={styles.sectionTitle}>Delivery Address</Text>
            <View style={styles.address}>
              <Text style={styles.addressName}>{selectedBooking.drop.name}</Text>
              <Text style={styles.addressText}>{selectedBooking.drop.address}</Text>
              <Text style={styles.addressText}>
                {selectedBooking.drop.city}, {selectedBooking.drop.state} -{" "}
                {selectedBooking.drop.pincode}
              </Text>
              <Text style={styles.addressPhone}>
                Phone: {selectedBooking.drop.phone}
              </Text>
            </View>
          </Card>

          <Card>
            <Text style={styles.sectionTitle}>Parcel Details</Text>
            <View style={styles.parcelDetails}>
              <View style={styles.detailRow}>
                <Text style={styles.detailLabel}>Type:</Text>
                <Text style={styles.detailValue}>{selectedBooking.parcelDetails.type}</Text>
              </View>
              <View style={styles.detailRow}>
                <Text style={styles.detailLabel}>Weight:</Text>
                <Text style={styles.detailValue}>
                  {selectedBooking.parcelDetails.weight} kg
                </Text>
              </View>
              {selectedBooking.parcelDetails.description && (
                <View style={styles.detailRow}>
                  <Text style={styles.detailLabel}>Description:</Text>
                  <Text style={styles.detailValue}>
                    {selectedBooking.parcelDetails.description}
                  </Text>
                </View>
              )}
              {selectedBooking.fare && (
                <View style={styles.detailRow}>
                  <Text style={styles.detailLabel}>Fare:</Text>
                  <Text style={[styles.detailValue, styles.fareValue]}>
                    ₹{selectedBooking.fare.toFixed(0)}
                  </Text>
                </View>
              )}
            </View>
          </Card>

          {/* Invoice Button */}
          {selectedBooking.paymentStatus === "paid" && (
            <Card>
              <TouchableOpacity
                style={styles.invoiceButton}
                onPress={() => router.push(`/(customer)/booking/invoice?id=${selectedBooking.id}`)}
              >
                <Feather name="file-text" size={24} color={colors.primary} />
                <Text style={styles.invoiceButtonText}>View Invoice</Text>
                <Feather name="chevron-right" size={24} color={colors.primary} />
              </TouchableOpacity>
            </Card>
          )}
        </View>
      </ScrollView>

      <Modal visible={cancelModal} transparent animationType="slide">
        <View style={styles.modalOverlay}>
          <View style={styles.modal}>
            <Text style={styles.modalTitle}>Cancel Booking</Text>
            {selectedBooking?.riderId && (
              <Text style={styles.modalWarning}>
                A rider is already assigned. A cancellation fee of ₹30 may apply.
              </Text>
            )}
            <TextInput
              style={styles.modalInput}
              placeholder="Reason for cancellation (optional)"
              placeholderTextColor={colors.textLight}
              value={cancelReason}
              onChangeText={setCancelReason}
            />
            <TouchableOpacity
              style={[styles.modalConfirmBtn, cancelling && { opacity: 0.6 }]}
              onPress={submitCancel}
              disabled={cancelling}
            >
              <Text style={styles.modalConfirmText}>
                {cancelling ? "Cancelling…" : "Confirm Cancel"}
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.modalDismissBtn}
              onPress={() => setCancelModal(false)}
              disabled={cancelling}
            >
              <Text style={styles.modalDismissText}>Keep Booking</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.surface,
  },
  scrollView: {
    flex: 1,
  },
  content: {
    padding: 16,
  },
  searchContainer: {
    padding: 24,
    alignItems: "stretch",
  },
  label: {
    fontSize: 16,
    fontWeight: "600",
    color: colors.text,
    marginBottom: 16,
  },
  trackingInput: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 12,
    paddingHorizontal: 16,
    paddingVertical: 14,
    fontSize: 16,
    color: colors.text,
    backgroundColor: colors.background,
    marginBottom: 16,
  },
  searchButton: {
    backgroundColor: colors.primary,
    paddingVertical: 12,
    paddingHorizontal: 24,
    borderRadius: 12,
    alignItems: "center",
  },
  searchButtonDisabled: {
    opacity: 0.5,
  },
  searchButtonText: {
    color: colors.background,
    fontSize: 16,
    fontWeight: "600",
  },
  trackingHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 8,
  },
  trackingNumber: {
    fontSize: 20,
    fontWeight: "700",
    color: colors.text,
  },
  trackingDate: {
    fontSize: 14,
    color: colors.textSecondary,
  },
  // ── Rider banner ──
  riderBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    backgroundColor: colors.primary,
    borderRadius: 14,
    paddingVertical: 14,
    paddingHorizontal: 16,
    marginBottom: 12,
  },
  riderBannerTitle: {
    fontSize: 15,
    fontWeight: "700",
    color: "#fff",
  },
  riderBannerSub: {
    fontSize: 12,
    color: "rgba(255,255,255,0.85)",
    marginTop: 2,
  },
  // ── Enhanced rider card ──
  riderCardRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    marginBottom: 8,
  },
  riderAvatar: {
    width: 46,
    height: 46,
    borderRadius: 23,
    backgroundColor: colors.primary,
    alignItems: "center",
    justifyContent: "center",
  },
  riderAvatarText: {
    fontSize: 20,
    fontWeight: "700",
    color: "#fff",
  },
  riderName: {
    fontSize: 16,
    fontWeight: "700",
    color: colors.text,
  },
  riderMeta: {
    fontSize: 12,
    color: colors.textSecondary,
    marginTop: 2,
  },
  riderActions: {
    flexDirection: "row",
    gap: 8,
  },
  riderActionBtn: {
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.primary + "15",
    borderRadius: 10,
    paddingVertical: 8,
    paddingHorizontal: 12,
    gap: 4,
  },
  riderActionLabel: {
    fontSize: 11,
    fontWeight: "600",
    color: colors.primary,
  },
  // ── OTP block ──
  otpBlock: {
    marginTop: 8,
    padding: 12,
    backgroundColor: "#FFF3E6",
    borderRadius: 12,
  },
  otpTitle: {
    fontWeight: "700",
    color: colors.primary,
    marginBottom: 6,
    fontSize: 13,
  },
  otpLine: {
    color: colors.text,
    marginBottom: 4,
    fontSize: 13,
  },
  otpCode: {
    fontWeight: "800",
    letterSpacing: 2,
    fontSize: 15,
  },
  sectionTitle: {
    fontSize: 18,
    fontWeight: "600",
    color: colors.text,
    marginBottom: 16,
  },
  timeline: {
    paddingVertical: 8,
  },
  timelineItem: {
    marginBottom: 16,
  },
  timelineContent: {
    flexDirection: "row",
    alignItems: "center",
  },
  timelineIcon: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: colors.borderLight,
    alignItems: "center",
    justifyContent: "center",
    marginRight: 12,
  },
  timelineText: {
    flex: 1,
  },
  timelineStatus: {
    fontSize: 16,
    fontWeight: "600",
    color: colors.textLight,
  },
  currentStatus: {
    fontSize: 12,
    color: colors.textSecondary,
    marginTop: 2,
  },
  timelineLine: {
    width: 2,
    height: 24,
    backgroundColor: colors.borderLight,
    marginLeft: 19,
    marginTop: 4,
  },
  address: {
    gap: 4,
  },
  addressName: {
    fontSize: 16,
    fontWeight: "600",
    color: colors.text,
  },
  addressText: {
    fontSize: 14,
    color: colors.textSecondary,
  },
  addressPhone: {
    fontSize: 14,
    color: colors.textSecondary,
    marginTop: 4,
  },
  parcelDetails: {
    gap: 12,
  },
  detailRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-start",
  },
  detailLabel: {
    fontSize: 14,
    fontWeight: "600",
    color: colors.textSecondary,
    flex: 1,
  },
  detailValue: {
    fontSize: 14,
    color: colors.text,
    flex: 2,
    textAlign: "right",
  },
  fareValue: {
    fontSize: 18,
    fontWeight: "700",
    color: colors.primary,
  },
  cancelBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 12,
    paddingHorizontal: 16,
    backgroundColor: "#FEE2E2",
    borderRadius: 12,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: "#FECACA",
  },
  cancelBtnText: {
    color: "#DC2626",
    fontWeight: "600",
    fontSize: 14,
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.4)",
    justifyContent: "flex-end",
  },
  modal: {
    backgroundColor: colors.background,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    padding: 24,
    paddingBottom: 40,
  },
  modalTitle: {
    fontSize: 18,
    fontWeight: "700",
    color: colors.text,
    marginBottom: 12,
  },
  modalWarning: {
    backgroundColor: "#FEF3C7",
    color: "#92400E",
    padding: 10,
    borderRadius: 8,
    fontSize: 13,
    marginBottom: 12,
  },
  modalInput: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 12,
    padding: 12,
    color: colors.text,
    marginBottom: 16,
  },
  modalConfirmBtn: {
    backgroundColor: "#DC2626",
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: "center",
    marginBottom: 10,
  },
  modalConfirmText: { color: "#fff", fontWeight: "700", fontSize: 15 },
  modalDismissBtn: { paddingVertical: 10, alignItems: "center" },
  modalDismissText: { color: colors.textSecondary, fontSize: 15 },
  invoiceButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: 16,
    paddingHorizontal: 16,
    backgroundColor: colors.primary + "10",
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.primary,
  },
  invoiceButtonText: {
    flex: 1,
    fontSize: 16,
    fontWeight: "600",
    color: colors.primary,
    marginLeft: 12,
  },
});
