import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { isLocalPreviewMode, requireAdminSession } from "../app/security/auth-helper.server";

describe("Security: Auth Helper & Local Preview Mode", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("returns true only when APP_MODE=prototype, LOCAL_PREVIEW_BYPASS=true, and NODE_ENV!=production", () => {
    process.env.APP_MODE = "prototype";
    process.env.LOCAL_PREVIEW_BYPASS = "true";
    process.env.NODE_ENV = "development";

    expect(isLocalPreviewMode()).toBe(true);
  });

  it("returns false if APP_MODE is not prototype", () => {
    process.env.APP_MODE = "production";
    process.env.LOCAL_PREVIEW_BYPASS = "true";
    process.env.NODE_ENV = "development";

    expect(isLocalPreviewMode()).toBe(false);
  });

  it("returns false if LOCAL_PREVIEW_BYPASS is not 'true'", () => {
    process.env.APP_MODE = "prototype";
    process.env.LOCAL_PREVIEW_BYPASS = "false";
    process.env.NODE_ENV = "development";

    expect(isLocalPreviewMode()).toBe(false);

    delete process.env.LOCAL_PREVIEW_BYPASS;
    expect(isLocalPreviewMode()).toBe(false);
  });

  it("returns false if NODE_ENV is production", () => {
    process.env.APP_MODE = "prototype";
    process.env.LOCAL_PREVIEW_BYPASS = "true";
    process.env.NODE_ENV = "production";

    expect(isLocalPreviewMode()).toBe(false);
  });

  it("returns mock session for preview-store.myshopify.com in local preview mode", async () => {
    process.env.APP_MODE = "prototype";
    process.env.LOCAL_PREVIEW_BYPASS = "true";
    process.env.NODE_ENV = "development";

    const mockRequest = new Request("http://localhost:5173/app");
    const result = await requireAdminSession(mockRequest);

    expect(result.session.shop).toBe("preview-store.myshopify.com");
  });
});
