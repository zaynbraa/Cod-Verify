import type { ShopifyAdapter, FulfillmentHoldResult } from "./types.server";
import { piiLogger } from "../security/pii-logger.server";

export class MockShopifyAdapter implements ShopifyAdapter {
  async applyFulfillmentHold(params: {
    shopDomain: string;
    orderId: string;
    reasonNotes?: string;
  }): Promise<FulfillmentHoldResult> {
    const holdHandle = `mock_hold_${params.orderId}_${Date.now()}`;
    const fulfillmentOrderIds = [`mock_fo_${params.orderId}_1`];

    piiLogger.info("[MockShopifyAdapter] Applied fulfillment hold", {
      shopDomain: params.shopDomain,
      orderId: params.orderId,
      holdHandle,
      fulfillmentOrderIds,
    });

    return {
      holdHandle,
      fulfillmentOrderIds,
    };
  }

  async releaseFulfillmentHold(params: {
    shopDomain: string;
    holdHandle: string;
    fulfillmentOrderIds: string[];
  }): Promise<boolean> {
    piiLogger.info("[MockShopifyAdapter] Released fulfillment hold", {
      shopDomain: params.shopDomain,
      holdHandle: params.holdHandle,
      fulfillmentOrderIds: params.fulfillmentOrderIds,
    });

    return true;
  }

  async updateOrderTags(params: {
    shopDomain: string;
    orderId: string;
    tagsToAdd: string[];
    tagsToRemove?: string[];
  }): Promise<boolean> {
    piiLogger.info("[MockShopifyAdapter] Updated order tags", {
      shopDomain: params.shopDomain,
      orderId: params.orderId,
      tagsToAdd: params.tagsToAdd,
      tagsToRemove: params.tagsToRemove,
    });

    return true;
  }

  async cancelAndRestockOrder(params: {
    shopDomain: string;
    orderId: string;
    reason: string;
  }): Promise<boolean> {
    piiLogger.info("[MockShopifyAdapter] Cancelled and restocked order", {
      shopDomain: params.shopDomain,
      orderId: params.orderId,
      reason: params.reason,
    });

    return true;
  }
}

export const mockShopifyAdapter = new MockShopifyAdapter();
