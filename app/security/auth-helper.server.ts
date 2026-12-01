/**
 * Returns true strictly when running in prototype mode with the local preview bypass flag enabled in non-production.
 */
export function isLocalPreviewMode(): boolean {
  return (
    process.env.APP_MODE === "prototype" &&
    process.env.LOCAL_PREVIEW_BYPASS === "true" &&
    process.env.NODE_ENV !== "production"
  );
}

/**
 * Centralized admin authentication wrapper.
 * In local preview mode, returns a mock session for "preview-store.myshopify.com".
 * In production or normal development, delegates directly to Shopify's authenticate.admin(request).
 */
export async function requireAdminSession(request: Request) {
  if (isLocalPreviewMode()) {
    return {
      session: {
        shop: "preview-store.myshopify.com",
      },
      admin: {} as any,
    };
  }
  const { authenticate } = await import("../shopify.server");
  return await authenticate.admin(request);
}
