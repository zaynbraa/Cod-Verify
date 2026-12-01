import { useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { useLoaderData, useFetcher } from "react-router";
import { z } from "zod";
import prisma from "../db.server";
import { requireAdminSession } from "../security/auth-helper.server";
import { getOrCreateShop, forTenant } from "../security/tenant-db.server";
import {
  manualApprove,
  manualCancel,
  manualResend,
} from "../domain/verification.service";
import { isTerminalStatus, ATTENTION_STATUSES } from "../domain/state-machine";
import type { Prisma } from "@prisma/client";

// ---------------------------------------------------------------------------
// Action Schema & Handler
// ---------------------------------------------------------------------------

const actionSchema = z.object({
  intent: z.enum(["approve", "resend", "cancel"]),
  verificationId: z.string().min(1),
});

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await requireAdminSession(request);
  const shop = await getOrCreateShop(session.shop);

  const formData = await request.formData();
  const raw = Object.fromEntries(formData);
  const parsed = actionSchema.safeParse(raw);

  if (!parsed.success) {
    return { error: "Invalid action submission", issues: parsed.error.issues };
  }

  const { intent, verificationId } = parsed.data;

  try {
    if (intent === "approve") {
      const result = await manualApprove(shop.id, verificationId);
      return { success: true, intent, result };
    }
    if (intent === "resend") {
      const result = await manualResend(shop.id, verificationId);
      return { success: true, intent, result };
    }
    if (intent === "cancel") {
      const result = await manualCancel(shop.id, verificationId);
      return { success: true, intent, result };
    }
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Action failed" };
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

  const url = new URL(request.url);
  const filter = url.searchParams.get("filter") || "all";

  // KPI Calculations
  const pendingCount = await prisma.codVerification.count({
    where: { shopId: shop.id, status: "PENDING" },
  });

  const verifiedCount = await prisma.codVerification.count({
    where: { shopId: shop.id, status: "VERIFIED" },
  });

  const totalResolved = await prisma.codVerification.count({
    where: {
      shopId: shop.id,
      status: { in: ["VERIFIED", "CANCELLED_BY_BUYER", "CANCELLED_TIMEOUT"] },
    },
  });

  const confirmRate = totalResolved > 0 ? Math.round((verifiedCount / totalResolved) * 100) : 0;

  const blockedOrCancelledCount = await prisma.codVerification.count({
    where: {
      shopId: shop.id,
      OR: [
        { status: { in: ["CANCELLED_BY_BUYER", "CANCELLED_TIMEOUT"] } },
        { riskFlagsJson: { contains: "BOT_BLOCKED" } },
      ],
    },
  });

  const estSaved = blockedOrCancelledCount * shop.avgRtoCost;

  // Filtered Verifications
  let whereClause: Prisma.CodVerificationWhereInput = { shopId: shop.id };

  if (filter === "pending") {
    whereClause = { shopId: shop.id, status: "PENDING" };
  } else if (filter === "verified") {
    whereClause = { shopId: shop.id, status: "VERIFIED" };
  } else if (filter === "attention") {
    whereClause = {
      shopId: shop.id,
      OR: [
        { status: "NEEDS_REVIEW" },
        ...ATTENTION_STATUSES.map((status) => ({
          riskFlagsJson: { contains: status },
        })),
      ],
    };
  }

  const verifications = await prisma.codVerification.findMany({
    where: whereClause,
    orderBy: { createdAt: "desc" },
    take: 50,
  });

  const whatsApp = await tenant.whatsApp.get();
  const isPrototypeMode =
    process.env.APP_MODE === "prototype" && process.env.NODE_ENV !== "production";

  return {
    shop,
    whatsApp,
    kpis: {
      pendingCount,
      verifiedCount,
      confirmRate,
      blockedOrCancelledCount,
      estSaved,
    },
    filter,
    verifications,
    isPrototypeMode,
  };
};

// ---------------------------------------------------------------------------
// Badge Tone Helpers
// ---------------------------------------------------------------------------

function getStatusBadgeTone(status: string): "success" | "info" | "warning" | "critical" | "neutral" {
  switch (status) {
    case "VERIFIED":
      return "success";
    case "PENDING":
      return "info";
    case "NEEDS_REVIEW":
      return "warning";
    case "CANCELLED_BY_BUYER":
    case "CANCELLED_TIMEOUT":
      return "critical";
    case "RESOLVED_EXTERNALLY":
    default:
      return "neutral";
  }
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export default function OverviewScreen() {
  const { shop, whatsApp, kpis, filter, verifications, isPrototypeMode } =
    useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const simFetcher = useFetcher<{
    success?: boolean;
    preset?: string;
    mode?: string;
    stage?: string;
    intent?: string;
    error?: string;
  }>();

  const [selectedVerificationId, setSelectedVerificationId] = useState<string | null>(null);

  const selectedVerification = verifications.find((v) => v.id === selectedVerificationId);
  const isSetupIncomplete = !shop.isEnabled || whatsApp?.status !== "CONNECTED";

  return (
    <s-page heading="COD Risk & Verification">
      {/* 1. Setup Banner */}
      {isSetupIncomplete && (
        <s-banner tone="warning" heading="Setup Required">
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", marginTop: "4px" }}>
            <s-badge tone={shop.isEnabled ? "success" : "warning"}>
              Engine: {shop.isEnabled ? "Active" : "Disabled"}
            </s-badge>
            <s-badge tone={whatsApp?.status === "CONNECTED" ? "success" : "warning"}>
              WhatsApp: {whatsApp?.status === "CONNECTED" ? "Connected" : "Disconnected"}
            </s-badge>
          </div>
          <s-button slot="primary-action" href="/app/automation">
            Configure Automation
          </s-button>
        </s-banner>
      )}

      {/* Simulator Response Banner */}
      {simFetcher.data?.success && (
        <s-banner tone="success" heading="Simulator Action Completed">
          <s-paragraph>
            Executed: <code>{simFetcher.data.intent || simFetcher.data.preset || simFetcher.data.mode || simFetcher.data.stage}</code>. Order queue refreshed.
          </s-paragraph>
        </s-banner>
      )}

      {simFetcher.data?.error && (
        <s-banner tone="critical" heading="Simulator Error">
          <s-paragraph>{simFetcher.data.error}</s-paragraph>
        </s-banner>
      )}

      {/* 2. KPI Summary Cards */}
      <s-section>
        <s-grid gridTemplateColumns="repeat(4, 1fr)" gap="base">
          <s-box padding="base" borderWidth="base" borderRadius="base">
            <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
              <span style={{ fontSize: "12px", color: "#6d7175", fontWeight: 500 }}>
                Pending Verification
              </span>
              <span
                style={{
                  fontSize: "24px",
                  fontWeight: 700,
                  color: "#1a1a1a",
                  fontVariantNumeric: "tabular-nums",
                  lineHeight: 1.2,
                }}
              >
                {kpis.pendingCount}
              </span>
            </div>
          </s-box>

          <s-box padding="base" borderWidth="base" borderRadius="base">
            <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
              <span style={{ fontSize: "12px", color: "#6d7175", fontWeight: 500 }}>
                Verified Orders
              </span>
              <div style={{ display: "flex", alignItems: "baseline", gap: "6px" }}>
                <span
                  style={{
                    fontSize: "24px",
                    fontWeight: 700,
                    color: "#1a1a1a",
                    fontVariantNumeric: "tabular-nums",
                    lineHeight: 1.2,
                  }}
                >
                  {kpis.verifiedCount}
                </span>
                <span style={{ fontSize: "13px", color: "#6d7175", fontWeight: 500 }}>
                  ({kpis.confirmRate}%)
                </span>
              </div>
            </div>
          </s-box>

          <s-box padding="base" borderWidth="base" borderRadius="base">
            <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
              <span style={{ fontSize: "12px", color: "#6d7175", fontWeight: 500 }}>
                Blocked / Cancelled
              </span>
              <span
                style={{
                  fontSize: "24px",
                  fontWeight: 700,
                  color: "#1a1a1a",
                  fontVariantNumeric: "tabular-nums",
                  lineHeight: 1.2,
                }}
              >
                {kpis.blockedOrCancelledCount}
              </span>
            </div>
          </s-box>

          <s-box padding="base" borderWidth="base" borderRadius="base">
            <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
              <span style={{ fontSize: "12px", color: "#6d7175", fontWeight: 500 }}>
                Est. RTO Saved
              </span>
              <span
                style={{
                  fontSize: "24px",
                  fontWeight: 700,
                  color: "#1a1a1a",
                  fontVariantNumeric: "tabular-nums",
                  lineHeight: 1.2,
                }}
              >
                {shop.currencyCode} {kpis.estSaved.toFixed(2)}
              </span>
            </div>
          </s-box>
        </s-grid>
      </s-section>

      {/* 3. Verification Queue */}
      <s-section heading="Verification Queue">
        {/* Filter Navigation */}
        <s-stack direction="inline" gap="small-100">
          <s-button
            variant={filter === "all" ? "primary" : "secondary"}
            href="/app?filter=all"
          >
            All
          </s-button>
          <s-button
            variant={filter === "pending" ? "primary" : "secondary"}
            href="/app?filter=pending"
          >
            Pending
          </s-button>
          <s-button
            variant={filter === "verified" ? "primary" : "secondary"}
            href="/app?filter=verified"
          >
            Verified
          </s-button>
          <s-button
            variant={filter === "attention" ? "primary" : "secondary"}
            href="/app?filter=attention"
          >
            Needs Attention
          </s-button>
        </s-stack>

        {verifications.length === 0 ? (
          <s-box padding="large-200">
            <s-text tone="neutral">No COD orders intercepted yet — use the simulator below to test a flow.</s-text>
          </s-box>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header>Order</s-table-header>
              <s-table-header>Customer</s-table-header>
              <s-table-header>Total</s-table-header>
              <s-table-header>Status</s-table-header>
              <s-table-header>Risk Flags</s-table-header>
              <s-table-header>Actions</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {verifications.map((row) => {
                const flags: string[] = JSON.parse(row.riskFlagsJson || "[]");
                const isTerminal = isTerminalStatus(row.status);
                const isInvalidPhone = flags.includes("INVALID_PHONE");
                const isBotBlocked = flags.includes("BOT_BLOCKED");
                const cannotResend = row.manualResendCount >= 1 || isInvalidPhone || isBotBlocked;
                const isSelected = selectedVerificationId === row.id;

                return (
                  <s-table-row key={row.id}>
                    <s-table-cell>
                      <strong>{row.shopifyOrderName}</strong>
                    </s-table-cell>
                    <s-table-cell>
                      {row.customerFirstName || "—"}
                    </s-table-cell>
                    <s-table-cell>
                      {row.currencyCode} {row.orderTotal.toFixed(2)}
                    </s-table-cell>
                    <s-table-cell>
                      <s-badge tone={getStatusBadgeTone(row.status)}>
                        {row.status}
                      </s-badge>
                    </s-table-cell>
                    <s-table-cell>
                      {flags.length > 0 ? (
                        <s-stack direction="inline" gap="small-100">
                          {flags.map((flag) => (
                            <s-badge key={flag} tone="caution">
                              {flag}
                            </s-badge>
                          ))}
                        </s-stack>
                      ) : (
                        <s-text tone="neutral">—</s-text>
                      )}
                    </s-table-cell>
                    <s-table-cell>
                      <s-stack direction="inline" gap="small-100">
                        {Boolean(row.lastRenderedMessage) && (
                          <s-button
                            variant="secondary"
                            onClick={() =>
                              setSelectedVerificationId(isSelected ? null : row.id)
                            }
                          >
                            {isSelected ? "Hide Message" : "View Message"}
                          </s-button>
                        )}

                        {!isTerminal ? (
                          <>
                            <s-button
                              onClick={() =>
                                fetcher.submit(
                                  { intent: "approve", verificationId: row.id },
                                  { method: "POST" }
                                )
                              }
                            >
                              Approve
                            </s-button>
                            <s-button
                              variant="secondary"
                              disabled={cannotResend}
                              onClick={() =>
                                fetcher.submit(
                                  { intent: "resend", verificationId: row.id },
                                  { method: "POST" }
                                )
                              }
                            >
                              Resend
                            </s-button>
                            <s-button
                              variant="secondary"
                              tone="critical"
                              onClick={() =>
                                fetcher.submit(
                                  { intent: "cancel", verificationId: row.id },
                                  { method: "POST" }
                                )
                              }
                            >
                              Cancel
                            </s-button>
                          </>
                        ) : (
                          <s-text tone="neutral">Resolved</s-text>
                        )}
                      </s-stack>
                    </s-table-cell>
                  </s-table-row>
                );
              })}
            </s-table-body>
          </s-table>
        )}

        {/* Selected Row: Message Inspector & Quick-Test Controls */}
        {selectedVerification && selectedVerification.lastRenderedMessage && (
          <s-box padding="base" borderWidth="base" borderRadius="base">
            <s-stack direction="block" gap="base">
              <s-stack direction="inline" gap="base" alignItems="center">
                <s-heading>
                  Simulated WhatsApp Message ({selectedVerification.shopifyOrderName})
                </s-heading>
                <s-badge tone="info">
                  {selectedVerification.languageUsed.toUpperCase()}
                </s-badge>
                <s-badge tone={getStatusBadgeTone(selectedVerification.status)}>
                  {selectedVerification.status}
                </s-badge>
                <s-button
                  variant="secondary"
                  onClick={() => setSelectedVerificationId(null)}
                >
                  Close Preview
                </s-button>
              </s-stack>

              <s-box
                padding="base"
                borderWidth="base"
                borderRadius="base"
                {...(selectedVerification.languageUsed === "ar" ? { dir: "rtl" } : {})}
              >
                <s-paragraph>
                  {selectedVerification.lastRenderedMessage}
                </s-paragraph>
              </s-box>

              {/* Prototype Quick Simulator Actions for this order */}
              {isPrototypeMode && (
                <s-stack direction="block" gap="small-100">
                  <s-text tone="neutral">
                    <strong>Quick Test Inbound Buyer Action:</strong>
                  </s-text>
                  <s-stack direction="inline" gap="small-100">
                    <s-button
                      onClick={() =>
                        simFetcher.submit(
                          {
                            intent: "simulate_reply",
                            verificationId: selectedVerification.id,
                            mode: "button_confirm",
                          },
                          { method: "POST", action: "/api/dev-simulator" }
                        )
                      }
                    >
                      Buyer Taps Confirm
                    </s-button>

                    <s-button
                      variant="secondary"
                      tone="critical"
                      onClick={() =>
                        simFetcher.submit(
                          {
                            intent: "simulate_reply",
                            verificationId: selectedVerification.id,
                            mode: "button_cancel",
                          },
                          { method: "POST", action: "/api/dev-simulator" }
                        )
                      }
                    >
                      Buyer Taps Cancel
                    </s-button>

                    <s-button
                      variant="secondary"
                      onClick={() =>
                        simFetcher.submit(
                          {
                            intent: "simulate_reply",
                            verificationId: selectedVerification.id,
                            mode: "free_text",
                            text: "تم",
                          },
                          { method: "POST", action: "/api/dev-simulator" }
                        )
                      }
                    >
                      Reply &quot;تم&quot;
                    </s-button>

                    <s-button
                      variant="secondary"
                      onClick={() =>
                        simFetcher.submit(
                          {
                            intent: "simulate_reply",
                            verificationId: selectedVerification.id,
                            mode: "free_text",
                            text: "لا",
                          },
                          { method: "POST", action: "/api/dev-simulator" }
                        )
                      }
                    >
                      Reply &quot;لا&quot;
                    </s-button>

                    <s-button
                      variant="secondary"
                      onClick={() =>
                        simFetcher.submit(
                          {
                            intent: "simulate_reply",
                            verificationId: selectedVerification.id,
                            mode: "free_text",
                            text: "change address",
                          },
                          { method: "POST", action: "/api/dev-simulator" }
                        )
                      }
                    >
                      Reply &quot;Change address&quot;
                    </s-button>

                    <s-button
                      variant="secondary"
                      onClick={() =>
                        simFetcher.submit(
                          {
                            intent: "simulate_stage",
                            verificationId: selectedVerification.id,
                            stage: "REMINDER",
                          },
                          { method: "POST", action: "/api/dev-simulator" }
                        )
                      }
                    >
                      Trigger Reminder
                    </s-button>

                    <s-button
                      variant="secondary"
                      onClick={() =>
                        simFetcher.submit(
                          {
                            intent: "simulate_stage",
                            verificationId: selectedVerification.id,
                            stage: "TIMEOUT",
                          },
                          { method: "POST", action: "/api/dev-simulator" }
                        )
                      }
                    >
                      Trigger Timeout
                    </s-button>
                  </s-stack>
                </s-stack>
              )}
            </s-stack>
          </s-box>
        )}
      </s-section>

      {/* 4. Prototype Simulator Panel (Rendered ONLY in Dev/Prototype Mode) */}
      {isPrototypeMode && (
        <s-section heading="Prototype Simulator (Dev Only)">
          <s-stack direction="block" gap="base">
            <s-paragraph>
              Inject realistic mock COD orders directly into the verification pipeline to verify phone normalization, anti-bot rules, and fulfillment holds.
            </s-paragraph>

            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: "10px",
              }}
            >
              <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                <s-button
                  onClick={() =>
                    simFetcher.submit(
                      { intent: "create_preset_order", preset: "uae_ar" },
                      { method: "POST", action: "/api/dev-simulator" }
                    )
                  }
                >
                  Simulate UAE Arabic Order
                </s-button>

                <s-button
                  variant="secondary"
                  onClick={() =>
                    simFetcher.submit(
                      { intent: "create_preset_order", preset: "ksa_en" },
                      { method: "POST", action: "/api/dev-simulator" }
                    )
                  }
                >
                  Simulate KSA English Order
                </s-button>

                <s-button
                  variant="secondary"
                  onClick={() =>
                    simFetcher.submit(
                      { intent: "create_preset_order", preset: "invalid_phone" },
                      { method: "POST", action: "/api/dev-simulator" }
                    )
                  }
                >
                  Simulate Invalid Phone
                </s-button>

                <s-button
                  variant="secondary"
                  onClick={() =>
                    simFetcher.submit(
                      { intent: "create_preset_order", preset: "bot_burst" },
                      { method: "POST", action: "/api/dev-simulator" }
                    )
                  }
                >
                  Simulate Bot Attack (5x Orders)
                </s-button>
              </div>

              <div>
                <s-button
                  variant="secondary"
                  tone="critical"
                  onClick={() =>
                    simFetcher.submit(
                      { intent: "reset_demo" },
                      { method: "POST", action: "/api/dev-simulator" }
                    )
                  }
                >
                  Reset Demo Data
                </s-button>
              </div>
            </div>
          </s-stack>
        </s-section>
      )}
    </s-page>
  );
}
