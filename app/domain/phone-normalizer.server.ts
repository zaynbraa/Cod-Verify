import { parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js";

export type NormalizePhoneSuccess = {
  valid: true;
  e164: string;
  country: string;
};

export type NormalizePhoneFailure = {
  valid: false;
  reason: string;
};

export type NormalizePhoneResult = NormalizePhoneSuccess | NormalizePhoneFailure;

/**
 * Normalizes Eastern Arabic-Indic and Persian digits to ASCII 0-9.
 */
export function normalizeArabicIndicDigits(input: string): string {
  return input
    .replace(/[٠۰]/g, "0")
    .replace(/[١۱]/g, "1")
    .replace(/[٢۲]/g, "2")
    .replace(/[٣۳]/g, "3")
    .replace(/[٤۴]/g, "4")
    .replace(/[٥۵]/g, "5")
    .replace(/[٦۶]/g, "6")
    .replace(/[٧۷]/g, "7")
    .replace(/[٨۸]/g, "8")
    .replace(/[٩۹]/g, "9");
}

/**
 * Normalizes and validates a phone number string into E.164 format.
 * - Converts Arabic-Indic (٠-٩) and Extended Arabic-Indic (۰-۹) digits.
 * - Strips whitespace, dashes, parentheses, dots.
 * - Fixes international 00 prefixes and common Gulf redundant trunk zeroes (e.g., +971 050 -> +971 50).
 * - Validates against libphonenumber-js using shipping country fallback (default "AE").
 */
export function normalizePhone(
  rawPhone: string | null | undefined,
  shippingCountryCode?: string | null
): NormalizePhoneResult {
  if (!rawPhone || !rawPhone.trim()) {
    return { valid: false, reason: "PHONE_EMPTY" };
  }

  // 1. Convert Arabic-Indic digits to ASCII
  let cleaned = normalizeArabicIndicDigits(rawPhone.trim());

  // 2. Remove whitespace, formatting symbols
  cleaned = cleaned.replace(/[\s\-\(\)\.]+/g, "");

  // 3. Fix international '00' prefix -> '+'
  if (cleaned.startsWith("00")) {
    cleaned = "+" + cleaned.slice(2);
  }

  // 4. Fix GCC country code with redundant trunk 0 (e.g. +971050..., +966055...)
  cleaned = cleaned.replace(/^(\+(?:971|966|965|973|974|968))0(?=\d{7,10}$)/, "$1");

  // 5. If missing '+' but starts with GCC code (e.g. 971501234567, 966551234567)
  if (!cleaned.startsWith("+") && /^(?:971|966|965|973|974|968)\d{7,10}$/.test(cleaned)) {
    cleaned = "+" + cleaned;
  }

  // Determine fallback country code (default: AE)
  let countryFallback: CountryCode = "AE";
  if (shippingCountryCode && shippingCountryCode.trim().length === 2) {
    countryFallback = shippingCountryCode.trim().toUpperCase() as CountryCode;
  }

  try {
    const phoneNumber = parsePhoneNumberFromString(cleaned, countryFallback);

    if (!phoneNumber || !phoneNumber.isValid()) {
      return {
        valid: false,
        reason: "INVALID_PHONE_NUMBER",
      };
    }

    return {
      valid: true,
      e164: phoneNumber.format("E.164"),
      country: phoneNumber.country || countryFallback,
    };
  } catch (error) {
    return {
      valid: false,
      reason: error instanceof Error ? error.message : "PARSING_FAILED",
    };
  }
}
