/**
 * Structured PII-safe JSON Logger
 * Automatically redacts sensitive fields matching regex:
 * phone, name, email, token, secret, authorization, password
 * 
 * Explicitly allowlists non-PII order identifiers:
 * shopifyOrderName, orderName (e.g. "#1042")
 */

const PII_KEY_REGEX = /phone|name|email|token|secret|authorization|password/i;
const ALLOWLISTED_KEYS = new Set(["shopifyOrderName", "orderName"]);
const REDACTED_STRING = "[REDACTED]";

export function redactPii<T>(data: T, seen = new WeakSet()): T {
  if (data === null || typeof data !== "object") {
    return data;
  }

  // Handle circular references
  if (seen.has(data as object)) {
    return "[CIRCULAR]" as unknown as T;
  }
  seen.add(data as object);

  if (Array.isArray(data)) {
    return data.map((item) => redactPii(item, seen)) as unknown as T;
  }

  if (data instanceof Error) {
    return {
      name: data.name,
      message: data.message,
      stack: data.stack,
    } as unknown as T;
  }

  if (data instanceof Date) {
    return data as unknown as T;
  }

  const result: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (ALLOWLISTED_KEYS.has(key)) {
      result[key] = value !== null && typeof value === "object" ? redactPii(value, seen) : value;
    } else if (PII_KEY_REGEX.test(key)) {
      result[key] = REDACTED_STRING;
    } else if (value !== null && typeof value === "object") {
      result[key] = redactPii(value, seen);
    } else {
      result[key] = value;
    }
  }

  return result as T;
}

export type LogLevel = "DEBUG" | "INFO" | "WARN" | "ERROR";

export interface LogEntry {
  timestamp: string;
  level: LogLevel;
  message: string;
  meta?: Record<string, unknown>;
  [key: string]: unknown;
}

function logStructured(level: LogLevel, message: string, meta?: Record<string, unknown>) {
  const sanitizedMeta = meta ? redactPii(meta) : undefined;
  const entry: LogEntry = {
    timestamp: new Date().toISOString(),
    level,
    message,
    ...(sanitizedMeta ? { meta: sanitizedMeta } : {}),
  };

  const json = JSON.stringify(entry);

  switch (level) {
    case "ERROR":
      console.error(json);
      break;
    case "WARN":
      console.warn(json);
      break;
    case "DEBUG":
      console.debug(json);
      break;
    case "INFO":
    default:
      console.log(json);
      break;
  }
}

export const logger = {
  debug: (message: string, meta?: Record<string, unknown>) => logStructured("DEBUG", message, meta),
  info: (message: string, meta?: Record<string, unknown>) => logStructured("INFO", message, meta),
  warn: (message: string, meta?: Record<string, unknown>) => logStructured("WARN", message, meta),
  error: (message: string, meta?: Record<string, unknown>) => logStructured("ERROR", message, meta),
};

export const piiLogger = logger;
