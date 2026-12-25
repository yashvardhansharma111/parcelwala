/**
 * Hardcoded test accounts (fixed phone + OTP, no SMS)
 * Used by OTP service + startup seed
 */

export type DemoAccount = {
  phone: string; // +91XXXXXXXXXX
  otp: string; // 6 digits
  name: string;
  role: "admin" | "customer" | "rider" | "partner";
  city?: string;
  vehicleInfo?: string;
  /** Seeded last known GPS (for nearby job matching) */
  location?: { lat: number; lon: number };
};

/** Digits-only 10-digit compare helper */
export const toTenDigits = (phone: string): string => {
  const digits = phone.replace(/\D/g, "");
  if (digits.startsWith("91") && digits.length === 12) return digits.slice(2);
  if (digits.length >= 10) return digits.slice(-10);
  return digits;
};

export const DEMO_ACCOUNTS: DemoAccount[] = [
  {
    phone: "+918462044151",
    otp: "111111",
    name: "Super Admin",
    role: "admin",
  },
  {
    phone: "+919876543210",
    otp: "222222",
    name: "Demo Rider",
    role: "rider",
    city: "Ujjain",
    vehicleInfo: "Bike",
    // Approx city center — Ujjain
    location: { lat: 23.1765, lon: 75.7885 },
  },
  {
    phone: "+919999999999",
    otp: "000000",
    name: "Demo Customer",
    role: "customer",
  },
];

export const findDemoAccount = (phoneNumber: string): DemoAccount | undefined => {
  const ten = toTenDigits(phoneNumber);
  return DEMO_ACCOUNTS.find((a) => toTenDigits(a.phone) === ten);
};

export const isHardcodedOtpValid = (
  phoneNumber: string,
  otp: string
): boolean => {
  const account = findDemoAccount(phoneNumber);
  return !!account && account.otp === otp;
};
