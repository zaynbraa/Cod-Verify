export interface OrderPaymentInfo {
  financialStatus?: string | null;
  paymentGatewayNames?: string[] | string | null;
}

/**
 * Detects whether an incoming Shopify order is a Cash-on-Delivery (COD) order.
 * Returns true strictly if:
 * 1. financialStatus is "PENDING" (case-insensitive)
 * 2. At least one payment gateway name contains a keyword from shop.codKeywords
 *    (case-insensitive substring match, supporting English and Arabic).
 */
export function isCodOrder(
  order: OrderPaymentInfo,
  codKeywords: string[] = ["cash on delivery", "cod", "الدفع عند الاستلام"]
): boolean {
  if (!order.financialStatus || order.financialStatus.trim().toUpperCase() !== "PENDING") {
    return false;
  }

  let gateways: string[] = [];
  if (Array.isArray(order.paymentGatewayNames)) {
    gateways = order.paymentGatewayNames;
  } else if (typeof order.paymentGatewayNames === "string") {
    gateways = [order.paymentGatewayNames];
  }

  if (gateways.length === 0) {
    return false;
  }

  const normalizedKeywords = codKeywords
    .filter((kw) => typeof kw === "string" && kw.trim().length > 0)
    .map((kw) => kw.trim().toLowerCase());

  if (normalizedKeywords.length === 0) {
    return false;
  }

  return gateways.some((gateway) => {
    if (!gateway) return false;
    const lowerGateway = gateway.trim().toLowerCase();
    return normalizedKeywords.some((keyword) => lowerGateway.includes(keyword));
  });
}
