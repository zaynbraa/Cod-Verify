import { describe, it, expect, beforeAll, afterAll } from "vitest";
import prisma from "../app/db.server";
import {
  handleIncomingOrder,
  handleBuyerReply,
  manualResend,
} from "../app/domain/verification.service";

describe("End-to-End Verification Service (SQLite)", () => {
  let shopId: string;
  const testDomain = `test-store-${Date.now()}.myshopify.com`;

  beforeAll(async () => {
    // Create dedicated enabled test shop with maxOrdersPerPhonePerHour = 2
    const shop = await prisma.shop.create({
      data: {
        shopDomain: testDomain,
        isEnabled: true,
        currencyCode: "AED",
        maxOrdersPerPhonePerHour: 2,
        maxMessagesPer10Min: 30,
        monthlyHardCap: 500,
        monthlyPlanLimit: 50,
        repeatCancellerThreshold: 2,
        holdFulfillment: true,
      },
    });
    shopId = shop.id;
  });

  afterAll(async () => {
    // Clean up test shop and all cascading data
    if (shopId) {
      await prisma.shop.delete({
        where: { id: shopId },
      }).catch(() => {});
    }
  });

  it("flags order as NEEDS_REVIEW with INVALID_PHONE when phone number is malformed", async () => {
    const orderInput = {
      shopifyOrderId: `inv-phone-${Date.now()}`,
      shopifyOrderName: "#1099",
      financialStatus: "pending",
      paymentGatewayNames: ["Cash on Delivery (COD)"],
      customerFirstName: "Test",
      rawPhone: "12345", // Malformed phone
      orderTotal: 150,
      currencyCode: "AED",
    };

    const result = await handleIncomingOrder(shopId, orderInput);
    expect(result.action).toBe("FLAGGED_INVALID_PHONE");
    expect(result.status).toBe("NEEDS_REVIEW");

    const record = await prisma.codVerification.findUnique({
      where: {
        shopId_shopifyOrderId: {
          shopId,
          shopifyOrderId: orderInput.shopifyOrderId,
        },
      },
    });

    expect(record).not.toBeNull();
    expect(record?.status).toBe("NEEDS_REVIEW");
    const riskFlags = JSON.parse(record?.riskFlagsJson || "[]");
    expect(riskFlags).toContain("INVALID_PHONE");
  });

  it("blocks order via anti-bot velocity shield when 3rd order in 1 hour arrives for same phone", async () => {
    const testPhone = "0509998877";
    const ts = Date.now();

    // Order 1 (allowed: 1st of hour)
    const order1 = await handleIncomingOrder(shopId, {
      shopifyOrderId: `vel-1-${ts}`,
      shopifyOrderName: "#2001",
      financialStatus: "pending",
      paymentGatewayNames: ["cash on delivery"],
      customerFirstName: "Buyer 1",
      rawPhone: testPhone,
      shippingCountryCode: "AE",
      orderTotal: 100,
      currencyCode: "AED",
    });
    expect(order1.action).toBe("VERIFICATION_INITIATED");
    expect(order1.status).toBe("PENDING");

    // Order 2 (allowed: 2nd of hour, max is 2)
    const order2 = await handleIncomingOrder(shopId, {
      shopifyOrderId: `vel-2-${ts}`,
      shopifyOrderName: "#2002",
      financialStatus: "pending",
      paymentGatewayNames: ["cash on delivery"],
      customerFirstName: "Buyer 2",
      rawPhone: testPhone,
      shippingCountryCode: "AE",
      orderTotal: 200,
      currencyCode: "AED",
    });
    expect(order2.action).toBe("VERIFICATION_INITIATED");
    expect(order2.status).toBe("PENDING");

    // Order 3 (blocked: 3rd of hour exceeds threshold of 2)
    const order3 = await handleIncomingOrder(shopId, {
      shopifyOrderId: `vel-3-${ts}`,
      shopifyOrderName: "#2003",
      financialStatus: "pending",
      paymentGatewayNames: ["cash on delivery"],
      customerFirstName: "Buyer 3",
      rawPhone: testPhone,
      shippingCountryCode: "AE",
      orderTotal: 300,
      currencyCode: "AED",
    });
    expect(order3.action).toBe("BOT_BLOCKED");
    expect(order3.status).toBe("NEEDS_REVIEW");

    const record3 = await prisma.codVerification.findUnique({
      where: {
        shopId_shopifyOrderId: {
          shopId,
          shopifyOrderId: `vel-3-${ts}`,
        },
      },
    });

    expect(record3).not.toBeNull();
    expect(record3?.status).toBe("NEEDS_REVIEW");
    const riskFlags = JSON.parse(record3?.riskFlagsJson || "[]");
    expect(riskFlags).toContain("BOT_BLOCKED");
    expect(riskFlags).toContain("PHONE_VELOCITY_EXCEEDED");
  });

  it("enforces maximum 1 manual resend per order", async () => {
    const ts = Date.now();
    const order = await handleIncomingOrder(shopId, {
      shopifyOrderId: `resend-${ts}`,
      shopifyOrderName: "#3001",
      financialStatus: "pending",
      paymentGatewayNames: ["cash on delivery"],
      customerFirstName: "Resend Buyer",
      rawPhone: "+971501112233",
      orderTotal: 120,
      currencyCode: "AED",
    });

    const verificationId = order.verificationId!;
    expect(verificationId).toBeDefined();

    // 1st manual resend: Succeeded
    const resend1 = await manualResend(shopId, verificationId);
    expect(resend1.success).toBe(true);
    expect(resend1.manualResendCount).toBe(1);

    // 2nd manual resend: Rejected (exceeds max 1)
    await expect(manualResend(shopId, verificationId)).rejects.toThrow(
      "Maximum manual resend limit reached (max 1)"
    );

    const record = await prisma.codVerification.findUnique({
      where: { id: verificationId },
    });
    expect(record?.manualResendCount).toBe(1);
  });

  it("enforces terminal-state protection against late buyer replies", async () => {
    const ts = Date.now();
    const order = await handleIncomingOrder(shopId, {
      shopifyOrderId: `terminal-${ts}`,
      shopifyOrderName: "#4001",
      financialStatus: "pending",
      paymentGatewayNames: ["cash on delivery"],
      customerFirstName: "Terminal Buyer",
      rawPhone: "+971504445566",
      orderTotal: 250,
      currencyCode: "AED",
    });

    const verificationId = order.verificationId!;

    // Buyer confirms via button quick-reply
    const confirmResult = await handleBuyerReply(shopId, {
      buttonPayload: `confirm:${verificationId}`,
    });
    expect(confirmResult.action).toBe("VERIFIED");
    expect(confirmResult.status).toBe("VERIFIED");

    // Late cancel reply after order is already VERIFIED
    const lateCancelResult = await handleBuyerReply(shopId, {
      buttonPayload: `cancel:${verificationId}`,
    });
    expect(lateCancelResult.action).toBe("IGNORED_TERMINAL");
    expect(lateCancelResult.status).toBe("VERIFIED");

    // Status in database must remain VERIFIED
    const record = await prisma.codVerification.findUnique({
      where: { id: verificationId },
    });
    expect(record?.status).toBe("VERIFIED");
  });
});
