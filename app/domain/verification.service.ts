import { z } from "zod";
import crypto from "node:crypto";
import prisma from "../db.server";
import type { PrismaClient } from "@prisma/client";
import { parseCodKeywords } from "../security/tenant-db.server";
import { normalizePhone } from "./phone-normalizer.server";
import { isCodOrder } from "./cod-detector.server";
import {
  renderVerificationTemplate,
  renderReminderTemplate,
  renderConfirmationReplyText,
  resolveTemplateLanguage,
  type TemplateLanguage,
} from "./templates.server";
import {
  canTransition,
  isTerminalStatus,
  parseFreeTextReply,
} from "./state-machine.server";
import { checkAntiBot, getCurrentBillingPeriod } from "./anti-bot.server";
import { hashPhoneForTenant } from "../security/crypto.server";
import { getShopifyAdapter, getWhatsAppAdapter } from "../adapters/index.server";
import { piiLogger } from "../security/pii-logger.server";

// ---------------------------------------------------------------------------
// Input Validation Schemas
// ---------------------------------------------------------------------------

export const incomingOrderInputSchema = z.object({
  shopifyOrderId: z.string().min(1),
  shopifyOrderName: z.string().min(1),
  financialStatus: z.string().default("pending"),
  paymentGatewayNames: z.array(z.string()).default([]),
  customerFirstName: z.string().optional().nullable(),
  rawPhone: z.string().optional().nullable(),
  shippingCountryCode: z.string().optional().nullable(),
  customerLocale: z.string().optional().nullable(),
  orderTotal: z.number().nonnegative(),
  currencyCode: z.string().default("AED"),
});

export type IncomingOrderInput = z.infer<typeof incomingOrderInputSchema>;

export const buyerReplyInputSchema = z.object({
  rawPhone: z.string().optional().nullable(),
  buttonPayload: z.string().optional().nullable(),
  textBody: z.string().optional().nullable(),
});

export type BuyerReplyInput = z.infer<typeof buyerReplyInputSchema>;

// ---------------------------------------------------------------------------
// Core Verification Service
// ---------------------------------------------------------------------------

/**
 * Handles incoming order webhooks from Shopify:
 * 1. Validates input
 * 2. Checks tenant enablement
 * 3. Deduplicates order
 * 4. Checks COD detection
 * 5. Normalizes phone number
 * 6. Evaluates anti-bot & usage quotas
 * 7. Applies fulfillment hold
 * 8. Sends initial WhatsApp template
 * 9. Persists CodVerification, UsageEvent, and AuditLog
 */
export async function handleIncomingOrder(
  shopId: string,
  rawInput: unknown,
  db: PrismaClient = prisma
) {
  const input = incomingOrderInputSchema.parse(rawInput);

  const shop = await db.shop.findUnique({
    where: { id: shopId },
    include: { whatsAppConnection: true },
  });

  if (!shop) {
    throw new Error(`Shop with id ${shopId} not found`);
  }

  if (!shop.isEnabled) {
    piiLogger.info("[VerificationService] Shop is disabled, ignoring order", {
      shopDomain: shop.shopDomain,
      shopifyOrderName: input.shopifyOrderName,
    });
    return { action: "IGNORED_SHOP_DISABLED" };
  }

  // 1. Deduplication check
  const existingVerification = await db.codVerification.findUnique({
    where: {
      shopId_shopifyOrderId: {
        shopId,
        shopifyOrderId: input.shopifyOrderId,
      },
    },
  });

  if (existingVerification) {
    piiLogger.info("[VerificationService] Order already processed, deduplicating", {
      shopDomain: shop.shopDomain,
      shopifyOrderName: input.shopifyOrderName,
      verificationId: existingVerification.id,
    });
    return {
      action: "ALREADY_EXISTS",
      verificationId: existingVerification.id,
      status: existingVerification.status,
    };
  }

  // 2. COD Detection
  const codKeywords = parseCodKeywords(shop.codKeywordsJson);
  const isCod = isCodOrder(
    {
      financialStatus: input.financialStatus,
      paymentGatewayNames: input.paymentGatewayNames,
    },
    codKeywords
  );

  if (!isCod) {
    piiLogger.info("[VerificationService] Order is not COD, skipping", {
      shopDomain: shop.shopDomain,
      shopifyOrderName: input.shopifyOrderName,
      financialStatus: input.financialStatus,
    });
    return { action: "SKIPPED_NOT_COD" };
  }

  const shopifyAdapter = getShopifyAdapter();
  const whatsAppAdapter = getWhatsAppAdapter();

  // 3. Phone Normalization
  const phoneResult = normalizePhone(input.rawPhone, input.shippingCountryCode || "AE");

  if (!phoneResult.valid) {
    piiLogger.warn("[VerificationService] Invalid phone number on COD order", {
      shopDomain: shop.shopDomain,
      shopifyOrderName: input.shopifyOrderName,
      reason: phoneResult.reason,
    });

    let holdHandle = `hold_invalid_phone_${input.shopifyOrderId}_${Date.now()}`;
    let fulfillmentOrderIds: string[] = [];

    if (shop.holdFulfillment) {
      const hold = await shopifyAdapter.applyFulfillmentHold({
        shopDomain: shop.shopDomain,
        orderId: input.shopifyOrderId,
        reasonNotes: "COD Phone Number Invalid - Needs Review",
      });
      holdHandle = hold.holdHandle;
      fulfillmentOrderIds = hold.fulfillmentOrderIds;

      await shopifyAdapter.updateOrderTags({
        shopDomain: shop.shopDomain,
        orderId: input.shopifyOrderId,
        tagsToAdd: ["COD_NEEDS_REVIEW", "COD_INVALID_PHONE"],
      });
    }

    const verification = await db.codVerification.create({
      data: {
        shopId,
        shopifyOrderId: input.shopifyOrderId,
        shopifyOrderName: input.shopifyOrderName,
        fulfillmentOrderIdsJson: JSON.stringify(fulfillmentOrderIds),
        holdHandle,
        customerFirstName: input.customerFirstName,
        phoneE164: null,
        phoneHash: null,
        orderTotal: input.orderTotal,
        currencyCode: input.currencyCode,
        status: "NEEDS_REVIEW",
        riskFlagsJson: JSON.stringify(["INVALID_PHONE"]),
      },
    });

    await db.auditLog.create({
      data: {
        shopId,
        actorType: "SYSTEM",
        action: "PHONE_VALIDATION_FAILED",
        targetId: verification.id,
        metadataJson: JSON.stringify({
          shopifyOrderName: input.shopifyOrderName,
          reason: phoneResult.reason,
        }),
      },
    });

    return {
      action: "FLAGGED_INVALID_PHONE",
      verificationId: verification.id,
      status: "NEEDS_REVIEW",
    };
  }

  // 4. Compute tenant-scoped phone hash
  const phoneHash = hashPhoneForTenant(shopId, phoneResult.e164);

  // 5. Anti-Bot and Usage Quota Check
  const antiBotResult = await checkAntiBot(
    shopId,
    phoneHash,
    {
      monthlyHardCap: shop.monthlyHardCap,
      monthlyPlanLimit: shop.monthlyPlanLimit,
      maxOrdersPerPhonePerHour: shop.maxOrdersPerPhonePerHour,
      maxMessagesPer10Min: shop.maxMessagesPer10Min,
      repeatCancellerThreshold: shop.repeatCancellerThreshold,
      capBehavior: shop.capBehavior,
    },
    db
  );

  if (!antiBotResult.allowed) {
    piiLogger.warn("[VerificationService] Order blocked by anti-bot / quota shield", {
      shopDomain: shop.shopDomain,
      shopifyOrderName: input.shopifyOrderName,
      blockReason: antiBotResult.blockReason,
      riskFlags: antiBotResult.riskFlags,
    });

    let holdHandle = `hold_blocked_${input.shopifyOrderId}_${Date.now()}`;
    let fulfillmentOrderIds: string[] = [];

    if (shop.holdFulfillment) {
      const hold = await shopifyAdapter.applyFulfillmentHold({
        shopDomain: shop.shopDomain,
        orderId: input.shopifyOrderId,
        reasonNotes: `COD Blocked: ${antiBotResult.blockReason}`,
      });
      holdHandle = hold.holdHandle;
      fulfillmentOrderIds = hold.fulfillmentOrderIds;

      await shopifyAdapter.updateOrderTags({
        shopDomain: shop.shopDomain,
        orderId: input.shopifyOrderId,
        tagsToAdd: ["COD_NEEDS_REVIEW", `COD_${antiBotResult.blockReason}`],
      });
    }

    const verification = await db.codVerification.create({
      data: {
        shopId,
        shopifyOrderId: input.shopifyOrderId,
        shopifyOrderName: input.shopifyOrderName,
        fulfillmentOrderIdsJson: JSON.stringify(fulfillmentOrderIds),
        holdHandle,
        customerFirstName: input.customerFirstName,
        phoneE164: phoneResult.e164,
        phoneHash,
        orderTotal: input.orderTotal,
        currencyCode: input.currencyCode,
        status: "NEEDS_REVIEW",
        riskFlagsJson: JSON.stringify(antiBotResult.riskFlags),
      },
    });

    await db.auditLog.create({
      data: {
        shopId,
        actorType: "SYSTEM",
        action: "ANTI_BOT_BLOCKED",
        targetId: verification.id,
        metadataJson: JSON.stringify({
          shopifyOrderName: input.shopifyOrderName,
          blockReason: antiBotResult.blockReason,
          riskFlags: antiBotResult.riskFlags,
        }),
      },
    });

    return {
      action: "BOT_BLOCKED",
      verificationId: verification.id,
      blockReason: antiBotResult.blockReason,
      status: "NEEDS_REVIEW",
    };
  }

  // 6. Apply Shopify Fulfillment Hold & Tagging
  let holdHandle = `hold_${input.shopifyOrderId}_${Date.now()}`;
  let fulfillmentOrderIds: string[] = [];

  if (shop.holdFulfillment) {
    const hold = await shopifyAdapter.applyFulfillmentHold({
      shopDomain: shop.shopDomain,
      orderId: input.shopifyOrderId,
      reasonNotes: "COD Verification in progress",
    });
    holdHandle = hold.holdHandle;
    fulfillmentOrderIds = hold.fulfillmentOrderIds;

    await shopifyAdapter.updateOrderTags({
      shopDomain: shop.shopDomain,
      orderId: input.shopifyOrderId,
      tagsToAdd: ["COD_PENDING"],
    });
  }

  // 7. Prepare and dispatch WhatsApp template
  const verificationId = crypto.randomUUID();
  const isMockMode = (process.env.APP_MODE || "prototype") === "prototype";
  const language = resolveTemplateLanguage({
    languageMode: shop.languageMode,
    customerLocale: input.customerLocale,
    bilingualApproved: shop.whatsAppConnection?.bilingualApproved,
    isMockMode,
  });

  const template = renderVerificationTemplate(
    {
      verificationId,
      customerFirstName: input.customerFirstName,
      shopifyOrderName: input.shopifyOrderName,
      orderTotal: input.orderTotal,
      currencyCode: input.currencyCode,
      shopName: shop.shopDomain,
    },
    language
  );

  const sendResult = await whatsAppAdapter.sendVerificationTemplate({
    toPhoneE164: phoneResult.e164,
    template,
  });

  // 8. Persist CodVerification record
  const verification = await db.codVerification.create({
    data: {
      id: verificationId,
      shopId,
      shopifyOrderId: input.shopifyOrderId,
      shopifyOrderName: input.shopifyOrderName,
      fulfillmentOrderIdsJson: JSON.stringify(fulfillmentOrderIds),
      holdHandle,
      customerFirstName: input.customerFirstName,
      phoneE164: phoneResult.e164,
      phoneHash,
      orderTotal: input.orderTotal,
      currencyCode: input.currencyCode,
      languageUsed: language,
      status: "PENDING",
      riskFlagsJson: JSON.stringify(antiBotResult.riskFlags),
      lastRenderedMessage: template.body,
      whatsappMessageId: sendResult.whatsappMessageId,
    },
  });

  // 9. Record UsageEvent
  await db.usageEvent.create({
    data: {
      shopId,
      verificationId: verification.id,
      eventType: "INITIAL_MESSAGE",
      billingPeriod: getCurrentBillingPeriod(),
    },
  });

  // 10. Record AuditLog
  await db.auditLog.create({
    data: {
      shopId,
      actorType: "SYSTEM",
      action: "VERIFICATION_INITIATED",
      targetId: verification.id,
      metadataJson: JSON.stringify({
        shopifyOrderName: input.shopifyOrderName,
        language,
        whatsappMessageId: sendResult.whatsappMessageId,
      }),
    },
  });

  return {
    action: "VERIFICATION_INITIATED",
    verificationId: verification.id,
    status: "PENDING",
  };
}

/**
 * Handles incoming buyer responses via quick-reply buttons or free text:
 * - Button payloads: "confirm:<id>" / "cancel:<id>"
 * - Free text: Evaluated only when phone has exactly 1 PENDING verification on the shop.
 * - Protects terminal states from being mutated.
 */
export async function handleBuyerReply(
  shopId: string,
  rawInput: unknown,
  db: PrismaClient = prisma
) {
  const input = buyerReplyInputSchema.parse(rawInput);
  const shop = await db.shop.findUnique({
    where: { id: shopId },
  });

  if (!shop) {
    throw new Error(`Shop with id ${shopId} not found`);
  }

  const shopifyAdapter = getShopifyAdapter();
  const whatsAppAdapter = getWhatsAppAdapter();

  let targetVerificationId: string | null = null;
  let decision: "CONFIRM" | "CANCEL" | "AMBIGUOUS" = "AMBIGUOUS";
  let replySource: "BUTTON" | "FREE_TEXT" = "FREE_TEXT";

  // Branch 1: Quick-Reply Button Payload
  if (input.buttonPayload && input.buttonPayload.includes(":")) {
    const [actionStr, payloadVerificationId] = input.buttonPayload.split(":");
    targetVerificationId = payloadVerificationId;
    replySource = "BUTTON";

    if (actionStr.toLowerCase() === "confirm") {
      decision = "CONFIRM";
    } else if (actionStr.toLowerCase() === "cancel") {
      decision = "CANCEL";
    }
  }

  // Branch 2: Free-Text Reply
  if (!targetVerificationId && input.textBody) {
    replySource = "FREE_TEXT";

    if (!input.rawPhone) {
      return { action: "MISSING_PHONE_FOR_FREE_TEXT" };
    }

    const phoneResult = normalizePhone(input.rawPhone);
    if (!phoneResult.valid) {
      return { action: "INVALID_PHONE_FOR_FREE_TEXT" };
    }

    const phoneHash = hashPhoneForTenant(shopId, phoneResult.e164);

    const pendingOrders = await db.codVerification.findMany({
      where: {
        shopId,
        phoneHash,
        status: "PENDING",
      },
      orderBy: { createdAt: "desc" },
    });

    if (pendingOrders.length === 0) {
      piiLogger.info("[VerificationService] No pending orders for free-text reply", {
        shopDomain: shop.shopDomain,
      });
      return { action: "NO_PENDING_ORDER" };
    }

    if (pendingOrders.length > 1) {
      // Ambiguous multiple pending orders -> Mark all as NEEDS_REVIEW
      piiLogger.warn(
        "[VerificationService] Multiple pending orders for free-text reply -> Marking NEEDS_REVIEW",
        {
          shopDomain: shop.shopDomain,
          pendingCount: pendingOrders.length,
        }
      );

      for (const order of pendingOrders) {
        await db.codVerification.update({
          where: { id: order.id },
          data: {
            status: "NEEDS_REVIEW",
            riskFlagsJson: JSON.stringify(["MULTIPLE_PENDING_ORDERS"]),
          },
        });

        await db.auditLog.create({
          data: {
            shopId,
            actorType: "SYSTEM",
            action: "FLAGGED_MULTIPLE_PENDING_ORDERS",
            targetId: order.id,
            metadataJson: JSON.stringify({
              shopifyOrderName: order.shopifyOrderName,
            }),
          },
        });
      }

      return {
        action: "MARKED_NEEDS_REVIEW",
        reason: "MULTIPLE_PENDING_ORDERS",
      };
    }

    // Exactly 1 PENDING order found
    targetVerificationId = pendingOrders[0].id;
    decision = parseFreeTextReply(input.textBody);
  }

  if (!targetVerificationId) {
    return { action: "NO_MATCHING_VERIFICATION" };
  }

  const verification = await db.codVerification.findFirst({
    where: {
      id: targetVerificationId,
      shopId,
    },
  });

  if (!verification) {
    return { action: "VERIFICATION_NOT_FOUND" };
  }

  // Terminal State Protection: Cannot mutate finished verification
  if (isTerminalStatus(verification.status)) {
    piiLogger.info(
      "[VerificationService] Ignored reply for already finalized verification",
      {
        shopDomain: shop.shopDomain,
        shopifyOrderName: verification.shopifyOrderName,
        currentStatus: verification.status,
      }
    );
    return {
      action: "IGNORED_TERMINAL",
      status: verification.status,
    };
  }

  // Handle Ambiguous Free Text
  if (decision === "AMBIGUOUS") {
    piiLogger.info("[VerificationService] Free-text reply ambiguous -> Marking NEEDS_REVIEW", {
      shopDomain: shop.shopDomain,
      shopifyOrderName: verification.shopifyOrderName,
    });

    await db.codVerification.update({
      where: { id: verification.id },
      data: {
        status: "NEEDS_REVIEW",
        riskFlagsJson: JSON.stringify([
          ...JSON.parse(verification.riskFlagsJson || "[]"),
          "AMBIGUOUS_REPLY",
        ]),
      },
    });

    await db.auditLog.create({
      data: {
        shopId,
        actorType: "BUYER",
        action: "BUYER_REPLY_AMBIGUOUS",
        targetId: verification.id,
        metadataJson: JSON.stringify({
          shopifyOrderName: verification.shopifyOrderName,
        }),
      },
    });

    return {
      action: "NEEDS_REVIEW",
      verificationId: verification.id,
    };
  }

  // Handle Confirmation
  if (decision === "CONFIRM") {
    if (!canTransition(verification.status, "VERIFIED")) {
      return { action: "INVALID_TRANSITION" };
    }

    // Release fulfillment hold if present
    if (verification.holdHandle) {
      const foIds = JSON.parse(verification.fulfillmentOrderIdsJson || "[]");
      await shopifyAdapter.releaseFulfillmentHold({
        shopDomain: shop.shopDomain,
        holdHandle: verification.holdHandle,
        fulfillmentOrderIds: foIds,
      });

      await shopifyAdapter.updateOrderTags({
        shopDomain: shop.shopDomain,
        orderId: verification.shopifyOrderId,
        tagsToAdd: ["COD_VERIFIED"],
        tagsToRemove: ["COD_PENDING", "COD_NEEDS_REVIEW"],
      });
    }

    // Optional confirmation reply
    if (shop.sendConfirmReply && verification.phoneE164) {
      const replyText = renderConfirmationReplyText(
        verification.shopifyOrderName,
        verification.languageUsed as TemplateLanguage
      );
      await whatsAppAdapter.sendConfirmationReply({
        toPhoneE164: verification.phoneE164,
        text: replyText,
      });
    }

    const updated = await db.codVerification.update({
      where: { id: verification.id },
      data: {
        status: "VERIFIED",
        resolvedAt: new Date(),
      },
    });

    await db.auditLog.create({
      data: {
        shopId,
        actorType: "BUYER",
        action: "ORDER_VERIFIED",
        targetId: verification.id,
        metadataJson: JSON.stringify({
          shopifyOrderName: verification.shopifyOrderName,
          replySource,
        }),
      },
    });

    return {
      action: "VERIFIED",
      verificationId: updated.id,
      status: updated.status,
    };
  }

  // Handle Cancellation
  if (decision === "CANCEL") {
    if (!canTransition(verification.status, "CANCELLED_BY_BUYER")) {
      return { action: "INVALID_TRANSITION" };
    }

    if (shop.buyerCancelAction === "AUTO_CANCEL_RESTOCK") {
      await shopifyAdapter.cancelAndRestockOrder({
        shopDomain: shop.shopDomain,
        orderId: verification.shopifyOrderId,
        reason: "Customer cancelled COD order via WhatsApp",
      });

      await shopifyAdapter.updateOrderTags({
        shopDomain: shop.shopDomain,
        orderId: verification.shopifyOrderId,
        tagsToAdd: ["COD_CANCELLED"],
        tagsToRemove: ["COD_PENDING", "COD_NEEDS_REVIEW"],
      });
    } else {
      // KEEP_ON_HOLD
      await shopifyAdapter.updateOrderTags({
        shopDomain: shop.shopDomain,
        orderId: verification.shopifyOrderId,
        tagsToAdd: ["COD_CANCELLED_ON_HOLD"],
        tagsToRemove: ["COD_PENDING"],
      });
    }

    const updated = await db.codVerification.update({
      where: { id: verification.id },
      data: {
        status: "CANCELLED_BY_BUYER",
        resolvedAt: new Date(),
      },
    });

    await db.auditLog.create({
      data: {
        shopId,
        actorType: "BUYER",
        action: "ORDER_CANCELLED_BY_BUYER",
        targetId: verification.id,
        metadataJson: JSON.stringify({
          shopifyOrderName: verification.shopifyOrderName,
          replySource,
          actionTaken: shop.buyerCancelAction,
        }),
      },
    });

    return {
      action: "CANCELLED_BY_BUYER",
      verificationId: updated.id,
      status: updated.status,
    };
  }

  return { action: "UNHANDLED_DECISION" };
}

/**
 * Manually approves and verifies an order from the Merchant Admin.
 */
export async function manualApprove(
  shopId: string,
  verificationId: string,
  db: PrismaClient = prisma
) {
  const shop = await db.shop.findUnique({ where: { id: shopId } });
  if (!shop) throw new Error(`Shop ${shopId} not found`);

  const verification = await db.codVerification.findFirst({
    where: { id: verificationId, shopId },
  });

  if (!verification) {
    throw new Error(`Verification ${verificationId} not found`);
  }

  if (isTerminalStatus(verification.status)) {
    return { action: "IGNORED_TERMINAL", status: verification.status };
  }

  const shopifyAdapter = getShopifyAdapter();

  if (verification.holdHandle) {
    const foIds = JSON.parse(verification.fulfillmentOrderIdsJson || "[]");
    await shopifyAdapter.releaseFulfillmentHold({
      shopDomain: shop.shopDomain,
      holdHandle: verification.holdHandle,
      fulfillmentOrderIds: foIds,
    });

    await shopifyAdapter.updateOrderTags({
      shopDomain: shop.shopDomain,
      orderId: verification.shopifyOrderId,
      tagsToAdd: ["COD_VERIFIED"],
      tagsToRemove: ["COD_PENDING", "COD_NEEDS_REVIEW"],
    });
  }

  const updated = await db.codVerification.update({
    where: { id: verification.id },
    data: {
      status: "VERIFIED",
      resolvedAt: new Date(),
    },
  });

  await db.auditLog.create({
    data: {
      shopId,
      actorType: "MERCHANT",
      action: "MANUAL_APPROVAL",
      targetId: verification.id,
      metadataJson: JSON.stringify({
        shopifyOrderName: verification.shopifyOrderName,
      }),
    },
  });

  return {
    action: "VERIFIED",
    verificationId: updated.id,
    status: updated.status,
  };
}

/**
 * Manually cancels and marks an order as cancelled from Merchant Admin.
 */
export async function manualCancel(
  shopId: string,
  verificationId: string,
  db: PrismaClient = prisma
) {
  const shop = await db.shop.findUnique({ where: { id: shopId } });
  if (!shop) throw new Error(`Shop ${shopId} not found`);

  const verification = await db.codVerification.findFirst({
    where: { id: verificationId, shopId },
  });

  if (!verification) {
    throw new Error(`Verification ${verificationId} not found`);
  }

  if (isTerminalStatus(verification.status)) {
    return { action: "IGNORED_TERMINAL", status: verification.status };
  }

  const shopifyAdapter = getShopifyAdapter();

  await shopifyAdapter.cancelAndRestockOrder({
    shopDomain: shop.shopDomain,
    orderId: verification.shopifyOrderId,
    reason: "Merchant manually cancelled COD order",
  });

  await shopifyAdapter.updateOrderTags({
    shopDomain: shop.shopDomain,
    orderId: verification.shopifyOrderId,
    tagsToAdd: ["COD_CANCELLED"],
    tagsToRemove: ["COD_PENDING", "COD_NEEDS_REVIEW"],
  });

  const updated = await db.codVerification.update({
    where: { id: verification.id },
    data: {
      status: "CANCELLED_BY_BUYER",
      resolvedAt: new Date(),
    },
  });

  await db.auditLog.create({
    data: {
      shopId,
      actorType: "MERCHANT",
      action: "MANUAL_CANCEL",
      targetId: verification.id,
      metadataJson: JSON.stringify({
        shopifyOrderName: verification.shopifyOrderName,
      }),
    },
  });

  return {
    action: "CANCELLED_BY_BUYER",
    verificationId: updated.id,
    status: updated.status,
  };
}

/**
 * Manually resends a WhatsApp verification message to the buyer.
 * Enforces a strict maximum of 1 manual resend per order.
 */
export async function manualResend(
  shopId: string,
  verificationId: string,
  db: PrismaClient = prisma
) {
  const shop = await db.shop.findUnique({ where: { id: shopId } });
  if (!shop) throw new Error(`Shop ${shopId} not found`);

  const verification = await db.codVerification.findFirst({
    where: { id: verificationId, shopId },
  });

  if (!verification) {
    throw new Error(`Verification ${verificationId} not found`);
  }

  if (verification.manualResendCount >= 1) {
    throw new Error("Maximum manual resend limit reached (max 1)");
  }

  if (isTerminalStatus(verification.status)) {
    return { success: false, reason: "TERMINAL_STATE" };
  }

  if (!verification.phoneE164) {
    return { success: false, reason: "NO_VALID_PHONE" };
  }

  const whatsAppAdapter = getWhatsAppAdapter();
  const template = renderVerificationTemplate(
    {
      verificationId: verification.id,
      customerFirstName: verification.customerFirstName,
      shopifyOrderName: verification.shopifyOrderName,
      orderTotal: verification.orderTotal,
      currencyCode: verification.currencyCode,
      shopName: shop.shopDomain,
    },
    (verification.languageUsed as TemplateLanguage) || "en"
  );

  const sendResult = await whatsAppAdapter.sendVerificationTemplate({
    toPhoneE164: verification.phoneE164,
    template,
  });

  const updated = await db.codVerification.update({
    where: { id: verification.id },
    data: {
      manualResendCount: verification.manualResendCount + 1,
      whatsappMessageId: sendResult.whatsappMessageId,
      lastRenderedMessage: template.body,
    },
  });

  await db.usageEvent.create({
    data: {
      shopId,
      verificationId: verification.id,
      eventType: "MANUAL_RESEND",
      billingPeriod: getCurrentBillingPeriod(),
    },
  });

  await db.auditLog.create({
    data: {
      shopId,
      actorType: "MERCHANT",
      action: "MANUAL_RESEND",
      targetId: verification.id,
      metadataJson: JSON.stringify({
        shopifyOrderName: verification.shopifyOrderName,
        whatsappMessageId: sendResult.whatsappMessageId,
      }),
    },
  });

  return {
    success: true,
    verificationId: updated.id,
    manualResendCount: updated.manualResendCount,
  };
}

/**
 * Executes scheduled reminder notification or timeout resolution for pending orders.
 */
export async function processReminderOrTimeout(
  shopId: string,
  verificationId: string,
  stage: "REMINDER" | "TIMEOUT",
  db: PrismaClient = prisma
) {
  const shop = await db.shop.findUnique({ where: { id: shopId } });
  if (!shop) throw new Error(`Shop ${shopId} not found`);

  const verification = await db.codVerification.findFirst({
    where: { id: verificationId, shopId },
  });

  if (!verification) {
    throw new Error(`Verification ${verificationId} not found`);
  }

  if (verification.status !== "PENDING") {
    return {
      action: "SKIPPED_NOT_PENDING",
      status: verification.status,
    };
  }

  if (stage === "REMINDER") {
    if (verification.reminderSentAt) {
      return { action: "ALREADY_SENT" };
    }

    if (!verification.phoneE164) {
      return { action: "SKIPPED_NO_PHONE" };
    }

    const whatsAppAdapter = getWhatsAppAdapter();
    const template = renderReminderTemplate(
      {
        verificationId: verification.id,
        customerFirstName: verification.customerFirstName,
        shopifyOrderName: verification.shopifyOrderName,
        orderTotal: verification.orderTotal,
        currencyCode: verification.currencyCode,
        shopName: shop.shopDomain,
      },
      (verification.languageUsed as TemplateLanguage) || "en"
    );

    await whatsAppAdapter.sendReminderTemplate({
      toPhoneE164: verification.phoneE164,
      template,
    });

    const updated = await db.codVerification.update({
      where: { id: verification.id },
      data: {
        reminderSentAt: new Date(),
      },
    });

    await db.usageEvent.create({
      data: {
        shopId,
        verificationId: verification.id,
        eventType: "REMINDER_MESSAGE",
        billingPeriod: getCurrentBillingPeriod(),
      },
    });

    await db.auditLog.create({
      data: {
        shopId,
        actorType: "SYSTEM",
        action: "REMINDER_SENT",
        targetId: verification.id,
        metadataJson: JSON.stringify({
          shopifyOrderName: verification.shopifyOrderName,
        }),
      },
    });

    return {
      action: "REMINDER_SENT",
      verificationId: updated.id,
    };
  }

  if (stage === "TIMEOUT") {
    const shopifyAdapter = getShopifyAdapter();

    if (shop.timeoutAction === "AUTO_CANCEL_RESTOCK") {
      await shopifyAdapter.cancelAndRestockOrder({
        shopDomain: shop.shopDomain,
        orderId: verification.shopifyOrderId,
        reason: "COD verification timed out with no response",
      });

      await shopifyAdapter.updateOrderTags({
        shopDomain: shop.shopDomain,
        orderId: verification.shopifyOrderId,
        tagsToAdd: ["COD_TIMEOUT_CANCELLED"],
        tagsToRemove: ["COD_PENDING"],
      });
    } else {
      // KEEP_ON_HOLD
      await shopifyAdapter.updateOrderTags({
        shopDomain: shop.shopDomain,
        orderId: verification.shopifyOrderId,
        tagsToAdd: ["COD_TIMEOUT_HOLD"],
        tagsToRemove: ["COD_PENDING"],
      });
    }

    const updated = await db.codVerification.update({
      where: { id: verification.id },
      data: {
        status: "CANCELLED_TIMEOUT",
        resolvedAt: new Date(),
      },
    });

    await db.auditLog.create({
      data: {
        shopId,
        actorType: "SYSTEM",
        action: "TIMEOUT_ACTION_EXECUTED",
        targetId: verification.id,
        metadataJson: JSON.stringify({
          shopifyOrderName: verification.shopifyOrderName,
          timeoutAction: shop.timeoutAction,
        }),
      },
    });

    return {
      action: "CANCELLED_TIMEOUT",
      verificationId: updated.id,
      status: updated.status,
    };
  }

  return { action: "UNKNOWN_STAGE" };
}
