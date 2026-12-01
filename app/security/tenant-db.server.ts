import { z } from "zod";
import prisma from "../db.server";
import type { Prisma, Shop, WhatsAppConnection, CodVerification, UsageEvent, AuditLog } from "@prisma/client";

const codKeywordsSchema = z.array(z.string().min(1)).min(1);

const DEFAULT_COD_KEYWORDS = ["cash on delivery", "cod", "الدفع عند الاستلام"];

/**
 * Safely parses and validates a JSON string of COD trigger keywords.
 * Falls back to default English and Arabic keywords if invalid.
 */
export function parseCodKeywords(rawJson: string | null | undefined): string[] {
  if (!rawJson) {
    return DEFAULT_COD_KEYWORDS;
  }
  try {
    const parsed = JSON.parse(rawJson);
    const result = codKeywordsSchema.safeParse(parsed);
    if (result.success) {
      return result.data;
    }
  } catch {
    // Malformed JSON fallback
  }
  return DEFAULT_COD_KEYWORDS;
}

/**
 * Retrieves an existing Shop record by domain or creates a new one with defaults.
 */
export async function getOrCreateShop(shopDomain: string): Promise<Shop> {
  const normalizedDomain = shopDomain.trim().toLowerCase();
  
  let shop = await prisma.shop.findUnique({
    where: { shopDomain: normalizedDomain },
  });

  if (!shop) {
    shop = await prisma.shop.create({
      data: {
        shopDomain: normalizedDomain,
        codKeywordsJson: JSON.stringify(DEFAULT_COD_KEYWORDS),
      },
    });
  }

  return shop;
}

/**
 * Tenant-scoped database query accessor.
 * Enforces strict isolation by requiring shopId on all operations.
 */
export function forTenant(shopId: string) {
  if (!shopId) {
    throw new Error("forTenant requires a valid non-empty shopId");
  }

  return {
    shopId,

    shop: {
      get: async (): Promise<(Shop & { whatsAppConnection: WhatsAppConnection | null }) | null> => {
        return prisma.shop.findUnique({
          where: { id: shopId },
          include: { whatsAppConnection: true },
        });
      },

      update: async (data: Prisma.ShopUpdateInput): Promise<Shop> => {
        return prisma.shop.update({
          where: { id: shopId },
          data,
        });
      },

      getCodKeywords: async (): Promise<string[]> => {
        const record = await prisma.shop.findUnique({
          where: { id: shopId },
          select: { codKeywordsJson: true },
        });
        return parseCodKeywords(record?.codKeywordsJson);
      },
    },

    whatsApp: {
      get: async (): Promise<WhatsAppConnection | null> => {
        return prisma.whatsAppConnection.findUnique({
          where: { shopId },
        });
      },

      upsert: async (
        data: Omit<Prisma.WhatsAppConnectionCreateInput, "shop">
      ): Promise<WhatsAppConnection> => {
        return prisma.whatsAppConnection.upsert({
          where: { shopId },
          create: {
            ...data,
            shop: { connect: { id: shopId } },
          },
          update: data,
        });
      },

      update: async (
        data: Prisma.WhatsAppConnectionUpdateInput
      ): Promise<WhatsAppConnection> => {
        return prisma.whatsAppConnection.update({
          where: { shopId },
          data,
        });
      },
    },

    verifications: {
      findMany: async (
        args?: Omit<Prisma.CodVerificationFindManyArgs, "where"> & {
          where?: Omit<Prisma.CodVerificationWhereInput, "shopId">;
        }
      ): Promise<CodVerification[]> => {
        return prisma.codVerification.findMany({
          ...args,
          where: {
            ...args?.where,
            shopId,
          },
        });
      },

      findById: async (id: string): Promise<CodVerification | null> => {
        return prisma.codVerification.findFirst({
          where: { id, shopId },
        });
      },

      findByOrderId: async (shopifyOrderId: string): Promise<CodVerification | null> => {
        return prisma.codVerification.findUnique({
          where: {
            shopId_shopifyOrderId: {
              shopId,
              shopifyOrderId,
            },
          },
        });
      },

      findByHoldHandle: async (holdHandle: string): Promise<CodVerification | null> => {
        return prisma.codVerification.findFirst({
          where: { holdHandle, shopId },
        });
      },

      findPendingByPhoneHash: async (phoneHash: string): Promise<CodVerification[]> => {
        return prisma.codVerification.findMany({
          where: {
            shopId,
            phoneHash,
            status: "PENDING",
          },
        });
      },

      create: async (
        data: Omit<Prisma.CodVerificationCreateInput, "shop">
      ): Promise<CodVerification> => {
        return prisma.codVerification.create({
          data: {
            ...data,
            shop: { connect: { id: shopId } },
          },
        });
      },

      update: async (
        id: string,
        data: Prisma.CodVerificationUpdateInput
      ): Promise<CodVerification> => {
        // Enforce shopId check before updating
        const existing = await prisma.codVerification.findFirst({
          where: { id, shopId },
          select: { id: true },
        });
        if (!existing) {
          throw new Error(`CodVerification with id ${id} not found for this shop`);
        }
        return prisma.codVerification.update({
          where: { id },
          data,
        });
      },
    },

    usageEvents: {
      record: async (
        verificationId: string,
        eventType: string,
        billingPeriod: string
      ): Promise<UsageEvent> => {
        return prisma.usageEvent.create({
          data: {
            shop: { connect: { id: shopId } },
            verificationId,
            eventType,
            billingPeriod,
          },
        });
      },

      countByPeriod: async (billingPeriod: string): Promise<number> => {
        return prisma.usageEvent.count({
          where: { shopId, billingPeriod },
        });
      },

      findRecent: async (take = 50): Promise<UsageEvent[]> => {
        return prisma.usageEvent.findMany({
          where: { shopId },
          orderBy: { createdAt: "desc" },
          take,
        });
      },
    },

    auditLogs: {
      record: async (
        actorType: string,
        action: string,
        targetId?: string,
        metadata?: Record<string, unknown>
      ): Promise<AuditLog> => {
        return prisma.auditLog.create({
          data: {
            shop: { connect: { id: shopId } },
            actorType,
            action,
            targetId,
            metadataJson: metadata ? JSON.stringify(metadata) : null,
          },
        });
      },

      findRecent: async (take = 50): Promise<AuditLog[]> => {
        return prisma.auditLog.findMany({
          where: { shopId },
          orderBy: { createdAt: "desc" },
          take,
        });
      },
    },
  };
}
