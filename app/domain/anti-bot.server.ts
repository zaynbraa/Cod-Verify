import prisma from "../db.server";
import type { PrismaClient } from "@prisma/client";

export interface AntiBotShopConfig {
  monthlyHardCap: number;
  monthlyPlanLimit: number;
  maxOrdersPerPhonePerHour: number;
  maxMessagesPer10Min: number;
  repeatCancellerThreshold: number;
  capBehavior?: string;
}

export type AntiBotBlockReason =
  | "MONTHLY_CAP_EXCEEDED"
  | "PHONE_VELOCITY_EXCEEDED"
  | "BURST_CAP_EXCEEDED";

export interface AntiBotCheckResult {
  allowed: boolean;
  blockReason?: AntiBotBlockReason;
  riskFlags: string[];
}

export function getCurrentBillingPeriod(date = new Date()): string {
  return date.toISOString().slice(0, 7); // "YYYY-MM"
}

/**
 * Runs multi-tenant anti-bot and usage quota checks:
 * 1. Monthly hard cap and plan limit check.
 * 2. 10-minute store-wide burst cap.
 * 3. 60-minute per-phone velocity check.
 * 4. Repeat canceller detection.
 */
export async function checkAntiBot(
  shopId: string,
  phoneHash: string | null | undefined,
  shopConfig: AntiBotShopConfig,
  db: PrismaClient = prisma
): Promise<AntiBotCheckResult> {
  const riskFlags: string[] = [];
  const now = new Date();

  // 1. Monthly Hard Cap & Plan Limit Check
  const effectiveMonthlyLimit = Math.min(
    shopConfig.monthlyHardCap,
    shopConfig.monthlyPlanLimit
  );
  const currentPeriod = getCurrentBillingPeriod(now);

  const monthlyUsageCount = await db.usageEvent.count({
    where: {
      shopId,
      billingPeriod: currentPeriod,
    },
  });

  if (monthlyUsageCount >= effectiveMonthlyLimit) {
    return {
      allowed: false,
      blockReason: "MONTHLY_CAP_EXCEEDED",
      riskFlags: ["MONTHLY_CAP_EXCEEDED"],
    };
  }

  // 2. Store 10-minute burst cap
  const tenMinutesAgo = new Date(now.getTime() - 10 * 60 * 1000);
  const recentBurstCount = await db.usageEvent.count({
    where: {
      shopId,
      createdAt: { gte: tenMinutesAgo },
    },
  });

  if (recentBurstCount >= shopConfig.maxMessagesPer10Min) {
    return {
      allowed: false,
      blockReason: "BURST_CAP_EXCEEDED",
      riskFlags: ["BURST_CAP_EXCEEDED"],
    };
  }

  // If phoneHash is provided, run phone-scoped checks
  if (phoneHash) {
    // 3. Per-phone hourly velocity (last 60 minutes)
    const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000);
    const hourlyOrderCount = await db.codVerification.count({
      where: {
        shopId,
        phoneHash,
        createdAt: { gte: oneHourAgo },
      },
    });

    if (hourlyOrderCount >= shopConfig.maxOrdersPerPhonePerHour) {
      return {
        allowed: false,
        blockReason: "PHONE_VELOCITY_EXCEEDED",
        riskFlags: ["BOT_BLOCKED", "PHONE_VELOCITY_EXCEEDED"],
      };
    }

    // 4. Repeat-canceller history
    const repeatCancelCount = await db.codVerification.count({
      where: {
        shopId,
        phoneHash,
        status: { in: ["CANCELLED_BY_BUYER", "CANCELLED_TIMEOUT"] },
      },
    });

    if (repeatCancelCount >= shopConfig.repeatCancellerThreshold) {
      riskFlags.push("REPEAT_CANCELLER");
    }
  }

  return {
    allowed: true,
    riskFlags,
  };
}
