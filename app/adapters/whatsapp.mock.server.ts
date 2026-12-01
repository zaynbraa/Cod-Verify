import type { WhatsAppAdapter, SendMessageResult } from "./types.server";
import type { RenderedTemplate } from "../domain/templates.server";
import { piiLogger } from "../security/pii-logger.server";

export class MockWhatsAppAdapter implements WhatsAppAdapter {
  private generateMockMessageId(): string {
    const randomHex = Math.random().toString(36).substring(2, 12).toUpperCase();
    return `wamid.HBgM${Date.now()}${randomHex}==`;
  }

  async sendVerificationTemplate(params: {
    toPhoneE164: string;
    template: RenderedTemplate;
  }): Promise<SendMessageResult> {
    const whatsappMessageId = this.generateMockMessageId();

    piiLogger.info("[MockWhatsAppAdapter] Sent verification template", {
      phone: params.toPhoneE164,
      language: params.template.language,
      buttonCount: params.template.buttons.length,
      whatsappMessageId,
    });

    return { whatsappMessageId };
  }

  async sendReminderTemplate(params: {
    toPhoneE164: string;
    template: RenderedTemplate;
  }): Promise<SendMessageResult> {
    const whatsappMessageId = this.generateMockMessageId();

    piiLogger.info("[MockWhatsAppAdapter] Sent reminder template", {
      phone: params.toPhoneE164,
      language: params.template.language,
      whatsappMessageId,
    });

    return { whatsappMessageId };
  }

  async sendConfirmationReply(params: {
    toPhoneE164: string;
    text: string;
  }): Promise<SendMessageResult> {
    const whatsappMessageId = this.generateMockMessageId();

    piiLogger.info("[MockWhatsAppAdapter] Sent confirmation reply", {
      phone: params.toPhoneE164,
      whatsappMessageId,
    });

    return { whatsappMessageId };
  }
}

export const mockWhatsAppAdapter = new MockWhatsAppAdapter();
