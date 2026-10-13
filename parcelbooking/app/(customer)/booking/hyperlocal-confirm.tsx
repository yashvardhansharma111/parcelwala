/**
 * Hyperlocal fare estimate + map + confirm booking
 */

import React, { useEffect, useState } from "react";
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  Alert,
  TouchableOpacity,
  ActivityIndicator,
  Image,
  TextInput,
} from "react-native";
import { useRouter } from "expo-router";
import { Feather } from "@expo/vector-icons";
import { Header } from "../../../components/Header";
import { Button } from "../../../components/Button";
import { LiveTrackingMap } from "../../../components/LiveTrackingMap";
import { colors } from "../../../theme/colors";
import { useBooking } from "../../../hooks/useBooking";
import { useBookingDraftStore } from "../../../store/bookingDraftStore";
import { calculateFare } from "../../../services/addressService";

type FareResult = {
  distanceInKm: number;
  baseFare: number;
  perKmCharge?: number;
  handlingFee?: number;
  gst: number;
  totalFare: number;
  finalFare?: number;
  discountAmount?: number;
  couponApplied?: { code: string; discountAmount: number };
};

export default function HyperlocalConfirmScreen() {
  const router = useRouter();
  const { createBooking, loading } = useBooking();
  const senderLocation = useBookingDraftStore((s) => s.senderLocation);
  const pickup = useBookingDraftStore((s) => s.pickup);
  const pickupCoords = useBookingDraftStore((s) => s.pickupCoords);
  const drop = useBookingDraftStore((s) => s.drop);
  const dropCoords = useBookingDraftStore((s) => s.dropCoords);
  const parcelDetails = useBookingDraftStore((s) => s.parcelDetails);
  const setParcelDetails = useBookingDraftStore((s) => s.setParcelDetails);
  const paymentMethod = useBookingDraftStore((s) => s.paymentMethod);
  const setPaymentMethod = useBookingDraftStore((s) => s.setPaymentMethod);
  const resetDraft = useBookingDraftStore((s) => s.resetDraft);

  const [fare, setFare] = useState<FareResult | null>(null);
  const [loadingFare, setLoadingFare] = useState(false);

  // Coupons apply to C2C too. The fare endpoint does the validation and returns
  // the discounted amount, so the code is just another input to the quote rather
  // than something this screen computes.
  const couponCode = useBookingDraftStore((s) => s.couponCode);
  const setCouponCode = useBookingDraftStore((s) => s.setCouponCode);
  const [couponInput, setCouponInput] = useState(couponCode);
  const [couponError, setCouponError] = useState<string | null>(null);
  const [appliedCode, setAppliedCode] = useState<string | null>(
    couponCode || null
  );
  // No longer asked at booking — one bike covers everything we carry, so these
  // just hold defaults to satisfy the fare call and the booking payload.
  const category = "Others";
  const weight = parcelDetails.weight || 1;

  useEffect(() => {
    if (!pickupCoords || !dropCoords) {
      router.replace("/(customer)/booking/hyperlocal" as any);
    }
  }, []);

  useEffect(() => {
    const typeMap: Record<string, string> = {
      Documents: "Document",
      Food: "Package",
      Electronics: "Electronics",
      Clothes: "Package",
      Others: "Other",
    };
    setParcelDetails({
      ...parcelDetails,
      type: typeMap[category] || "Other",
      weight,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [category, weight]);

  useEffect(() => {
    const run = async () => {
      if (!pickupCoords || !dropCoords || !weight) {
        setFare(null);
        return;
      }
      setLoadingFare(true);
      try {
        const result = await calculateFare(
          pickupCoords,
          dropCoords,
          weight,
          pickup.pincode || undefined,
          drop.pincode || undefined,
          appliedCode || undefined,
          pickup.city,
          drop.city,
          parcelDetails.type,
          "hyperlocal"
        );
        setFare(result);
        // The server is the authority on whether a code is usable — a first-order
        // coupon on a second order comes back with no discount applied.
        if (appliedCode && !result.couponApplied) {
          setCouponError("This coupon isn't valid for this order");
          setAppliedCode(null);
          setCouponCode("");
        }
      } catch {
        setFare(null);
      } finally {
        setLoadingFare(false);
      }
    };
    run();
  }, [pickupCoords, dropCoords, weight, category, pickup.city, drop.city, appliedCode]);

  const applyCoupon = () => {
    const code = couponInput.trim().toUpperCase();
    if (!code) {
      setCouponError("Enter a coupon code");
      return;
    }
    setCouponError(null);
    setCouponCode(code);
    setAppliedCode(code); // re-runs the fare effect, which validates it
  };

  const removeCoupon = () => {
    setCouponInput("");
    setCouponCode("");
    setAppliedCode(null);
    setCouponError(null);
  };

  const handleBook = async () => {
    if (!pickupCoords || !dropCoords || !fare) {
      Alert.alert("Fare", "Wait for fare estimation or fix addresses.");
      return;
    }
    const finalFare = fare.finalFare ?? fare.totalFare;
    const pickupWithCoords = {
      ...pickup,
      lat: pickupCoords.lat,
      lon: pickupCoords.lon,
      city: pickup.city || "",
    };
    const dropWithCoords = {
      ...drop,
      lat: dropCoords.lat,
      lon: dropCoords.lon,
      city: drop.city || "",
    };
    const parcel = { ...parcelDetails, weight, type: parcelDetails.type || "Other" };

    try {
      if (paymentMethod === "cod") {
        const booking = await createBooking({
          pickup: pickupWithCoords,
          drop: dropWithCoords,
          parcelDetails: parcel,
          fare: finalFare,
          paymentMethod: "cod",
          deliveryType: "sameDay",
          senderLocation: senderLocation || undefined,
          serviceType: "hyperlocal",
          couponCode: appliedCode || undefined,
        });
        resetDraft();
        router.replace({
          pathname: "/(customer)/booking/waiting",
          params: { id: booking.id },
        } as any);
      } else {
        router.push({
          pathname: "/(customer)/payment",
          params: {
            bookingData: JSON.stringify({
              pickup: pickupWithCoords,
              drop: dropWithCoords,
              parcelDetails: parcel,
              fare: finalFare,
              paymentMethod: "online",
              deliveryType: "sameDay",
              couponCode: appliedCode || undefined,
            }),
          },
        } as any);
      }
    } catch (e: any) {
      Alert.alert("Booking failed", e.message || "Try again");
    }
  };

  const etaMins = fare
    ? Math.max(15, Math.round((fare.distanceInKm || 0) * 3 + 12))
    : null;

  return (
    <View style={styles.root}>
      <Header title="Review & Confirm" showBack />
      <ScrollView contentContainerStyle={styles.content}>
        {(pickupCoords || dropCoords) && (
          <View style={styles.mapWrap}>
            <LiveTrackingMap
              height={180}
              pickup={
                pickupCoords
                  ? {
                      latitude: pickupCoords.lat,
                      longitude: pickupCoords.lon,
                      title: "Pickup",
                    }
                  : null
              }
              drop={
                dropCoords
                  ? {
                      latitude: dropCoords.lat,
                      longitude: dropCoords.lon,
                      title: "Drop",
                    }
                  : null
              }
            />
          </View>
        )}

        {fare && (
          <View style={styles.summaryBar}>
            <Text style={styles.summaryText}>
              Distance: {fare.distanceInKm.toFixed(1)} km
            </Text>
            {etaMins ? (
              <Text style={styles.summaryText}>Est. {etaMins - 4} – {etaMins} mins</Text>
            ) : null}
          </View>
        )}

        <View style={styles.card}>
          <Text style={styles.section}>Pickup & Drop</Text>
          <Text style={styles.addr}>🟢 {pickup.address}</Text>
          <Text style={[styles.addr, { marginTop: 8 }]}>🟠 {drop.address}</Text>
        </View>

        {/* Single total, no line items — bike is the only option we run. */}
        <View style={styles.vehicleCard}>
          <View style={styles.vehicleIconWrap}>
            <Image
              source={require("../../../assets/images/motorbike.png")}
              style={styles.vehicleIcon}
              resizeMode="contain"
            />
          </View>
          <View style={{ flex: 1 }}>
            <View style={styles.vehicleTitleRow}>
              <Text style={styles.vehicleTitle}>Bike Delivery</Text>
              <View style={styles.fastestPill}>
                <Text style={styles.fastestPillText}>FASTEST</Text>
              </View>
            </View>
            <Text style={styles.vehicleSub}>Up to 20 kg parcel</Text>
            <Text style={styles.vehicleMeta}>
              {fare?.distanceInKm != null ? `${fare.distanceInKm.toFixed(1)} km · ` : ""}
              Door to Door Delivery
            </Text>
          </View>
          <View style={styles.vehiclePriceCol}>
            {loadingFare ? (
              <ActivityIndicator size="small" color={colors.primary} />
            ) : fare ? (
              <Text style={styles.vehiclePrice}>
                ₹{fare.finalFare ?? fare.totalFare}
              </Text>
            ) : (
              <Text style={styles.muted}>—</Text>
            )}
          </View>
        </View>

        <Text style={styles.section}>Coupon</Text>
        {fare?.couponApplied ? (
          <View style={styles.couponApplied}>
            <Feather name="check-circle" size={16} color="#15803D" />
            <Text style={styles.couponAppliedText}>
              {fare.couponApplied.code} applied — you save ₹
              {fare.couponApplied.discountAmount}
            </Text>
            <TouchableOpacity onPress={removeCoupon} hitSlop={8}>
              <Text style={styles.couponRemove}>Remove</Text>
            </TouchableOpacity>
          </View>
        ) : (
          <View style={styles.couponRow}>
            <TextInput
              style={styles.couponInput}
              placeholder="Enter coupon code"
              placeholderTextColor={colors.textLight}
              autoCapitalize="characters"
              value={couponInput}
              onChangeText={(t) => {
                setCouponInput(t);
                if (couponError) setCouponError(null);
              }}
              editable={!loadingFare}
            />
            <TouchableOpacity
              style={[styles.couponBtn, loadingFare && { opacity: 0.6 }]}
              onPress={applyCoupon}
              disabled={loadingFare}
            >
              <Text style={styles.couponBtnText}>Apply</Text>
            </TouchableOpacity>
          </View>
        )}
        {couponError ? <Text style={styles.couponError}>{couponError}</Text> : null}

        <Text style={styles.section}>Payment</Text>
        <View style={styles.payRow}>
          {(["cod", "online"] as const).map((m) => (
            <TouchableOpacity
              key={m}
              style={[styles.payChip, paymentMethod === m && styles.chipOn]}
              onPress={() => setPaymentMethod(m)}
            >
              <Text
                style={[
                  styles.chipText,
                  paymentMethod === m && styles.chipTextOn,
                ]}
              >
                {m === "cod" ? "Cash on Delivery" : "UPI / Online"}
              </Text>
            </TouchableOpacity>
          ))}
        </View>

        <View style={styles.trust}>
          <Feather name="shield" size={14} color={colors.success} />
          <Text style={styles.trustText}>Safe delivery with verified captains</Text>
        </View>

        <Button
          title={
            fare
              ? `Confirm Booking · ₹${fare.finalFare ?? fare.totalFare}`
              : "Confirm Booking"
          }
          onPress={handleBook}
          loading={loading || loadingFare}
          disabled={!fare}
        />
      </ScrollView>
    </View>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.row}>
      <Text style={styles.muted}>{label}</Text>
      <Text style={styles.rowVal}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  couponRow: { flexDirection: "row", gap: 8, alignItems: "center" },
  couponInput: {
    flex: 1,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
    color: colors.text,
    backgroundColor: "#fff",
  },
  couponBtn: {
    backgroundColor: colors.primary,
    borderRadius: 10,
    paddingHorizontal: 18,
    paddingVertical: 11,
  },
  couponBtnText: { color: "#fff", fontWeight: "700", fontSize: 14 },
  couponApplied: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: "#F0FDF4",
    borderWidth: 1,
    borderColor: "#BBF7D0",
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  couponAppliedText: { flex: 1, color: "#15803D", fontSize: 13, fontWeight: "600" },
  couponRemove: { color: colors.textSecondary, fontSize: 12, fontWeight: "700" },
  couponError: { color: "#DC2626", fontSize: 12, marginTop: 6 },

  vehicleCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    backgroundColor: "#F5F9FF",
    borderRadius: 16,
    borderWidth: 2,
    borderColor: colors.primary,
    padding: 14,
    marginBottom: 12,
  },
  vehicleIconWrap: {
    width: 56, height: 56, borderRadius: 14,
    backgroundColor: colors.background,
    alignItems: "center", justifyContent: "center",
  },
  vehicleIcon: { width: 36, height: 36, tintColor: colors.primary },
  vehicleTitleRow: { flexDirection: "row", alignItems: "center", gap: 7 },
  vehicleTitle: { fontSize: 16, fontWeight: "800", color: colors.text },
  fastestPill: {
    backgroundColor: "#D6F5E3",
    paddingHorizontal: 7, paddingVertical: 2, borderRadius: 5,
  },
  fastestPillText: { fontSize: 9, fontWeight: "800", color: "#0F7B45" },
  vehicleSub: { fontSize: 12, color: colors.textSecondary, marginTop: 3 },
  vehicleMeta: { fontSize: 11, color: colors.textLight, marginTop: 3 },
  vehiclePriceCol: { alignItems: "flex-end" },
  vehiclePrice: { fontSize: 20, fontWeight: "800", color: colors.text },

  root: { flex: 1, backgroundColor: colors.background },
  content: { padding: 16, paddingBottom: 40 },
  mapWrap: {
    borderRadius: 16,
    overflow: "hidden",
    marginBottom: 12,
    borderWidth: 1,
    borderColor: colors.border,
  },
  summaryBar: {
    backgroundColor: "#FFF3E6",
    borderRadius: 12,
    padding: 12,
    flexDirection: "row",
    justifyContent: "space-between",
    marginBottom: 16,
  },
  summaryText: { color: colors.primary, fontWeight: "700", fontSize: 13 },
  section: {
    fontSize: 15,
    fontWeight: "700",
    color: colors.text,
    marginBottom: 10,
  },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginBottom: 16 },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  chipOn: {
    borderColor: colors.primary,
    backgroundColor: "#FFF3E6",
  },
  chipText: { color: colors.textSecondary, fontWeight: "600", fontSize: 13 },
  chipTextOn: { color: colors.primary },
  card: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 14,
    padding: 14,
    marginBottom: 16,
    backgroundColor: colors.surface,
  },
  addr: { color: colors.text, fontSize: 13, lineHeight: 18 },
  row: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginBottom: 6,
  },
  muted: { color: colors.textSecondary, fontSize: 13 },
  rowVal: { color: colors.text, fontWeight: "600" },
  totalRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginTop: 10,
    paddingTop: 10,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  totalLabel: { fontWeight: "800", color: colors.text, fontSize: 16 },
  totalValue: { fontWeight: "800", color: colors.primary, fontSize: 18 },
  payRow: { flexDirection: "row", gap: 8, marginBottom: 16 },
  payChip: {
    flex: 1,
    paddingVertical: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: "center",
    backgroundColor: colors.surface,
  },
  trust: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginBottom: 16,
  },
  trustText: { color: colors.textSecondary, fontSize: 12 },
});
