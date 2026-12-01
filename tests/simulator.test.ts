import { describe, it, expect, beforeAll, afterAll } from "vitest";
import prisma from "../app/db.server";
import {
  handleIncomingOrder,
  handleBuyerReply,
  processReminderOrTimeout,
} from "../app/domain/verification.service";

describe("Simulator & Preset Verification Flows (SQLite)", () => {
  let shopId: string;
  const testDomain = `sim-test-${Date.now()}.myshopify.com`;

  beforeAll(async () => {
    const shop = await prisma.shop.create({
      data: {
        shopDomain: testDomain,
        isEnabled: true,
        currencyCode: "AED",
        maxOrdersPerPhonePerHour: 2,
        maxMessagesPer10Min: 30,
        monthlyHardCap: 500,
        monthlyPlanLimit: 50,
        holdFulfillment: true,
        codKeywordsJson: JSON.stringify(["cash on delivery", "cod", "الدفع عند الاستلام"]),
      },
    });
    shopId = shop.id;
  });

  afterAll(async () => {
    if (shopId) {
      await prisma.shop.delete({ where: { id: shopId } }).catch(() => {});
    }
  });

  it("simulates UAE Arabic order preset and verifies via button confirm", async () => {
    const timestamp = Date.now();
    const order = await handleIncomingOrder(shopId, {
      shopifyOrderId: `sim_uae_${timestamp}`,
      shopifyOrderName: "#1050",
      customerFirstName: "أحمد",
      rawPhone: "٠٥٠١٢٣٤٥٦٧", // Eastern Arabic-Indic digits
      shippingCountryCode: "AE",
      customerLocale: "ar",
      paymentGatewayNames: ["الدفع عند الاستلام"],
      financialStatus: "PENDING",
      orderTotal: 245,
      currencyCode: "AED",
    });

    expect(order.action).toBe("VERIFICATION_INITIATED");
    expect(order.status).toBe("PENDING");
    expect(order.verificationId).toBeDefined();

    const record = await prisma.codVerification.findUnique({
      where: { id: order.verificationId },
    });
    expect(record?.phoneE164).toBe("+971501234567");
    expect(record?.languageUsed).toBe("ar");
    expect(record?.lastRenderedMessage).toContain("الدفع عند الاستلام");

    // Simulate buyer tapping confirm button
    const replyResult = await handleBuyerReply(shopId, {
      buttonPayload: `confirm:${order.verificationId}`,
    });
    expect(replyResult.action).toBe("VERIFIED");
    expect(replyResult.status).toBe("VERIFIED");

    const updatedRecord = await prisma.codVerification.findUnique({
      where: { id: order.verificationId },
    });
    expect(updatedRecord?.status).toBe("VERIFIED");
    expect(updatedRecord?.resolvedAt).not.toBeNull();
  });

  it("simulates ambiguous free-text reply and marks order as NEEDS_REVIEW", async () => {
    const timestamp = Date.now();
    const order = await handleIncomingOrder(shopId, {
      shopifyOrderId: `sim_amb_${timestamp}`,
      shopifyOrderName: "#1051",
      customerFirstName: "Rashid",
      rawPhone: "+971508889900",
      shippingCountryCode: "AE",
      customerLocale: "en",
      paymentGatewayNames: ["cash on delivery"],
      financialStatus: "pending",
      orderTotal: 180,
      currencyCode: "AED",
    });

    expect(order.verificationId).toBeDefined();

    // Buyer replies with ambiguous message "change address"
    const replyResult = await handleBuyerReply(shopId, {
      rawPhone: "+971508889900",
      textBody: "change address",
    });

    expect(replyResult.action).toBe("NEEDS_REVIEW");

    const record = await prisma.codVerification.findUnique({
      where: { id: order.verificationId },
    });
    expect(record?.status).toBe("NEEDS_REVIEW");
    const riskFlags = JSON.parse(record?.riskFlagsJson || "[]");
    expect(riskFlags).toContain("AMBIGUOUS_REPLY");
  });

  it("simulates bot attack (5x orders) where 3rd+ orders are blocked as BOT_BLOCKED", async () => {
    const timestamp = Date.now();
    const botPhone = "+971521112233";
    const results = [];

    for (let i = 1; i <= 5; i++) {
      const res = await handleIncomingOrder(shopId, {
        shopifyOrderId: `sim_bot_${timestamp}_${i}`,
        shopifyOrderName: `#200${i}`,
        customerFirstName: `Bot Buyer ${i}`,
        rawPhone: botPhone,
        shippingCountryCode: "AE",
        customerLocale: "en",
        paymentGatewayNames: ["Cash on Delivery"],
        financialStatus: "PENDING",
        orderTotal: 100 * i,
        currencyCode: "AED",
      });
      results.push(res);
    }

    // With maxOrdersPerPhonePerHour = 2:
    // First 2 orders should be allowed
    expect(results[0].action).toBe("VERIFICATION_INITIATED");
    expect(results[0].status).toBe("PENDING");
    expect(results[1].action).toBe("VERIFICATION_INITIATED");
    expect(results[1].status).toBe("PENDING");

    // Orders 3, 4, 5 should be blocked as BOT_BLOCKED
    expect(results[2].action).toBe("BOT_BLOCKED");
    expect(results[2].status).toBe("NEEDS_REVIEW");
    expect(results[3].action).toBe("BOT_BLOCKED");
    expect(results[3].status).toBe("NEEDS_REVIEW");
    expect(results[4].action).toBe("BOT_BLOCKED");
    expect(results[4].status).toBe("NEEDS_REVIEW");
  });

  it("simulates stage timeout on an unresponsive pending order", async () => {
    const timestamp = Date.now();
    const order = await handleIncomingOrder(shopId, {
      shopifyOrderId: `sim_timeout_${timestamp}`,
      shopifyOrderName: "#1052",
      customerFirstName: "Khalid",
      rawPhone: "+971507778899",
      shippingCountryCode: "AE",
      paymentGatewayNames: ["Cash on Delivery"],
      financialStatus: "PENDING",
      orderTotal: 290,
      currencyCode: "AED",
    });

    const verificationId = order.verificationId!;

    // Simulate timeout stage execution
    const timeoutResult = await processReminderOrTimeout(shopId, verificationId, "TIMEOUT");
    expect(timeoutResult.action).toBe("CANCELLED_TIMEOUT");
    expect(timeoutResult.status).toBe("CANCELLED_TIMEOUT");

    const record = await prisma.codVerification.findUnique({
      where: { id: verificationId },
    });
    expect(record?.status).toBe("CANCELLED_TIMEOUT");
  });

  it("resets demo data cleanly for this tenant", async () => {
    // Confirm there are existing records before reset
    const countBefore = await prisma.codVerification.count({
      where: { shopId },
    });
    expect(countBefore).toBeGreaterThan(0);

    // Perform demo reset
    await prisma.usageEvent.deleteMany({ where: { shopId } });
    await prisma.auditLog.deleteMany({ where: { shopId } });
    await prisma.codVerification.deleteMany({ where: { shopId } });

    const countAfter = await prisma.codVerification.count({
      where: { shopId },
    });
    const usageAfter = await prisma.usageEvent.count({
      where: { shopId },
    });
    const auditAfter = await prisma.auditLog.count({
      where: { shopId },
    });

    expect(countAfter).toBe(0);
    expect(usageAfter).toBe(0);
    expect(auditAfter).toBe(0);
  });
});
