import { useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { useLoaderData, useFetcher } from "react-router";
import { z } from "zod";
import { requireAdminSession } from "../security/auth-helper.server";
import { getOrCreateShop, forTenant, parseCodKeywords } from "../security/tenant-db.server";
import {
  renderVerificationTemplate,
  type TemplateLanguage,
} from "../domain/templates.server";
import { getWhatsAppAdapter } from "../adapters/index.server";

// ---------------------------------------------------------------------------
// Action Schema & Handler
// ---------------------------------------------------------------------------

const saveSettingsSchema = z.object({
  intent: z.literal("save_settings"),
  isEnabled: z.preprocess((val) => val === "true" || val === "on" || val === true, z.boolean()),
  codKeywordsRaw: z.string().min(1),
  holdFulfillment: z.preprocess((val) => val === "true" || val === "on" || val === true, z.boolean()),
  languageMode: z.enum(["AUTO", "EN", "AR", "BILINGUAL"]),
  avgRtoCost: z.coerce.number().min(0).default(35),
  reminderAfterHours: z.coerce.number().int().min(1).max(72).default(4),
  timeoutAfterHours: z.coerce.number().int().min(1).max(168).default(24),
  buyerCancelAction: z.enum(["AUTO_CANCEL_RESTOCK", "KEEP_ON_HOLD"]),
  timeoutAction: z.enum(["KEEP_ON_HOLD", "AUTO_CANCEL_RESTOCK"]),
  sendConfirmReply: z.preprocess((val) => val === "true" || val === "on" || val === true, z.boolean()),
  maxOrdersPerPhonePerHour: z.coerce.number().int().min(1).max(50).default(2),
  maxMessagesPer10Min: z.coerce.number().int().min(1).max(500).default(30),
  repeatCancellerThreshold: z.coerce.number().int().min(1).max(50).default(2),
});

const actionIntentSchema = z.discriminatedUnion("intent", [
  z.object({ intent: z.literal("toggle_mock_whatsapp") }),
  z.object({ intent: z.literal("send_test_message") }),
  saveSettingsSchema,
]);

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await requireAdminSession(request);
  const shop = await getOrCreateShop(session.shop);
  const tenant = forTenant(shop.id);

  const formData = await request.formData();
  const raw = Object.fromEntries(formData);
  const parsed = actionIntentSchema.safeParse(raw);

  if (!parsed.success) {
    return { error: "Validation failed", issues: parsed.error.issues };
  }

  const data = parsed.data;

  // Enforce prototype mode guard on mock WhatsApp actions
  if (data.intent === "toggle_mock_whatsapp" || data.intent === "send_test_message") {
    if (process.env.APP_MODE !== "prototype" || process.env.NODE_ENV === "production") {
      throw new Response("Forbidden in production mode", { status: 403 });
    }
  }

  // Intent 1: Toggle Mock WhatsApp Connection
  if (data.intent === "toggle_mock_whatsapp") {
    const existing = await tenant.whatsApp.get();
    const willConnect = existing?.status !== "CONNECTED";

    await tenant.whatsApp.upsert({
      mode: "MOCK",
      status: willConnect ? "CONNECTED" : "DISCONNECTED",
      displayPhone: willConnect ? "+971 50 123 4567" : null,
      verifiedName: willConnect ? "COD Verify Demo Store" : null,
      phoneNumberId: willConnect ? `mock_pn_${shop.id}` : null,
      wabaId: willConnect ? `mock_waba_${shop.id}` : null,
      bilingualApproved: true,
    });

    await tenant.auditLogs.record(
      "MERCHANT",
      willConnect ? "WHATSAPP_CONNECTED" : "WHATSAPP_DISCONNECTED",
      shop.id,
      { mode: "MOCK" }
    );

    return { success: true, intent: "toggle_mock_whatsapp", connected: willConnect };
  }

  // Intent 2: Send Test Message
  if (data.intent === "send_test_message") {
    const waAdapter = getWhatsAppAdapter();
    const sampleTemplate = renderVerificationTemplate(
      {
        verificationId: "test-preview",
        customerFirstName: "Ahmed",
        shopifyOrderName: "#1001",
        orderTotal: 250,
        currencyCode: shop.currencyCode,
        shopName: shop.shopDomain,
      },
      "en"
    );

    const result = await waAdapter.sendVerificationTemplate({
      toPhoneE164: "+971501234567",
      template: sampleTemplate,
    });

    await tenant.auditLogs.record("MERCHANT", "TEST_MESSAGE_SENT", shop.id, {
      whatsappMessageId: result.whatsappMessageId,
    });

    return { success: true, intent: "send_test_message", messageId: result.whatsappMessageId };
  }

  // Intent 3: Save Settings
  if (data.intent === "save_settings") {
    const rawKeywords = data.codKeywordsRaw
      .split(",")
      .map((k) => k.trim())
      .filter((k) => k.length > 0);

    const codKeywordsJson = JSON.stringify(
      rawKeywords.length > 0 ? rawKeywords : ["cash on delivery", "cod", "الدفع عند الاستلام"]
    );

    await tenant.shop.update({
      isEnabled: data.isEnabled,
      codKeywordsJson,
      holdFulfillment: data.holdFulfillment,
      languageMode: data.languageMode,
      avgRtoCost: data.avgRtoCost,
      reminderAfterHours: data.reminderAfterHours,
      timeoutAfterHours: data.timeoutAfterHours,
      buyerCancelAction: data.buyerCancelAction,
      timeoutAction: data.timeoutAction,
      sendConfirmReply: data.sendConfirmReply,
      maxOrdersPerPhonePerHour: data.maxOrdersPerPhonePerHour,
      maxMessagesPer10Min: data.maxMessagesPer10Min,
      repeatCancellerThreshold: data.repeatCancellerThreshold,
    });

    await tenant.auditLogs.record("MERCHANT", "SETTINGS_UPDATED", shop.id);

    return { success: true, intent: "save_settings" };
  }

  return { error: "Unknown intent" };
};

// ---------------------------------------------------------------------------
// Loader
// ---------------------------------------------------------------------------

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await requireAdminSession(request);
  const shop = await getOrCreateShop(session.shop);
  const tenant = forTenant(shop.id);

  const whatsApp = await tenant.whatsApp.get();
  const codKeywords = parseCodKeywords(shop.codKeywordsJson);

  const sampleContext = {
    verificationId: "sample-preview-id",
    customerFirstName: "Ahmed",
    shopifyOrderName: "#1001",
    orderTotal: 250,
    currencyCode: shop.currencyCode,
    shopName: shop.shopDomain,
  };

  const samplePreviews = {
    en: renderVerificationTemplate(sampleContext, "en"),
    ar: renderVerificationTemplate(sampleContext, "ar"),
    bilingual: renderVerificationTemplate(sampleContext, "bilingual"),
  };

  return {
    shop,
    whatsApp,
    codKeywordsStr: codKeywords.join(", "),
    samplePreviews,
    isPrototypeMode: process.env.APP_MODE === "prototype" && process.env.NODE_ENV !== "production",
  };
};

// ---------------------------------------------------------------------------
// Component (Option A Redesign)
// ---------------------------------------------------------------------------

export default function AutomationScreen() {
  const { shop, whatsApp, codKeywordsStr, samplePreviews } = useLoaderData<typeof loader>();
  const settingsFetcher = useFetcher<typeof action>();
  const waFetcher = useFetcher<typeof action>();
  const testFetcher = useFetcher<typeof action>();

  // WhatsApp connection state (reactively updated if toggled via waFetcher)
  const isConnected =
    waFetcher.data?.connected !== undefined
      ? waFetcher.data.connected
      : whatsApp?.status === "CONNECTED";

  // Master enable toggle
  const [isEnabled, setIsEnabled] = useState(shop.isEnabled);

  // Language & Preview synchronization
  const [languageMode, setLanguageMode] = useState<string>(shop.languageMode);
  const [activePreview, setActivePreview] = useState<TemplateLanguage>(
    shop.languageMode === "AR" ? "ar" : shop.languageMode === "BILINGUAL" ? "bilingual" : "en"
  );

  const handleLanguageChange = (newLang: string) => {
    setLanguageMode(newLang);
    if (newLang === "AR") setActivePreview("ar");
    else if (newLang === "BILINGUAL") setActivePreview("bilingual");
    else setActivePreview("en");
  };

  // Card 3: Advanced Protection accordion state and live summary chips
  const [isAdvancedOpen, setIsAdvancedOpen] = useState(false);
  const [maxOrders, setMaxOrders] = useState(shop.maxOrdersPerPhonePerHour);
  const [burstCap, setBurstCap] = useState(shop.maxMessagesPer10Min);
  const [cancellerThresh, setCancellerThresh] = useState(shop.repeatCancellerThreshold);
  const [avgRto, setAvgRto] = useState(shop.avgRtoCost);

  const currentPreview = samplePreviews[activePreview];

  return (
    <s-page heading="Automation & WhatsApp">
      {/* Primary Action Button pinned to Page Header */}
      <s-button
        slot="primary-action"
        variant="primary"
        onClick={() => {
          const form = document.getElementById("automation-settings-form") as HTMLFormElement;
          form?.requestSubmit();
        }}
      >
        {settingsFetcher.state === "submitting" ? "Saving..." : "Save changes"}
      </s-button>

      {/* Notifications */}
      {settingsFetcher.data?.intent === "save_settings" && settingsFetcher.data.success && (
        <s-banner tone="success" heading="Settings Saved">
          <s-paragraph>Automation and verification rules updated successfully.</s-paragraph>
        </s-banner>
      )}

      {settingsFetcher.data?.error && (
        <s-banner tone="critical" heading="Save Failed">
          <s-paragraph>
            {settingsFetcher.data.issues?.map((i) => i.message).join(", ") || settingsFetcher.data.error}
          </s-paragraph>
        </s-banner>
      )}

      <style
        dangerouslySetInnerHTML={{
          __html: `
        .automation-grid {
          display: grid;
          grid-template-columns: minmax(0, 1.65fr) minmax(300px, 1fr);
          gap: 20px;
          align-items: start;
        }
        @media (max-width: 900px) {
          .automation-grid {
            grid-template-columns: 1fr;
          }
        }
        .form-row-2col {
          display: grid;
          grid-template-columns: 1fr 1fr;
          gap: 16px;
        }
        @media (max-width: 600px) {
          .form-row-2col {
            grid-template-columns: 1fr;
          }
        }
      `,
        }}
      />

      <div className="automation-grid">
        {/* =================================================================== */}
        {/* LEFT COLUMN: Main Settings Form                                      */}
        {/* =================================================================== */}
        <div style={{ display: "flex", flexDirection: "column", gap: "20px" }}>
          {/* Card 1 — Status & WhatsApp Connection */}
          <s-section heading="Status & WhatsApp Connection">
            <s-stack direction="block" gap="base">
              {/* Master verification toggle row */}
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingBottom: "12px",
                  borderBottom: "1px solid #ebebeb",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                  <s-checkbox
                    label="Enable automatic COD verification"
                    checked={isEnabled}
                    onChange={(e: any) => setIsEnabled(e.target.checked)}
                  />
                </div>
                <s-badge tone={isEnabled ? "success" : "neutral"}>
                  {isEnabled ? "Active" : "Paused"}
                </s-badge>
              </div>

              {/* WhatsApp connection status row */}
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                  gap: "12px",
                  paddingTop: "4px",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                  <s-badge tone={isConnected ? "success" : "neutral"}>
                    {isConnected ? "Connected" : "Disconnected"}
                  </s-badge>
                  <span style={{ fontSize: "13px", color: "#4a4a4a" }}>
                    {isConnected
                      ? `${whatsApp?.verifiedName || "COD Verify Demo Store"} (${whatsApp?.displayPhone || "+971 50 123 4567"})`
                      : "No WhatsApp Business API connected"}
                  </span>
                </div>

                {/* Independent Fetcher for WhatsApp Connection Toggle */}
                <s-button
                  variant={isConnected ? "secondary" : "primary"}
                  onClick={() =>
                    waFetcher.submit(
                      { intent: "toggle_mock_whatsapp" },
                      { method: "POST" }
                    )
                  }
                >
                  {isConnected ? "Disconnect WhatsApp" : "Connect Mock WhatsApp"}
                </s-button>
              </div>
            </s-stack>
          </s-section>

          {/* Form wrapper for Card 2 & Card 3 */}
          <settingsFetcher.Form id="automation-settings-form" method="POST">
            <input type="hidden" name="intent" value="save_settings" />
            <input type="hidden" name="isEnabled" value={String(isEnabled)} />

            <div style={{ display: "flex", flexDirection: "column", gap: "20px" }}>
              {/* Card 2 — Verification & Timing Rules */}
              <s-section heading="Verification & Timing Rules">
                <s-stack direction="block" gap="base">
                  {/* Row 1: Language | COD Keywords */}
                  <div className="form-row-2col">
                    <s-select
                      label="Verification language"
                      name="languageMode"
                      value={languageMode}
                      onChange={(e: any) => handleLanguageChange(e.target.value)}
                    >
                      <s-option value="AUTO">Automatic (Customer locale)</s-option>
                      <s-option value="EN">English</s-option>
                      <s-option value="AR">Arabic (العربية)</s-option>
                      <s-option value="BILINGUAL">Bilingual (AR + EN)</s-option>
                    </s-select>

                    <s-text-field
                      label="COD trigger keywords"
                      name="codKeywordsRaw"
                      value={codKeywordsStr}
                      details="Comma-separated payment method names to intercept."
                    />
                  </div>

                  {/* Row 2: Reminder | Timeout */}
                  <div className="form-row-2col">
                    <s-number-field
                      label="Send reminder after (hours)"
                      name="reminderAfterHours"
                      value={String(shop.reminderAfterHours)}
                    />

                    <s-number-field
                      label="Timeout after (hours)"
                      name="timeoutAfterHours"
                      value={String(shop.timeoutAfterHours)}
                    />
                  </div>

                  {/* Row 3: When buyer cancels | When buyer doesn't respond */}
                  <div className="form-row-2col">
                    <s-select
                      label="When buyer cancels"
                      name="buyerCancelAction"
                      value={shop.buyerCancelAction}
                    >
                      <s-option value="AUTO_CANCEL_RESTOCK">Auto-cancel order & restock</s-option>
                      <s-option value="KEEP_ON_HOLD">Keep on hold for review</s-option>
                    </s-select>

                    <s-select
                      label="When buyer doesn't respond"
                      name="timeoutAction"
                      value={shop.timeoutAction}
                    >
                      <s-option value="KEEP_ON_HOLD">Keep on hold for review</s-option>
                      <s-option value="AUTO_CANCEL_RESTOCK">Auto-cancel order & restock</s-option>
                    </s-select>
                  </div>

                  {/* Row 4: Two tightly stacked checkboxes */}
                  <div style={{ display: "flex", flexDirection: "column", gap: "10px", marginTop: "4px" }}>
                    <s-checkbox
                      label="Hold fulfillment until buyer confirms order"
                      name="holdFulfillment"
                      checked={shop.holdFulfillment}
                    />

                    <div>
                      <s-checkbox
                        label="Send confirmation acknowledgment reply"
                        name="sendConfirmReply"
                        checked={shop.sendConfirmReply}
                      />
                      <div style={{ fontSize: "12px", color: "#6d7175", marginLeft: "28px", marginTop: "2px" }}>
                        Meta bills service replies after 1,000 free conversations per month.
                      </div>
                    </div>
                  </div>
                </s-stack>
              </s-section>

              {/* Card 3 — Advanced Protection & RTO (Collapsed by Default) */}
              <s-section>
                {/* Clickable Accordion Header with Live Summary Chips */}
                <div
                  onClick={() => setIsAdvancedOpen(!isAdvancedOpen)}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    cursor: "pointer",
                    userSelect: "none",
                    padding: "4px 0",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                    <strong style={{ fontSize: "14px", color: "#1a1a1a" }}>
                      Advanced protection & RTO
                    </strong>
                    <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                      <span
                        style={{
                          fontSize: "11px",
                          background: "#f1f2f4",
                          padding: "2px 8px",
                          borderRadius: "10px",
                          color: "#4a4a4a",
                        }}
                      >
                        Max {maxOrders}/hr
                      </span>
                      <span
                        style={{
                          fontSize: "11px",
                          background: "#f1f2f4",
                          padding: "2px 8px",
                          borderRadius: "10px",
                          color: "#4a4a4a",
                        }}
                      >
                        Burst {burstCap}/10m
                      </span>
                      <span
                        style={{
                          fontSize: "11px",
                          background: "#f1f2f4",
                          padding: "2px 8px",
                          borderRadius: "10px",
                          color: "#4a4a4a",
                        }}
                      >
                        Flag ≥{cancellerThresh} cancels
                      </span>
                      <span
                        style={{
                          fontSize: "11px",
                          background: "#f1f2f4",
                          padding: "2px 8px",
                          borderRadius: "10px",
                          color: "#4a4a4a",
                        }}
                      >
                        {avgRto} {shop.currencyCode} RTO
                      </span>
                    </div>
                  </div>

                  <span style={{ fontSize: "12px", color: "#616161", fontWeight: 500 }}>
                    {isAdvancedOpen ? "▲ Collapse" : "▼ Expand"}
                  </span>
                </div>

                {/* Collapsible 2x2 Grid (Always mounted in DOM via CSS display for form submission safety) */}
                <div
                  style={{
                    display: isAdvancedOpen ? "grid" : "none",
                    gridTemplateColumns: "1fr 1fr",
                    gap: "16px",
                    marginTop: "16px",
                    paddingTop: "16px",
                    borderTop: "1px solid #ebebeb",
                  }}
                >
                  <s-number-field
                    label="Max pending orders / phone / hr"
                    name="maxOrdersPerPhonePerHour"
                    value={String(maxOrders)}
                    onChange={(e: any) => setMaxOrders(e.target.value)}
                    details="Subsequent orders from same phone within 1hr are flagged BOT_BLOCKED."
                  />

                  <s-number-field
                    label="Burst cap / 10 min"
                    name="maxMessagesPer10Min"
                    value={String(burstCap)}
                    onChange={(e: any) => setBurstCap(e.target.value)}
                    details="Prevents automated spam bursts from exhausting your quota."
                  />

                  <s-number-field
                    label="Repeat canceller threshold"
                    name="repeatCancellerThreshold"
                    value={String(cancellerThresh)}
                    onChange={(e: any) => setCancellerThresh(e.target.value)}
                    details="Adds REPEAT_CANCELLER flag if buyer previously cancelled this many times."
                  />

                  <s-number-field
                    label="Avg RTO shipping loss"
                    name="avgRtoCost"
                    value={String(avgRto)}
                    onChange={(e: any) => setAvgRto(e.target.value)}
                    details={`Used to calculate estimated money saved in ${shop.currencyCode}.`}
                  />
                </div>
              </s-section>
            </div>
          </settingsFetcher.Form>
        </div>

        {/* =================================================================== */}
        {/* RIGHT COLUMN: Sticky Live WhatsApp Preview                          */}
        {/* =================================================================== */}
        <div style={{ position: "sticky", top: "72px" }}>
          <s-section heading="WhatsApp Message Preview">
            <s-stack direction="block" gap="base">
              {/* Language Switcher Buttons */}
              <s-stack direction="inline" gap="small-100">
                <s-button
                  variant={activePreview === "en" ? "primary" : "secondary"}
                  onClick={() => setActivePreview("en")}
                >
                  English
                </s-button>
                <s-button
                  variant={activePreview === "ar" ? "primary" : "secondary"}
                  onClick={() => setActivePreview("ar")}
                >
                  العربية
                </s-button>
                <s-button
                  variant={activePreview === "bilingual" ? "primary" : "secondary"}
                  onClick={() => setActivePreview("bilingual")}
                >
                  Bilingual
                </s-button>
              </s-stack>

              {/* Realistic WhatsApp Chat Pane */}
              <div
                style={{
                  backgroundColor: "#efeae2",
                  backgroundImage:
                    "radial-gradient(#d1c7b7 0.75px, transparent 0.75px)",
                  backgroundSize: "16px 16px",
                  borderRadius: "8px",
                  border: "1px solid #d9d2c7",
                  padding: "16px 14px",
                  display: "flex",
                  flexDirection: "column",
                  alignItems: activePreview === "ar" ? "flex-end" : "flex-start",
                }}
              >
                {/* Chat Bubble */}
                <div
                  dir={activePreview === "ar" ? "rtl" : "ltr"}
                  style={{
                    backgroundColor: "#ffffff",
                    borderRadius: "8px",
                    boxShadow: "0 1px 0.5px rgba(11,20,26,0.13)",
                    padding: "10px 12px",
                    maxWidth: "92%",
                    fontSize: "13px",
                    lineHeight: "1.45",
                    color: "#111b21",
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-word",
                  }}
                >
                  {currentPreview.body}

                  {/* Interactive Quick-Reply Buttons */}
                  <div
                    style={{
                      marginTop: "10px",
                      borderTop: "1px solid #e9edef",
                      paddingTop: "6px",
                      display: "flex",
                      flexDirection: "column",
                      gap: "4px",
                    }}
                  >
                    {currentPreview.buttons.map((btn) => (
                      <div
                        key={btn.payload}
                        style={{
                          backgroundColor: "#f7f8f9",
                          border: "1px solid #e1e3e5",
                          borderRadius: "6px",
                          padding: "6px 10px",
                          textAlign: "center",
                          fontSize: "13px",
                          fontWeight: 500,
                          color: "#007aff",
                          cursor: "default",
                        }}
                      >
                        {btn.text}
                      </div>
                    ))}
                  </div>
                </div>
              </div>

              {/* Test Message Trigger */}
              <div style={{ marginTop: "4px" }}>
                <s-button
                  variant="secondary"
                  onClick={() =>
                    testFetcher.submit(
                      { intent: "send_test_message" },
                      { method: "POST" }
                    )
                  }
                >
                  {testFetcher.state === "submitting" ? "Sending..." : "Send Test Message"}
                </s-button>

                {testFetcher.data?.messageId && (
                  <div
                    style={{
                      marginTop: "8px",
                      padding: "8px 12px",
                      backgroundColor: "#e8f5e9",
                      borderRadius: "6px",
                      fontSize: "12px",
                      color: "#2e7d32",
                      display: "flex",
                      alignItems: "center",
                      gap: "6px",
                    }}
                  >
                    <span>✓</span>
                    <span>
                      Simulated message ID: <code>{testFetcher.data.messageId}</code>
                    </span>
                  </div>
                )}
              </div>
            </s-stack>
          </s-section>
        </div>
      </div>
    </s-page>
  );
}
