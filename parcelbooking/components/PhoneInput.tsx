/**
 * Indian mobile input with a fixed +91 prefix.
 *
 * The customer types (or pastes) only the 10-digit number; this emits the full
 * "+91XXXXXXXXXX" that validatePhoneNumber and the backend expect, so callers
 * keep storing exactly what they stored before.
 *
 * Autofill is switched off deliberately. With two phone fields on one screen and
 * no distinguishing hints, Android's autofill treats them as the same field and
 * fills both — which is why pasting a drop number was overwriting the pickup one.
 */

import React from "react";
import {
  View,
  Text,
  TextInput,
  StyleSheet,
  ViewStyle,
  TextInputProps,
} from "react-native";
import { colors } from "../theme/colors";

interface Props extends Omit<TextInputProps, "value" | "onChangeText"> {
  label?: string;
  error?: string;
  containerStyle?: ViewStyle;
  /** Stored value, e.g. "+919876543210". Partial values are fine. */
  value: string;
  /** Emits "+91XXXXXXXXXX", or "" when the field is cleared. */
  onChangeText: (value: string) => void;
}

/**
 * Normalise what the user typed or pasted into national digits.
 *
 * Heuristic by necessity — a pasted value may or may not carry a country code,
 * and "91..." could legitimately be the start of a real number. Only strips the
 * 91 when the result is too long to be a bare national number.
 */
export const toNationalDigits = (raw: string): string => {
  let digits = (raw || "").replace(/\D/g, "");
  // Pasted values often arrive as 919876543210 or 0919876543210.
  if (digits.length > 10 && digits.startsWith("91")) digits = digits.slice(2);
  if (digits.length > 10) digits = digits.slice(-10);
  return digits.slice(0, 10);
};

/**
 * Read a stored value back for display.
 *
 * Must NOT reuse the heuristic above: storage is always "+91XXXXXXXXXX", so the
 * country code is known rather than guessed. Treating a partial "+919" with the
 * length-based rule left the 91 in place, and the next keystroke re-prefixed it —
 * which is how typing one digit produced 919, then 919198, then 919191987.
 */
export const fromStoredPhone = (stored: string): string => {
  const s = (stored || "").trim();
  const national = s.startsWith("+91") ? s.slice(3) : s;
  return national.replace(/\D/g, "").slice(0, 10);
};

export const PhoneInput: React.FC<Props> = ({
  label,
  error,
  containerStyle,
  style,
  value,
  onChangeText,
  ...props
}) => {
  const digits = fromStoredPhone(value);

  const handleChange = (text: string) => {
    const next = toNationalDigits(text);
    onChangeText(next ? `+91${next}` : "");
  };

  return (
    <View style={[styles.container, containerStyle]}>
      {label && <Text style={styles.label}>{label}</Text>}
      <View style={[styles.field, !!error && styles.fieldError]}>
        <Text style={styles.prefix}>+91</Text>
        <View style={styles.separator} />
        <TextInput
          style={[styles.input, style]}
          value={digits}
          onChangeText={handleChange}
          keyboardType="phone-pad"
          maxLength={10}
          placeholderTextColor={colors.textLight}
          autoComplete="off"
          importantForAutofill="no"
          textContentType="none"
          {...props}
        />
      </View>
      {!!error && <Text style={styles.errorText}>{error}</Text>}
    </View>
  );
};

const styles = StyleSheet.create({
  container: { marginBottom: 16 },
  label: {
    fontSize: 14,
    fontWeight: "500",
    color: colors.text,
    marginBottom: 8,
  },
  field: {
    flexDirection: "row",
    alignItems: "center",
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 12,
    backgroundColor: colors.background,
    paddingHorizontal: 14,
  },
  fieldError: { borderColor: colors.error },
  prefix: { fontSize: 16, color: colors.text, fontWeight: "600" },
  separator: {
    width: 1,
    height: 20,
    backgroundColor: colors.border,
    marginHorizontal: 10,
  },
  input: {
    flex: 1,
    paddingVertical: 14,
    fontSize: 16,
    color: colors.text,
  },
  errorText: { fontSize: 12, color: colors.error, marginTop: 4 },
});
