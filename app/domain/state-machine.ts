export type VerificationStatus =
  | "PENDING"
  | "VERIFIED"
  | "CANCELLED_BY_BUYER"
  | "CANCELLED_TIMEOUT"
  | "RESOLVED_EXTERNALLY"
  | "NEEDS_REVIEW";

export const TERMINAL_STATUSES: ReadonlySet<VerificationStatus> = new Set([
  "VERIFIED",
  "CANCELLED_BY_BUYER",
  "CANCELLED_TIMEOUT",
  "RESOLVED_EXTERNALLY",
]);

export const ATTENTION_STATUSES = [
  "INVALID_PHONE",
  "BOT_BLOCKED",
  "DELIVERY_FAILED",
  "NEEDS_REVIEW",
  "UNRESPONSIVE",
  "QUOTA_PAUSED",
] as const;

/**
 * Checks if a status is a terminal state that can never be mutated by late events or replies.
 */
export function isTerminalStatus(status: string): boolean {
  return TERMINAL_STATUSES.has(status as VerificationStatus);
}

/**
 * Validates whether a state transition is permitted.
 * Strictly forbids mutating terminal states under any circumstances.
 */
export function canTransition(from: string, to: string): boolean {
  if (isTerminalStatus(from)) {
    return false;
  }

  // Permitted non-terminal transitions
  if (from === "PENDING") {
    return [
      "VERIFIED",
      "CANCELLED_BY_BUYER",
      "CANCELLED_TIMEOUT",
      "RESOLVED_EXTERNALLY",
      "NEEDS_REVIEW",
    ].includes(to);
  }

  if (from === "NEEDS_REVIEW") {
    return [
      "VERIFIED",
      "CANCELLED_BY_BUYER",
      "CANCELLED_TIMEOUT",
      "RESOLVED_EXTERNALLY",
    ].includes(to);
  }

  return false;
}

const CONFIRM_ALLOWLIST: ReadonlySet<string> = new Set([
  "yes",
  "ok",
  "confirm",
  "confirmed",
  "نعم",
  "تم",
  "مؤكد",
  "اكد",
  "أؤكد",
]);

const CANCEL_ALLOWLIST: ReadonlySet<string> = new Set([
  "no",
  "cancel",
  "cancelled",
  "لا",
  "الغاء",
  "إلغاء",
  "الغي",
]);

export type FreeTextDecision = "CONFIRM" | "CANCEL" | "AMBIGUOUS";

/**
 * Cleans free-text reply by trimming, lowercasing, stripping punctuation and Arabic diacritics.
 */
export function sanitizeFreeText(input: string | null | undefined): string {
  if (!input) return "";
  return input
    .trim()
    .toLowerCase()
    // Strip Arabic diacritics (tashkeel: Fatha, Damma, Kasra, Sukun, Tanwin, Shadda)
    .replace(/[\u064B-\u065F\u0670]/g, "")
    // Strip Latin & Arabic punctuation
    .replace(/[.,!?؟،;:\"'()\-_\/\\#*&^%$@!~`+={}[\]|<>]/g, "")
    .trim();
}

/**
 * Parses free-text reply and strictly categorizes it into CONFIRM, CANCEL, or AMBIGUOUS.
 */
export function parseFreeTextReply(input: string | null | undefined): FreeTextDecision {
  if (!input) {
    return "AMBIGUOUS";
  }
  const sanitized = sanitizeFreeText(input);

  if (CONFIRM_ALLOWLIST.has(sanitized)) {
    return "CONFIRM";
  }

  if (CANCEL_ALLOWLIST.has(sanitized)) {
    return "CANCEL";
  }

  return "AMBIGUOUS";
}
