import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { z } from "zod";
import prisma from "../db.server";
import { requireAdminSession } from "../security/auth-helper.server";
import { getOrCreateShop } from "../security/tenant-db.server";
import {
  handleIncomingOrder,
  handleBuyerReply,
  processReminderOrTimeout,
} from "../domain/verification.service";

// ---------------------------------------------------------------------------
// Prototype Environment Guard
// ---------------------------------------------------------------------------

function assertPrototypeMode() {
  if (process.env.APP_MODE !== "prototype" || process.env.NODE_ENV === "production") {
    throw new Response("Not Found", { status: 404 });
  }
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const createPresetOrderSchema = z.object({
  intent: z.literal("create_preset_order"),
  preset: z.enum(["uae_ar", "ksa_en", "invalid_phone", "bot_burst"]),
});

const simulateReplySchema = z.object({
  intent: z.literal("simulate_reply"),
  verificationId: z.string().min(1),
  mode: z.enum(["button_confirm", "button_cancel", "free_text"]),
  text: z.string().optional(),
});

const simulateStageSchema = z.object({
  intent: z.literal("simulate_stage"),
  verificationId: z.string().min(1),
  stage: z.enum(["REMINDER", "TIMEOUT"]),
});

const resetDemoSchema = z.object({
  intent: z.literal("reset_demo"),
});

const simulatorActionSchema = z.discriminatedUnion("intent", [
  createPresetOrderSchema,
  simulateReplySchema,
  simulateStageSchema,
  resetDemoSchema,
]);

// ---------------------------------------------------------------------------
// Loader
// ---------------------------------------------------------------------------

export const loader = async ({ request }: LoaderFunctionArgs) => {
  assertPrototypeMode();
  await requireAdminSession(request);
  return { status: "ok", mode: "prototype" };
};

// ---------------------------------------------------------------------------
// Action
// ---------------------------------------------------------------------------

export const action = async ({ request }: ActionFunctionArgs) => {
  assertPrototypeMode();
  const { session } = await requireAdminSession(request);
  const shop = await getOrCreateShop(session.shop);

  const formData = await request.formData();
  const raw = Object.fromEntries(formData);
  const parsed = simulatorActionSchema.safeParse(raw);

  if (!parsed.success) {
    return {
      error: "Simulator validation failed",
      issues: parsed.error.issues,
    };
  }

  const data = parsed.data;

  // 1. Create Preset Orders
  if (data.intent === "create_preset_order") {
    const timestamp = Date.now();
    const orderNum = Math.floor(1000 + (timestamp % 9000));

    if (data.preset === "uae_ar") {
      const result = await handleIncomingOrder(shop.id, {
        shopifyOrderId: `sim_uae_${timestamp}`,
        shopifyOrderName: `#${orderNum}`,
        customerFirstName: "أحمد",
        rawPhone: "٠٥٠١٢٣٤٥٦٧",
        shippingCountryCode: "AE",
        customerLocale: "ar",
        paymentGatewayNames: ["الدفع عند الاستلام"],
        financialStatus: "PENDING",
        orderTotal: 245,
        currencyCode: "AED",
      });
      return { success: true, preset: "uae_ar", result };
    }

    if (data.preset === "ksa_en") {
      const result = await handleIncomingOrder(shop.id, {
        shopifyOrderId: `sim_ksa_${timestamp}`,
        shopifyOrderName: `#${orderNum}`,
        customerFirstName: "Sara",
        rawPhone: "+966 055 987 6543",
        shippingCountryCode: "SA",
        customerLocale: "en",
        paymentGatewayNames: ["Cash on Delivery"],
        financialStatus: "PENDING",
        orderTotal: 320,
        currencyCode: "SAR",
      });
      return { success: true, preset: "ksa_en", result };
    }

    if (data.preset === "invalid_phone") {
      const result = await handleIncomingOrder(shop.id, {
        shopifyOrderId: `sim_inv_${timestamp}`,
        shopifyOrderName: `#${orderNum}`,
        customerFirstName: "Bad Number Buyer",
        rawPhone: "12345",
        shippingCountryCode: "AE",
        customerLocale: "en",
        paymentGatewayNames: ["COD"],
        financialStatus: "PENDING",
        orderTotal: 150,
        currencyCode: "AED",
      });
      return { success: true, preset: "invalid_phone", result };
    }

    if (data.preset === "bot_burst") {
      const results = [];
      const botPhone = "+971521112233";

      for (let i = 1; i <= 5; i++) {
        const res = await handleIncomingOrder(shop.id, {
          shopifyOrderId: `sim_bot_${timestamp}_${i}`,
          shopifyOrderName: `#${orderNum + i}`,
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

      return { success: true, preset: "bot_burst", results };
    }
  }

  // 2. Simulate Buyer Reply
  if (data.intent === "simulate_reply") {
    if (data.mode === "button_confirm") {
      const result = await handleBuyerReply(shop.id, {
        buttonPayload: `confirm:${data.verificationId}`,
      });
      return { success: true, mode: "button_confirm", result };
    }

    if (data.mode === "button_cancel") {
      const result = await handleBuyerReply(shop.id, {
        buttonPayload: `cancel:${data.verificationId}`,
      });
      return { success: true, mode: "button_cancel", result };
    }

    if (data.mode === "free_text") {
      const verification = await prisma.codVerification.findFirst({
        where: { id: data.verificationId, shopId: shop.id },
      });

      if (!verification || !verification.phoneE164) {
        return { error: "Verification not found or missing valid phone" };
      }

      const result = await handleBuyerReply(shop.id, {
        rawPhone: verification.phoneE164,
        textBody: data.text || "",
      });

      return { success: true, mode: "free_text", result };
    }
  }

  // 3. Simulate Reminder or Timeout
  if (data.intent === "simulate_stage") {
    const result = await processReminderOrTimeout(
      shop.id,
      data.verificationId,
      data.stage
    );
    return { success: true, stage: data.stage, result };
  }

  // 4. Reset Demo Data
  if (data.intent === "reset_demo") {
    await prisma.usageEvent.deleteMany({ where: { shopId: shop.id } });
    await prisma.auditLog.deleteMany({ where: { shopId: shop.id } });
    await prisma.codVerification.deleteMany({ where: { shopId: shop.id } });

    await prisma.auditLog.create({
      data: {
        shopId: shop.id,
        actorType: "MERCHANT",
        action: "DEMO_DATA_RESET",
      },
    });

    return { success: true, intent: "reset_demo" };
  }

  return { error: "Unknown simulator intent" };
};
