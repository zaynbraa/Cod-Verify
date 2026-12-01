import type { RenderedTemplate } from "../domain/templates.server";

export interface FulfillmentHoldResult {
  holdHandle: string;
  fulfillmentOrderIds: string[];
}

export interface ShopifyAdapter {
  applyFulfillmentHold(params: {
    shopDomain: string;
    orderId: string;
    reasonNotes?: string;
  }): Promise<FulfillmentHoldResult>;

  releaseFulfillmentHold(params: {
    shopDomain: string;
    holdHandle: string;
    fulfillmentOrderIds: string[];
  }): Promise<boolean>;

  updateOrderTags(params: {
    shopDomain: string;
    orderId: string;
    tagsToAdd: string[];
    tagsToRemove?: string[];
  }): Promise<boolean>;

  cancelAndRestockOrder(params: {
    shopDomain: string;
    orderId: string;
    reason: string;
  }): Promise<boolean>;
}

export interface SendMessageResult {
  whatsappMessageId: string;
}

export interface WhatsAppAdapter {
  sendVerificationTemplate(params: {
    toPhoneE164: string;
    template: RenderedTemplate;
  }): Promise<SendMessageResult>;

  sendReminderTemplate(params: {
    toPhoneE164: string;
    template: RenderedTemplate;
  }): Promise<SendMessageResult>;

  sendConfirmationReply(params: {
    toPhoneE164: string;
    text: string;
  }): Promise<SendMessageResult>;
}
