/**
 * Step 1 of 4: Address & POC
 * Pickup + Drop address selection with saved locations and contact details
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TextInput,
  TouchableOpacity,
  KeyboardAvoidingView,
  Platform,
  Alert,
  ActivityIndicator,
} from "react-native";
import { useRouter } from "expo-router";
import * as Location from "expo-location";
import { Feather } from "@expo/vector-icons";
import { SafeAreaView } from "react-native-safe-area-context";
import { colors } from "../../../theme/colors";
import { useAuthStore } from "../../../store/authStore";
import { useBookingDraftStore, Coords } from "../../../store/bookingDraftStore";
import { Address } from "../../../utils/types";
import {
  getAutocompleteSuggestions,
  getAddressDetails,
  resolvePlaceDetails,
  debounce,
  checkServiceability,
  AddressSuggestion,
} from "../../../services/addressService";
import {
  getSavedLocations,
  upsertSavedLocation,
  SavedLocation,
} from "../../../services/savedLocationsService";
import { validateAddress } from "../../../utils/validators";
import { toNationalDigits, fromStoredPhone } from "../../../components/PhoneInput";
import {
  checkSenderAtPickup,
  formatDistance,
  firstUnserviceable,
  unserviceableMessage,
} from "../../../services/bookingGuards";
import { getCurrentPlace } from "../../../hooks/useCurrentCity";

// ─── 4-step labeled booking progress bar ──────────────────────────────────────
const BOOKING_STEPS = [
  "Address & POC",
  "Parcel Details",
  "Fare Estimate",
  "Confirm Booking",
];

function BookingStepBar({ current }: { current: number }) {
  return (
    <View style={stepStyles.container}>
      {BOOKING_STEPS.map((label, i) => {
        const num = i + 1;
        const done = num < current;
        const active = num === current;
        const isLast = i === BOOKING_STEPS.length - 1;
        return (
          <React.Fragment key={label}>
            <View style={stepStyles.col}>
              <View
                style={[
                  stepStyles.circle,
                  (active || done) && stepStyles.circleActive,
                ]}
              >
                {done ? (
                  <Feather name="check" size={11} color="#fff" />
                ) : (
                  <Text
                    style={[
                      stepStyles.num,
                      active && stepStyles.numActive,
                    ]}
                  >
                    {num}
                  </Text>
                )}
              </View>
              <Text
                style={[stepStyles.label, (active || done) && stepStyles.labelActive]}
                numberOfLines={2}
              >
                {label}
              </Text>
            </View>
            {!isLast && (
              <View style={[stepStyles.line, done && stepStyles.lineDone]} />
            )}
          </React.Fragment>
        );
      })}
    </View>
  );
}

const stepStyles = StyleSheet.create({
  container: {
    flexDirection: "row",
    alignItems: "flex-start",
    paddingHorizontal: 12,
    paddingTop: 14,
    paddingBottom: 8,
    backgroundColor: colors.background,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  col: { alignItems: "center", width: 64 },
  circle: {
    width: 28,
    height: 28,
    borderRadius: 14,
    borderWidth: 2,
    borderColor: colors.border,
    backgroundColor: "#fff",
    alignItems: "center",
    justifyContent: "center",
  },
  circleActive: {
    borderColor: colors.primary,
    backgroundColor: colors.primary,
  },
  num: { fontSize: 12, fontWeight: "700", color: colors.textLight },
  numActive: { color: "#fff" },
  line: { flex: 1, height: 2, backgroundColor: colors.border, marginTop: 13 },
  lineDone: { backgroundColor: colors.primary },
  label: {
    fontSize: 9,
    color: colors.textLight,
    textAlign: "center",
    marginTop: 5,
    lineHeight: 12,
  },
  labelActive: { color: colors.primary, fontWeight: "700" },
});

// ─── Saved address pill ────────────────────────────────────────────────────────
function SavedAddressCard({
  loc,
  isSelected,
  onSelect,
  onEdit,
}: {
  loc: SavedLocation;
  isSelected: boolean;
  onSelect: () => void;
  onEdit: () => void;
}) {
  const iconName: "home" | "briefcase" | "map-pin" = loc.icon;
  return (
    <TouchableOpacity
      style={[savedStyles.card, isSelected && savedStyles.cardSelected]}
      onPress={onSelect}
      activeOpacity={0.8}
    >
      <View style={savedStyles.iconWrap}>
        <Feather
          name={iconName}
          size={18}
          color={isSelected ? colors.primary : colors.textSecondary}
        />
      </View>
      <View style={{ flex: 1 }}>
        <View style={savedStyles.topRow}>
          <Text style={savedStyles.locLabel}>{loc.label}</Text>
          {isSelected && (
            <View style={savedStyles.defaultBadge}>
              <Text style={savedStyles.defaultBadgeText}>Default</Text>
            </View>
          )}
        </View>
        <Text style={savedStyles.locAddr} numberOfLines={2}>
          {loc.address}, {loc.city}, {loc.state} {loc.pincode}
        </Text>
      </View>
      <TouchableOpacity
        style={savedStyles.editBtn}
        hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
        onPress={onEdit}
        accessibilityLabel={`Edit ${loc.label} address`}
      >
        <Feather name="edit-2" size={14} color={colors.textSecondary} />
      </TouchableOpacity>
    </TouchableOpacity>
  );
}

const savedStyles = StyleSheet.create({
  card: {
    flexDirection: "row",
    alignItems: "flex-start",
    backgroundColor: colors.surface,
    borderRadius: 12,
    padding: 12,
    marginTop: 10,
    borderWidth: 1.5,
    borderColor: colors.border,
    gap: 10,
  },
  cardSelected: {
    borderColor: colors.primary,
    backgroundColor: "#FFF7F0",
  },
  iconWrap: {
    width: 36,
    height: 36,
    borderRadius: 10,
    backgroundColor: colors.borderLight,
    alignItems: "center",
    justifyContent: "center",
  },
  topRow: { flexDirection: "row", alignItems: "center", gap: 6, marginBottom: 3 },
  locLabel: { fontWeight: "700", fontSize: 13, color: colors.text },
  defaultBadge: {
    backgroundColor: "#FFF3E6",
    borderRadius: 4,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  defaultBadgeText: { fontSize: 10, fontWeight: "700", color: colors.primary },
  locAddr: { fontSize: 12, color: colors.textSecondary, lineHeight: 17 },
  editBtn: { padding: 4 },
});

// ─── Address Section ───────────────────────────────────────────────────────────
interface AddressSectionProps {
  type: "pickup" | "drop";
  address: Address;
  coords: Coords | null;
  savedLocations: SavedLocation[];
  onChange: (addr: Address, coords: Coords | null) => void;
  saveDefault: boolean;
  onToggleSaveDefault: () => void;
}

function AddressSection({
  type,
  address,
  coords,
  savedLocations,
  onChange,
  saveDefault,
  onToggleSaveDefault,
}: AddressSectionProps) {
  const isPickup = type === "pickup";
  const [query, setQuery] = useState(address.address || "");
  const [suggestions, setSuggestions] = useState<AddressSuggestion[]>([]);
  const [showDropdown, setShowDropdown] = useState(false);
  const [searching, setSearching] = useState(false);
  const [gpsLoading, setGpsLoading] = useState(false);
  const searchRef = useRef<TextInput>(null);

  // Debounced autocomplete
  const doSearch = useCallback(
    debounce(async (q: string) => {
      if (q.length < 3) { setSuggestions([]); return; }
      try {
        setSearching(true);
        // Was passing no city at all, so results came back in Google's raw
        // nationwide order.
        const here = await getCurrentPlace();
        const res = await getAutocompleteSuggestions(q, 5, here.city, here);
        setSuggestions(res);
        setShowDropdown(res.length > 0);
      } catch {
        setSuggestions([]);
      } finally {
        setSearching(false);
      }
    }, 350),
    []
  );

  const handleQueryChange = (text: string) => {
    setQuery(text);
    doSearch(text);
    if (text !== address.address) {
      onChange({ ...address, address: text }, null);
    }
  };

  const selectSuggestion = async (s: AddressSuggestion) => {
    setShowDropdown(false);
    setSuggestions([]);
    let resolvedCoords = s.coordinates ?? null;
    let resolvedAddr: Partial<Address> = {
      address: s.displayName,
      city: s.address?.city || address.city,
      state: s.address?.state || address.state,
      pincode: s.address?.postcode || address.pincode,
    };

    if (s.placeId && !resolvedCoords) {
      try {
        const detail = await resolvePlaceDetails(s.placeId);
        resolvedCoords = detail.coordinates ?? null;
        resolvedAddr = {
          address: detail.displayName || s.displayName,
          city: detail.address?.city || resolvedAddr.city,
          state: detail.address?.state || resolvedAddr.state,
          pincode: detail.address?.postcode || resolvedAddr.pincode,
        };
      } catch { /* use what we have */ }
    }

    const newAddr: Address = { ...address, ...resolvedAddr };
    setQuery(newAddr.address);
    onChange(newAddr, resolvedCoords ? { lat: resolvedCoords.lat, lon: resolvedCoords.lon } : null);
  };

  const useGpsLocation = async () => {
    setGpsLoading(true);
    try {
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (status !== "granted") {
        Alert.alert("Permission denied", "Location permission is required to use this feature.");
        return;
      }
      const pos = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
      const { latitude, longitude } = pos.coords;
      const details = await getAddressDetails(latitude, longitude);
      const newAddr: Address = {
        ...address,
        address: details.address,
        city: details.city,
        state: details.state,
        pincode: details.pincode,
      };
      setQuery(details.address);
      onChange(newAddr, { lat: latitude, lon: longitude });
    } catch (e: any) {
      Alert.alert("Location error", e.message || "Could not get location.");
    } finally {
      setGpsLoading(false);
    }
  };

  const selectSavedLocation = (loc: SavedLocation) => {
    const newAddr: Address = {
      ...address,
      address: loc.address,
      city: loc.city,
      state: loc.state,
      pincode: loc.pincode,
    };
    setQuery(loc.address);
    setSuggestions([]);
    setShowDropdown(false);
    onChange(newAddr, { lat: loc.lat, lon: loc.lon });
  };

  /**
   * Pencil action. The card's own tap only selects, which looks like nothing
   * happened when the address was already selected — the usual case for the
   * default Home entry. Editing loads it into the search box and focuses it so
   * the text can actually be changed, re-running autocomplete from there.
   */
  const editSavedLocation = (loc: SavedLocation) => {
    selectSavedLocation(loc);
    setQuery(loc.address);
    requestAnimationFrame(() => searchRef.current?.focus());
  };

  const hasAddress = !!coords && !!address.address;
  const matchedSaved = savedLocations.find(
    (l) => l.lat === coords?.lat && l.lon === coords?.lon
  );

  return (
    <View style={secStyles.section}>
      {/* Section header */}
      <View style={secStyles.header}>
        <View style={secStyles.headerLeft}>
          <View
            style={[
              secStyles.pin,
              { backgroundColor: isPickup ? colors.primary : "#EF4444" },
            ]}
          />
          <Text style={secStyles.sectionTitle}>
            {isPickup ? "Pickup Address" : "Drop Address"}
          </Text>
        </View>
        <TouchableOpacity
          onPress={useGpsLocation}
          style={secStyles.gpsBtn}
          disabled={gpsLoading}
        >
          {gpsLoading ? (
            <ActivityIndicator size={12} color={colors.primary} />
          ) : (
            <Feather name="navigation" size={13} color={colors.primary} />
          )}
          <Text style={secStyles.gpsBtnText}>Use my location</Text>
        </TouchableOpacity>
      </View>

      {/* Search bar */}
      <View style={secStyles.searchWrap}>
        <Feather name="search" size={16} color={colors.textLight} style={secStyles.searchIcon} />
        <TextInput
          ref={searchRef}
          style={secStyles.searchInput}
          placeholder={`Search or enter ${isPickup ? "pickup" : "drop"} address`}
          placeholderTextColor={colors.textLight}
          value={query}
          onChangeText={handleQueryChange}
          onFocus={() => query.length >= 3 && setShowDropdown(suggestions.length > 0)}
          returnKeyType="search"
        />
        {searching && (
          <ActivityIndicator size={14} color={colors.primary} style={{ marginRight: 10 }} />
        )}
      </View>

      {/* Autocomplete dropdown */}
      {showDropdown && suggestions.length > 0 && (
        <View style={secStyles.dropdown}>
          {suggestions.map((s, i) => (
            <TouchableOpacity
              key={i}
              style={[
                secStyles.dropdownItem,
                i < suggestions.length - 1 && secStyles.dropdownItemBorder,
              ]}
              onPress={() => selectSuggestion(s)}
            >
              <Feather name="map-pin" size={14} color={colors.textSecondary} />
              <Text style={secStyles.dropdownText} numberOfLines={2}>
                {s.displayName}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
      )}

      {/* Saved addresses */}
      {savedLocations.length > 0 && (
        <View>
          {savedLocations.map((loc) => (
            <SavedAddressCard
              key={loc.id}
              loc={loc}
              isSelected={matchedSaved?.id === loc.id}
              onSelect={() => selectSavedLocation(loc)}
              onEdit={() => editSavedLocation(loc)}
            />
          ))}
        </View>
      )}

      {/* POC section */}
      <View style={secStyles.poc}>
        <Text style={secStyles.pocTitle}>
          {isPickup ? "Pickup Contact Person (POC)" : "Drop Contact Person (POC)"}
        </Text>
        <View style={secStyles.pocRow}>
          <View style={secStyles.pocField}>
            <Feather name="user" size={14} color={colors.textSecondary} />
            <TextInput
              style={secStyles.pocInput}
              placeholder="Full Name"
              placeholderTextColor={colors.textLight}
              value={address.name}
              onChangeText={(v) => onChange({ ...address, name: v }, coords)}
            />
          </View>
          <View style={secStyles.pocField}>
            <Feather name="phone" size={14} color={colors.textSecondary} />
            <Text style={secStyles.pocPrefix}>+91</Text>
            <TextInput
              style={secStyles.pocInput}
              placeholder="10-digit mobile"
              placeholderTextColor={colors.textLight}
              value={fromStoredPhone(address.phone)}
              onChangeText={(v) => {
                const digits = toNationalDigits(v);
                onChange({ ...address, phone: digits ? `+91${digits}` : "" }, coords);
              }}
              keyboardType="phone-pad"
              maxLength={10}
              // Two phone fields on one screen with no hints make Android autofill
              // fill both — pasting the drop number was overwriting pickup.
              autoComplete="off"
              importantForAutofill="no"
              textContentType="none"
            />
          </View>
        </View>
      </View>

      {/* Save as default checkbox */}
      <TouchableOpacity
        style={secStyles.checkbox}
        onPress={onToggleSaveDefault}
        activeOpacity={0.8}
      >
        <View style={[secStyles.checkBox, saveDefault && secStyles.checkBoxChecked]}>
          {saveDefault && <Feather name="check" size={11} color="#fff" />}
        </View>
        <Text style={secStyles.checkLabel}>
          Save as default {isPickup ? "pickup" : "drop"} address
        </Text>
      </TouchableOpacity>
    </View>
  );
}

const secStyles = StyleSheet.create({
  section: {
    backgroundColor: colors.background,
    borderRadius: 16,
    padding: 16,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: colors.border,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 12,
  },
  headerLeft: { flexDirection: "row", alignItems: "center", gap: 8 },
  pin: { width: 10, height: 10, borderRadius: 5 },
  sectionTitle: { fontSize: 15, fontWeight: "700", color: colors.text },
  gpsBtn: { flexDirection: "row", alignItems: "center", gap: 4 },
  gpsBtnText: { fontSize: 12, color: colors.primary, fontWeight: "600" },
  searchWrap: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: colors.surface,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: 10,
    height: 44,
  },
  searchIcon: { marginRight: 8 },
  searchInput: { flex: 1, fontSize: 14, color: colors.text },
  dropdown: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 10,
    backgroundColor: "#fff",
    marginTop: 4,
    overflow: "hidden",
    elevation: 3,
    shadowColor: "#000",
    shadowOpacity: 0.08,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    zIndex: 99,
  },
  dropdownItem: {
    flexDirection: "row",
    alignItems: "flex-start",
    padding: 12,
    gap: 8,
  },
  dropdownItemBorder: {
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  dropdownText: { flex: 1, fontSize: 13, color: colors.text, lineHeight: 18 },
  poc: { marginTop: 14 },
  pocTitle: { fontSize: 13, fontWeight: "700", color: colors.text, marginBottom: 10 },
  pocRow: { flexDirection: "row", gap: 10 },
  pocField: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: colors.surface,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: 10,
    height: 44,
    gap: 8,
  },
  pocPrefix: { fontSize: 13, color: colors.text, fontWeight: "600" },
  pocInput: { flex: 1, fontSize: 13, color: colors.text },
  checkbox: {
    flexDirection: "row",
    alignItems: "center",
    marginTop: 12,
    gap: 10,
  },
  checkBox: {
    width: 20,
    height: 20,
    borderRadius: 5,
    borderWidth: 2,
    borderColor: colors.primary,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#fff",
  },
  checkBoxChecked: { backgroundColor: colors.primary },
  checkLabel: { fontSize: 13, color: colors.textSecondary, flex: 1 },
});

// ─── Trust Banner ──────────────────────────────────────────────────────────────
function TrustBanner() {
  return (
    <View style={trustStyles.banner}>
      <Feather name="shield" size={18} color={colors.primary} />
      <View style={{ flex: 1 }}>
        <Text style={trustStyles.title}>Your parcel is 100% safe with Parcelwalah</Text>
        <Text style={trustStyles.sub}>
          Verified partners · Safe handling · On-time delivery
        </Text>
      </View>
    </View>
  );
}

const trustStyles = StyleSheet.create({
  banner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    backgroundColor: "#FFF7F0",
    borderRadius: 12,
    padding: 14,
    marginBottom: 24,
    borderWidth: 1,
    borderColor: "#FFE0BD",
  },
  title: { fontSize: 13, fontWeight: "700", color: colors.text, marginBottom: 2 },
  sub: { fontSize: 11, color: colors.textSecondary },
});

// ─── Main screen ───────────────────────────────────────────────────────────────
export default function AddressPocScreen() {
  const router = useRouter();
  const { user } = useAuthStore();

  const pickup = useBookingDraftStore((s) => s.pickup);
  const pickupCoords = useBookingDraftStore((s) => s.pickupCoords);
  const drop = useBookingDraftStore((s) => s.drop);
  const dropCoords = useBookingDraftStore((s) => s.dropCoords);
  const setPickup = useBookingDraftStore((s) => s.setPickup);
  const setSenderLocation = useBookingDraftStore((s) => s.setSenderLocation);
  const setDrop = useBookingDraftStore((s) => s.setDrop);
  const serviceType = useBookingDraftStore((s) => s.serviceType);

  const [savedLocations, setSavedLocations] = useState<SavedLocation[]>([]);
  const [savePickupDefault, setSavePickupDefault] = useState(false);
  const [saveDropDefault, setSaveDropDefault] = useState(false);
  // Continue does a GPS read and two network checks, so it is never instant.
  // Without this the button looked dead and people tapped it repeatedly.
  const [continuing, setContinuing] = useState(false);

  // Pre-fill phone from user profile on first mount
  useEffect(() => {
    if (!pickup.phone && user?.phoneNumber) {
      setPickup({ ...pickup, phone: user.phoneNumber }, pickupCoords);
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    getSavedLocations().then(setSavedLocations).catch(() => {});
  }, []);

  const handlePickupChange = (addr: Address, coords: Coords | null) => {
    setPickup(addr, coords);
  };

  const handleDropChange = (addr: Address, coords: Coords | null) => {
    setDrop(addr, coords);
  };

  const handleContinue = async () => {
    if (continuing) return;
    setContinuing(true);
    try {
      await runContinue();
    } finally {
      setContinuing(false);
    }
  };

  const runContinue = async () => {
    const pv = validateAddress(pickup);
    if (!pv.isValid) {
      Alert.alert("Pickup address", pv.errors.join("\n"));
      return;
    }
    if (!pickupCoords) {
      Alert.alert("Pickup location", "Please select a pickup address from suggestions or use current location.");
      return;
    }
    const dv = validateAddress(drop);
    if (!dv.isValid) {
      Alert.alert("Drop address", dv.errors.join("\n"));
      return;
    }
    if (!dropCoords) {
      Alert.alert("Drop location", "Please select a drop address from suggestions or use current location.");
      return;
    }

    const sender = await checkSenderAtPickup(pickupCoords);
    // Carried to the confirm step so the server can record the same fix.
    setSenderLocation(sender.fix ?? null);

    // Being far from the pickup is allowed — booking a pickup in another city is
    // a real use case. Ask once, because at this distance it is just as likely to
    // be a mis-tapped autocomplete result, then continue either way.
    if (sender.farFromPickup && sender.distanceM != null) {
      Alert.alert(
        "Is this the right pickup?",
        `The pickup address is about ${formatDistance(
          sender.distanceM
        )} from where you are now.`,
        [
          { text: "Change pickup", style: "cancel" },
          { text: "Book anyway", onPress: () => void finishContinue() },
        ]
      );
      return;
    }
    await finishContinue();
  };

  /** Everything after the pickup-distance prompt, so both answers reuse it. */
  const finishContinue = async () => {
    if (!pickupCoords || !dropCoords) return;

    // Both ends must be inside a service area. The server blocks this again at
    // booking creation; checking here just stops the customer filling in parcel
    // details for an address we were never going to serve.
    const outside = await firstUnserviceable(
      serviceType,
      { label: "pickup", coords: pickupCoords, city: pickup?.city },
      { label: "drop", coords: dropCoords, city: drop?.city }
    );
    if (outside) {
      Alert.alert("We're not available here", unserviceableMessage(outside));
      return;
    }

    // Save defaults if checked
    if (savePickupDefault && pickupCoords) {
      upsertSavedLocation({
        id: "home",
        label: "Home",
        icon: "home",
        address: pickup.address,
        city: pickup.city,
        state: pickup.state,
        pincode: pickup.pincode,
        lat: pickupCoords.lat,
        lon: pickupCoords.lon,
      }).catch(() => {});
    }
    if (saveDropDefault && dropCoords) {
      upsertSavedLocation({
        id: "office",
        label: "Office",
        icon: "briefcase",
        address: drop.address,
        city: drop.city,
        state: drop.state,
        pincode: drop.pincode,
        lat: dropCoords.lat,
        lon: dropCoords.lon,
      }).catch(() => {});
    }

    router.push("/(customer)/booking/parcel");
  };

  return (
    <SafeAreaView style={styles.root} edges={["bottom"]}>
      {/* App bar */}
      <View style={styles.appBar}>
        <TouchableOpacity
          onPress={() => router.back()}
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
        >
          <Feather name="arrow-left" size={22} color={colors.text} />
        </TouchableOpacity>
        <View style={styles.logoWrap}>
          <Feather name="package" size={20} color={colors.primary} />
          <Text style={styles.logoText}>PARCELWALAH</Text>
        </View>
        <TouchableOpacity hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
          <Feather name="help-circle" size={22} color={colors.textSecondary} />
        </TouchableOpacity>
      </View>

      <BookingStepBar current={1} />

      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        style={{ flex: 1 }}
      >
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
        >
          <AddressSection
            type="pickup"
            address={pickup}
            coords={pickupCoords}
            savedLocations={savedLocations}
            onChange={handlePickupChange}
            saveDefault={savePickupDefault}
            onToggleSaveDefault={() => setSavePickupDefault((v) => !v)}
          />

          {/* Divider with swap hint */}
          <View style={styles.divider}>
            <View style={styles.dividerLine} />
            <View style={styles.dividerDot} />
            <View style={styles.dividerDot} />
            <View style={styles.dividerDot} />
            <View style={styles.dividerLine} />
          </View>

          <AddressSection
            type="drop"
            address={drop}
            coords={dropCoords}
            savedLocations={savedLocations}
            onChange={handleDropChange}
            saveDefault={saveDropDefault}
            onToggleSaveDefault={() => setSaveDropDefault((v) => !v)}
          />

          <TrustBanner />
        </ScrollView>

        {/* Continue button */}
        <View style={styles.footer}>
          <TouchableOpacity
            style={[styles.continueBtn, continuing && { opacity: 0.6 }]}
            onPress={handleContinue}
            activeOpacity={0.85}
            disabled={continuing}
          >
            <Text style={styles.continueBtnText}>
              {continuing ? "Checking…" : "Continue"}
            </Text>
            <View style={styles.continueBtnArrow}>
              {continuing ? (
                <ActivityIndicator size="small" color={colors.primary} />
              ) : (
                <Feather name="arrow-right" size={18} color={colors.primary} />
              )}
            </View>
          </TouchableOpacity>
        </View>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.surface },
  appBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingVertical: 12,
    backgroundColor: colors.background,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  logoWrap: { flexDirection: "row", alignItems: "center", gap: 6 },
  logoText: {
    fontSize: 16,
    fontWeight: "800",
    color: colors.primary,
    letterSpacing: 0.5,
  },
  scrollContent: { padding: 16, paddingBottom: 16 },
  divider: {
    flexDirection: "row",
    alignItems: "center",
    marginVertical: 6,
    paddingHorizontal: 20,
    gap: 4,
  },
  dividerLine: { flex: 1, height: 1, backgroundColor: colors.border },
  dividerDot: {
    width: 4,
    height: 4,
    borderRadius: 2,
    backgroundColor: colors.border,
  },
  footer: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    backgroundColor: colors.background,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  continueBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.primary,
    borderRadius: 14,
    paddingVertical: 16,
    paddingHorizontal: 24,
    gap: 12,
  },
  continueBtnText: {
    color: "#fff",
    fontSize: 16,
    fontWeight: "700",
    flex: 1,
    textAlign: "center",
  },
  continueBtnArrow: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: "#fff",
    alignItems: "center",
    justifyContent: "center",
  },
});
