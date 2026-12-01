import type { ShopifyAdapter, WhatsAppAdapter } from "./types.server";
import { mockShopifyAdapter } from "./shopify.mock.server";
import { mockWhatsAppAdapter } from "./whatsapp.mock.server";

export * from "./types.server";
export * from "./shopify.mock.server";
export * from "./whatsapp.mock.server";

export function getShopifyAdapter(): ShopifyAdapter {
  const mode = process.env.APP_MODE || "prototype";
  if (mode === "prototype") {
    return mockShopifyAdapter;
  }
  throw new Error("Live adapters not wired yet (Stage 2)");
}

export function getWhatsAppAdapter(): WhatsAppAdapter {
  const mode = process.env.APP_MODE || "prototype";
  if (mode === "prototype") {
    return mockWhatsAppAdapter;
  }
  throw new Error("Live adapters not wired yet (Stage 2)");
}
