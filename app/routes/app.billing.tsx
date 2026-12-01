import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { useLoaderData, useFetcher } from "react-router";
import { z } from "zod";
import prisma from "../db.server";
import { requireAdminSession } from "../security/auth-helper.server";
import { getOrCreateShop, forTenant } from "../security/tenant-db.server";
import { getCurrentBillingPeriod } from "../domain/anti-bot.server";

// ---------------------------------------------------------------------------
// Action Schema & Handler
// ---------------------------------------------------------------------------

const billingCapSchema = z.object({
  intent: z.literal("save_cap"),
  monthlyHardCap: z.coerce.number().int().min(1).max(50000).default(500),
  capBehavior: z.enum(["HOLD_AND_TAG", "PASS_THROUGH"]),
  alertEmail: z
    .string()
    .trim()
    .email("Please provide a valid email address")
    .optional()
    .or(z.literal("")),
});

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await requireAdminSession(request);
  const shop = await getOrCreateShop(session.shop);
  const tenant = forTenant(shop.id);

  const formData = await request.formData();
  const raw = Object.fromEntries(formData);
  const parsed = billingCapSchema.safeParse(raw);

  if (!parsed.success) {
    return {
      error: "Validation failed",
      issues: parsed.error.issues,
    };
  }

  const { monthlyHardCap, capBehavior, alertEmail } = parsed.data;

  await tenant.shop.update({
    monthlyHardCap,
    capBehavior,
    alertEmail: alertEmail && alertEmail.length > 0 ? alertEmail : null,
  });

  await tenant.auditLogs.record("MERCHANT", "CAP_SETTINGS_UPDATED", shop.id, {
    monthlyHardCap,
    capBehavior,
  });

  return { success: true };
};

// ---------------------------------------------------------------------------
// Loader
// ---------------------------------------------------------------------------

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await requireAdminSession(request);
  const shop = await getOrCreateShop(session.shop);

  const currentPeriod = getCurrentBillingPeriod();

  const currentUsage = await prisma.usageEvent.count({
    where: {
      shopId: shop.id,
      billingPeriod: currentPeriod,
    },
  });

  const planLimit = shop.monthlyPlanLimit || 50;
  const usagePercentage = Math.min(100, Math.round((currentUsage / planLimit) * 100));

  const now = new Date();
  const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  const resetDateStr = nextMonth.toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });

  return {
    shop,
    currentUsage,
    planLimit,
    usagePercentage,
    resetDateStr,
    currentPeriod,
  };
};

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export default function BillingScreen() {
  const { shop, currentUsage, planLimit, usagePercentage, resetDateStr } =
    useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();

  return (
    <s-page heading="Billing & Safety Limits">
      {fetcher.data?.success && (
        <s-banner tone="success" heading="Limits Saved">
          <s-paragraph>Safety cap settings updated successfully.</s-paragraph>
        </s-banner>
      )}

      {fetcher.data?.error && (
        <s-banner tone="critical" heading="Save Failed">
          <s-paragraph>
            {fetcher.data.issues?.map((i) => i.message).join(", ") || fetcher.data.error}
          </s-paragraph>
        </s-banner>
      )}

      {/* 1. Current Plan & Usage */}
      <s-section heading="Current Plan & Monthly Usage">
        <s-stack direction="block" gap="base">
          <s-stack direction="inline" gap="base" alignItems="center">
            <s-badge tone="info">{shop.planTier} PLAN</s-badge>
            <s-text tone="neutral">
              Cycle resets on <strong>{resetDateStr}</strong>
            </s-text>
          </s-stack>

          <s-box padding="base" borderWidth="base" borderRadius="base">
            <s-stack direction="block" gap="small-100">
              <s-text tone="neutral">Monthly Plan Verification Quota</s-text>
              <s-heading>
                {currentUsage} / {planLimit}{" "}
                <s-text tone="neutral">({usagePercentage}%)</s-text>
              </s-heading>

              {/* Horizontal Usage Progress Bar */}
              <div
                style={{
                  width: "100%",
                  height: "8px",
                  backgroundColor: "#e1e3e5",
                  borderRadius: "4px",
                  overflow: "hidden",
                  marginTop: "6px",
                  marginBottom: "8px",
                }}
              >
                <div
                  style={{
                    width: `${Math.min(100, usagePercentage)}%`,
                    height: "100%",
                    backgroundColor:
                      usagePercentage >= 100
                        ? "#d72c0d"
                        : usagePercentage >= 80
                        ? "#b98900"
                        : "#108043",
                    borderRadius: "4px",
                    transition: "width 0.3s ease",
                  }}
                />
              </div>

              <s-paragraph>
                Included verifications for current cycle. Upgrade options will be available upon public release.
              </s-paragraph>
            </s-stack>
          </s-box>
        </s-stack>
      </s-section>

      {/* 2. Hard Safety Cap */}
      <s-section heading="Hard Safety Cap">
        <fetcher.Form method="POST">
          <input type="hidden" name="intent" value="save_cap" />

          <s-stack direction="block" gap="base">
            <s-paragraph>
              Set an absolute upper ceiling on WhatsApp verifications to guarantee you never exceed your intended budget.
            </s-paragraph>

            <div
              style={{
                display: "grid",
                gridTemplateColumns: "1fr 1fr",
                gap: "16px",
              }}
            >
              <s-number-field
                label="Monthly safety hard cap (total verifications)"
                name="monthlyHardCap"
                value={String(shop.monthlyHardCap)}
                details="Engine pauses dispatching when total monthly verifications reaches this number."
              />

              <s-select
                label="Action when monthly hard cap is reached"
                name="capBehavior"
                value={shop.capBehavior}
              >
                <s-option value="HOLD_AND_TAG">
                  Put orders on hold & tag COD_CAP_EXCEEDED (Recommended)
                </s-option>
                <s-option value="PASS_THROUGH">
                  Allow orders to pass through to fulfillment without verification
                </s-option>
              </s-select>
            </div>

            <s-text-field
              label="Cap alert notification email"
              name="alertEmail"
              value={shop.alertEmail || ""}
              details="We will send an immediate notification when usage reaches 90% and 100% of cap."
            />

            <s-button type="submit" variant="primary">
              Save Safety Limits
            </s-button>
          </s-stack>
        </fetcher.Form>
      </s-section>

      {/* 3. WhatsApp Direct Billing Transparency */}
      <s-section>
        <s-banner tone="info">
          <s-paragraph>
            WhatsApp Cloud API conversation fees are billed directly to your Meta Business Account by Meta with 0% markup.
          </s-paragraph>
        </s-banner>
      </s-section>
    </s-page>
  );
}
