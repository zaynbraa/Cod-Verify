export type TemplateLanguage = "en" | "ar" | "bilingual";

export interface TemplateButton {
  type: "QUICK_REPLY";
  text: string;
  payload: string;
}

export interface RenderedTemplate {
  language: TemplateLanguage;
  body: string;
  buttons: [TemplateButton, TemplateButton];
}

export interface TemplateContext {
  verificationId: string;
  customerFirstName?: string | null;
  shopifyOrderName: string;
  orderTotal: number | string;
  currencyCode: string;
  shopName?: string | null;
}

/**
 * Resolves the effective template language based on shop configuration,
 * customer locale, bilingual approval status, and mock mode.
 */
export function resolveTemplateLanguage(options: {
  languageMode?: string | null;
  customerLocale?: string | null;
  bilingualApproved?: boolean;
  isMockMode?: boolean;
}): TemplateLanguage {
  const mode = (options.languageMode || "AUTO").toUpperCase();
  const isArabicLocale = Boolean(
    options.customerLocale?.trim().toLowerCase().startsWith("ar")
  );

  if (mode === "AR") {
    return "ar";
  }

  if (mode === "EN") {
    return "en";
  }

  if (mode === "BILINGUAL") {
    if (options.bilingualApproved || options.isMockMode) {
      return "bilingual";
    }
    // If bilingual not approved, fallback based on locale
    return isArabicLocale ? "ar" : "en";
  }

  // Default AUTO
  return isArabicLocale ? "ar" : "en";
}

/**
 * Renders the initial WhatsApp COD verification template with quick-reply buttons.
 */
export function renderVerificationTemplate(
  context: TemplateContext,
  language: TemplateLanguage
): RenderedTemplate {
  const name = context.customerFirstName?.trim() || "Customer";
  const nameAr = context.customerFirstName?.trim() || "عميلنا العزيز";
  const store = context.shopName?.trim() || "Store";
  const total = typeof context.orderTotal === "number" ? context.orderTotal.toFixed(2) : context.orderTotal;

  if (language === "ar") {
    return {
      language: "ar",
      body: `مرحباً ${nameAr}، شكراً لطلبك ${context.shopifyOrderName} من ${store} بقيمة ${total} ${context.currencyCode}.\nيرجى تأكيد طلب الدفع عند الاستلام حتى نتمكن من تجهيزه وشحنه لك.`,
      buttons: [
        {
          type: "QUICK_REPLY",
          text: "تأكيد الطلب",
          payload: `confirm:${context.verificationId}`,
        },
        {
          type: "QUICK_REPLY",
          text: "إلغاء الطلب",
          payload: `cancel:${context.verificationId}`,
        },
      ],
    };
  }

  if (language === "bilingual") {
    return {
      language: "bilingual",
      body: `مرحباً ${nameAr}، شكراً لطلبك ${context.shopifyOrderName} بقيمة ${total} ${context.currencyCode}. يرجى تأكيد طلب الدفع عند الاستلام لنبدأ بالشحن.\n\nHello ${name}, thank you for your order ${context.shopifyOrderName} (${context.currencyCode} ${total}). Please confirm your cash-on-delivery order for dispatch.`,
      buttons: [
        {
          type: "QUICK_REPLY",
          text: "Confirm / تأكيد",
          payload: `confirm:${context.verificationId}`,
        },
        {
          type: "QUICK_REPLY",
          text: "Cancel / إلغاء",
          payload: `cancel:${context.verificationId}`,
        },
      ],
    };
  }

  // Default EN
  return {
    language: "en",
    body: `Hello ${name}, thank you for your order ${context.shopifyOrderName} at ${store} for ${context.currencyCode} ${total}.\nPlease confirm your cash-on-delivery order so we can prepare it for dispatch.`,
    buttons: [
      {
        type: "QUICK_REPLY",
        text: "Confirm Order",
        payload: `confirm:${context.verificationId}`,
      },
      {
        type: "QUICK_REPLY",
        text: "Cancel Order",
        payload: `cancel:${context.verificationId}`,
      },
    ],
  };
}

/**
 * Renders the WhatsApp COD reminder template for pending orders.
 */
export function renderReminderTemplate(
  context: TemplateContext,
  language: TemplateLanguage
): RenderedTemplate {
  const total = typeof context.orderTotal === "number" ? context.orderTotal.toFixed(2) : context.orderTotal;

  if (language === "ar") {
    return {
      language: "ar",
      body: `تذكير: طلبك ${context.shopifyOrderName} بقيمة ${total} ${context.currencyCode} بانتظار تأكيدك لإتمام الشحن.\nيرجى الضغط أدناه لتأكيد الطلب أو إلغائه.`,
      buttons: [
        {
          type: "QUICK_REPLY",
          text: "تأكيد الطلب",
          payload: `confirm:${context.verificationId}`,
        },
        {
          type: "QUICK_REPLY",
          text: "إلغاء الطلب",
          payload: `cancel:${context.verificationId}`,
        },
      ],
    };
  }

  if (language === "bilingual") {
    return {
      language: "bilingual",
      body: `تذكير: طلبك ${context.shopifyOrderName} معلق بانتظار التأكيد.\nReminder: Your order ${context.shopifyOrderName} (${context.currencyCode} ${total}) is awaiting your confirmation.`,
      buttons: [
        {
          type: "QUICK_REPLY",
          text: "Confirm / تأكيد",
          payload: `confirm:${context.verificationId}`,
        },
        {
          type: "QUICK_REPLY",
          text: "Cancel / إلغاء",
          payload: `cancel:${context.verificationId}`,
        },
      ],
    };
  }

  // Default EN
  return {
    language: "en",
    body: `Reminder: Your order ${context.shopifyOrderName} (${context.currencyCode} ${total}) is on hold awaiting confirmation.\nPlease click below to confirm or cancel your order.`,
    buttons: [
      {
        type: "QUICK_REPLY",
        text: "Confirm Order",
        payload: `confirm:${context.verificationId}`,
      },
      {
        type: "QUICK_REPLY",
        text: "Cancel Order",
        payload: `cancel:${context.verificationId}`,
      },
    ],
  };
}

/**
 * Renders confirmation acknowledgment text sent after buyer confirms.
 */
export function renderConfirmationReplyText(
  orderName: string,
  language: TemplateLanguage
): string {
  if (language === "ar") {
    return `شكراً لك! تم تأكيد طلبك ${orderName} وجاري تجهيزه للشحن.`;
  }
  if (language === "bilingual") {
    return `تم تأكيد طلبك ${orderName}! شكراً لك. / Your order ${orderName} has been confirmed! Thank you.`;
  }
  return `Thank you! Your order ${orderName} is confirmed and is now being processed for delivery.`;
}
