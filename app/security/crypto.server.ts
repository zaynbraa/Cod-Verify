import { z } from "zod";
import crypto from "node:crypto";

const envSchema = z.object({
  ENCRYPTION_MASTER_KEY: z
    .string()
    .length(64, "ENCRYPTION_MASTER_KEY must be exactly 64 hex characters (32 bytes)")
    .regex(/^[0-9a-fA-F]{64}$/, "ENCRYPTION_MASTER_KEY must be a valid hex string"),
});

function getMasterKeyBuffer(): Buffer {
  const result = envSchema.safeParse(process.env);
  if (!result.success) {
    throw new Error(
      `Invalid encryption configuration: ${result.error.issues.map((i) => i.message).join(", ")}`
    );
  }
  return Buffer.from(result.data.ENCRYPTION_MASTER_KEY, "hex");
}

function getDerivedAesKey(): Buffer {
  const masterKey = getMasterKeyBuffer();
  return Buffer.from(
    crypto.hkdfSync("sha256", masterKey, "", "cod-verify:aes-gcm", 32)
  );
}

function getDerivedPhoneHmacKey(): Buffer {
  const masterKey = getMasterKeyBuffer();
  return Buffer.from(
    crypto.hkdfSync("sha256", masterKey, "", "cod-verify:phone-hmac", 32)
  );
}

export interface EncryptedSecret {
  ciphertext: string;
  iv: string;
  authTag: string;
}

/**
 * Encrypts a plaintext secret using AES-256-GCM with a dedicated derived key.
 */
export function encryptSecret(plaintext: string): EncryptedSecret {
  const key = getDerivedAesKey();
  const iv = crypto.randomBytes(12); // Standard 12-byte IV for AES-GCM
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);

  let ciphertext = cipher.update(plaintext, "utf8", "hex");
  ciphertext += cipher.final("hex");
  const authTag = cipher.getAuthTag().toString("hex");

  return {
    ciphertext,
    iv: iv.toString("hex"),
    authTag,
  };
}

/**
 * Decrypts an AES-256-GCM encrypted secret using the dedicated derived key.
 */
export function decryptSecret(payload: EncryptedSecret): string {
  const key = getDerivedAesKey();
  const iv = Buffer.from(payload.iv, "hex");
  const authTag = Buffer.from(payload.authTag, "hex");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);

  let decrypted = decipher.update(payload.ciphertext, "hex", "utf8");
  decrypted += decipher.final("utf8");
  return decrypted;
}

/**
 * Produces a deterministic HMAC-SHA256 hash of a phone number scoped to a specific tenant shopId,
 * using a dedicated derived key.
 */
export function hashPhoneForTenant(shopId: string, phoneE164: string): string {
  const key = getDerivedPhoneHmacKey();
  return crypto
    .createHmac("sha256", key)
    .update(`${shopId}:${phoneE164.trim()}`)
    .digest("hex");
}
