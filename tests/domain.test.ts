import { describe, it, expect } from "vitest";
import { normalizePhone, normalizeArabicIndicDigits } from "../app/domain/phone-normalizer.server";
import { isCodOrder } from "../app/domain/cod-detector.server";
import {
  parseFreeTextReply,
  canTransition,
  isTerminalStatus,
} from "../app/domain/state-machine.server";
import { redactPii } from "../app/security/pii-logger.server";
import { encryptSecret, decryptSecret, hashPhoneForTenant } from "../app/security/crypto.server";

describe("Domain: Phone Normalizer", () => {
  it("normalizes Arabic-Indic digits to ASCII and formats UAE number", () => {
    const raw = "٠٥٠١٢٣٤٥٦٧"; // 0501234567 in Arabic-Indic
    const result = normalizePhone(raw, "AE");
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.e164).toBe("+971501234567");
      expect(result.country).toBe("AE");
    }
  });

  it("normalizes Persian/Extended Arabic-Indic digits", () => {
    const raw = "۰۵۰۱۲۳۴۵۶۷";
    const result = normalizePhone(raw, "AE");
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.e164).toBe("+971501234567");
    }
  });

  it("fixes redundant trunk zero in Saudi number with spaces and formatting", () => {
    const raw = "+966 055 123 4567";
    const result = normalizePhone(raw, "SA");
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.e164).toBe("+966551234567");
      expect(result.country).toBe("SA");
    }
  });

  it("fixes international 00 prefix", () => {
    const raw = "00971501234567";
    const result = normalizePhone(raw);
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.e164).toBe("+971501234567");
    }
  });

  it("rejects invalid/garbage phone number", () => {
    const result = normalizePhone("12345", "AE");
    expect(result.valid).toBe(false);
  });

  it("rejects empty phone input", () => {
    const result = normalizePhone("", "AE");
    expect(result.valid).toBe(false);
  });
});

describe("Domain: COD Detector", () => {
  const codKeywords = ["cash on delivery", "cod", "الدفع عند الاستلام"];

  it("matches Arabic COD gateway when status is PENDING", () => {
    const isCod = isCodOrder(
      {
        financialStatus: "PENDING",
        paymentGatewayNames: ["بوابة الدفع عند الاستلام"],
      },
      codKeywords
    );
    expect(isCod).toBe(true);
  });

  it("matches English COD keyword case-insensitively when status is pending", () => {
    const isCod = isCodOrder(
      {
        financialStatus: "pending",
        paymentGatewayNames: ["Manual Cash on Delivery (COD)"],
      },
      codKeywords
    );
    expect(isCod).toBe(true);
  });

  it("ignores orders when financial status is PAID even if COD gateway is listed", () => {
    const isCod = isCodOrder(
      {
        financialStatus: "PAID",
        paymentGatewayNames: ["الدفع عند الاستلام"],
      },
      codKeywords
    );
    expect(isCod).toBe(false);
  });

  it("ignores non-COD gateways like credit cards", () => {
    const isCod = isCodOrder(
      {
        financialStatus: "PENDING",
        paymentGatewayNames: ["Shopify Payments", "Stripe"],
      },
      codKeywords
    );
    expect(isCod).toBe(false);
  });
});

describe("Domain: Free-Text Allowlist", () => {
  it("matches Arabic confirmation allowlist", () => {
    expect(parseFreeTextReply("تم")).toBe("CONFIRM");
    expect(parseFreeTextReply("نعم")).toBe("CONFIRM");
    expect(parseFreeTextReply("مؤكد")).toBe("CONFIRM");
    expect(parseFreeTextReply("أؤكد")).toBe("CONFIRM");
    expect(parseFreeTextReply("اكد")).toBe("CONFIRM");
  });

  it("matches Arabic cancellation allowlist", () => {
    expect(parseFreeTextReply("لا")).toBe("CANCEL");
    expect(parseFreeTextReply("الغاء")).toBe("CANCEL");
    expect(parseFreeTextReply("إلغاء")).toBe("CANCEL");
    expect(parseFreeTextReply("الغي")).toBe("CANCEL");
  });

  it("matches English confirmation and cancellation allowlist with punctuation", () => {
    expect(parseFreeTextReply("yes!")).toBe("CONFIRM");
    expect(parseFreeTextReply("Ok.")).toBe("CONFIRM");
    expect(parseFreeTextReply("CONFIRMED")).toBe("CONFIRM");
    expect(parseFreeTextReply("No?")).toBe("CANCEL");
    expect(parseFreeTextReply("cancelled")).toBe("CANCEL");
  });

  it("marks unlisted/ambiguous sentences as AMBIGUOUS", () => {
    expect(parseFreeTextReply("change my address")).toBe("AMBIGUOUS");
    expect(parseFreeTextReply("when will it arrive?")).toBe("AMBIGUOUS");
    expect(parseFreeTextReply("call me tomorrow")).toBe("AMBIGUOUS");
    expect(parseFreeTextReply(null)).toBe("AMBIGUOUS");
  });
});

describe("Domain: Terminal State Protection", () => {
  it("correctly identifies terminal statuses", () => {
    expect(isTerminalStatus("VERIFIED")).toBe(true);
    expect(isTerminalStatus("CANCELLED_BY_BUYER")).toBe(true);
    expect(isTerminalStatus("CANCELLED_TIMEOUT")).toBe(true);
    expect(isTerminalStatus("RESOLVED_EXTERNALLY")).toBe(true);
    expect(isTerminalStatus("PENDING")).toBe(false);
    expect(isTerminalStatus("NEEDS_REVIEW")).toBe(false);
  });

  it("strictly blocks mutating terminal states", () => {
    // Late cancel after VERIFIED must be blocked
    expect(canTransition("VERIFIED", "CANCELLED_BY_BUYER")).toBe(false);
    expect(canTransition("VERIFIED", "NEEDS_REVIEW")).toBe(false);
    expect(canTransition("CANCELLED_BY_BUYER", "VERIFIED")).toBe(false);
    expect(canTransition("CANCELLED_TIMEOUT", "VERIFIED")).toBe(false);
    expect(canTransition("RESOLVED_EXTERNALLY", "VERIFIED")).toBe(false);
  });

  it("allows valid transitions from PENDING or NEEDS_REVIEW", () => {
    expect(canTransition("PENDING", "VERIFIED")).toBe(true);
    expect(canTransition("PENDING", "CANCELLED_BY_BUYER")).toBe(true);
    expect(canTransition("PENDING", "NEEDS_REVIEW")).toBe(true);
    expect(canTransition("NEEDS_REVIEW", "VERIFIED")).toBe(true);
    expect(canTransition("NEEDS_REVIEW", "CANCELLED_BY_BUYER")).toBe(true);
  });
});

describe("Security: PII Redaction & HKDF Crypto", () => {
  it("redacts PII but preserves allowlisted shopifyOrderName and orderName", () => {
    const raw = {
      shopifyOrderName: "#1042",
      orderName: "#1042",
      customerFirstName: "Ahmed",
      phone: "+971501234567",
      email: "ahmed@example.com",
      token: "secret-token-123",
      nested: {
        customerFirstName: "Sara",
        orderName: "#1043",
      },
    };

    const redacted = redactPii(raw);
    expect(redacted.shopifyOrderName).toBe("#1042");
    expect(redacted.orderName).toBe("#1042");
    expect(redacted.customerFirstName).toBe("[REDACTED]");
    expect(redacted.phone).toBe("[REDACTED]");
    expect(redacted.email).toBe("[REDACTED]");
    expect(redacted.token).toBe("[REDACTED]");
    expect(redacted.nested.orderName).toBe("#1043");
    expect(redacted.nested.customerFirstName).toBe("[REDACTED]");
  });

  it("encrypts and decrypts secret using HKDF-derived key", () => {
    const secret = "whatsapp-cloud-api-access-token-xyz";
    const encrypted = encryptSecret(secret);
    expect(encrypted.ciphertext).not.toBe(secret);
    expect(encrypted.iv).toHaveLength(24); // 12 bytes hex
    expect(encrypted.authTag).toHaveLength(32); // 16 bytes hex

    const decrypted = decryptSecret(encrypted);
    expect(decrypted).toBe(secret);
  });

  it("hashes phone deterministically and isolates by tenant shopId", () => {
    const phone = "+971501234567";
    const hash1 = hashPhoneForTenant("shop-1", phone);
    const hash2 = hashPhoneForTenant("shop-1", phone);
    const hashOtherShop = hashPhoneForTenant("shop-2", phone);

    expect(hash1).toBe(hash2);
    expect(hash1).not.toBe(hashOtherShop);
  });
});
