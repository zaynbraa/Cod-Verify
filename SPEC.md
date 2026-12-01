# COD Verify - Product & Architecture Specification

## 1. Product Overview
**COD Verify** is a Cash-on-Delivery (COD) Risk & Verification Engine tailored for MENA/GCC and global Shopify merchants.

### Key Capabilities
- **COD Interception**: Detects Cash-on-Delivery orders via configurable keywords and triggers automated verification.
- **Shopify Fulfillment Hold & Release**: Automatically places fulfillment orders on hold (`COD_VERIFICATION_PENDING`) upon order creation and releases hold upon verification.
- **WhatsApp Cloud API Utility Verification**: Supports English, RTL Arabic, and Bilingual verification messages with interactive quick-reply buttons and fallback free-text recognition.
- **Reminder & Timeout Engine**: Configurable single reminder notification and timeout action (e.g. auto-cancel, restock, or hold).
- **Anti-Bot & Velocity Shield**: Prevents spam, multiple rapid orders from same phone/IP, and flags repeat cancellers.
- **Monthly Usage & Hard Cap**: Plan-based verification quotas with customizable hard-cap behavior (`HOLD_AND_TAG` or passthrough).

---

## 2. Environments & Deployment Stages

### Stage 1: Prototype Mode (`APP_MODE=prototype`)
- **Database**: Local SQLite via Prisma.
- **Adapters**:
  - `MockShopifyAdapter`: Simulates order events, fulfillment holds/releases, tagging, and cancellations.
  - `MockWhatsAppAdapter`: Simulates outgoing template messages, incoming quick-replies, and delivery receipts.
- **UI**: 3 native Shopify Polaris Web Component screens:
  - `Overview`: Verification metrics, RTO savings, live order verification stream.
  - `Automation`: Rules configuration (reminders, timeouts, cancellations, keywords, language).
  - `Billing & Limits`: Tier limits, monthly usage meter, hard cap behaviors.
- **Dev-only Simulator**: Interactive tool to inject mock orders, simulate buyer responses, and test edge cases. Gated behind `process.env.APP_MODE === "prototype" && process.env.NODE_ENV !== "production"`.

### Stage 2: Live Mode (`APP_MODE=live`)
- **Database**: PostgreSQL (e.g., hosted on Railway).
- **Adapters**:
  - Shopify GraphQL Admin API `2026-10`.
  - Meta WhatsApp Cloud API `v26.0`.
  - Background Queue: BullMQ + Redis.
- **Zero UI Rewrites**: UI consumes strictly the domain service layer; swapping adapters requires no UI changes.

---

## 3. Directory & Architecture Structure

```
app/
├── adapters/                  # External integrations (Shopify, WhatsApp, Queue)
│   ├── shopify.adapter.ts     # Interface & live/mock implementations
│   ├── whatsapp.adapter.ts    # Interface & live/mock implementations
│   └── queue.adapter.ts       # Interface & live/mock implementations
├── domain/                    # Pure business logic & domain services
│   ├── anti-bot.ts            # Rate limiting, velocity checks, repeat canceller scoring
│   ├── cod-detector.ts        # Payment gateway & keyword matching logic
│   ├── phone-normalizer.ts    # Arabic-Indic digit normalization & E.164 parsing
│   ├── state-machine.ts       # Verification lifecycle & transition rules
│   ├── templates.ts           # EN / AR / Bilingual message templates
│   └── verification.service.ts# Verification orchestration service
├── routes/                    # Thin React Router v7 routes
├── security/                  # Security utilities
│   ├── crypto.server.ts       # AES-256-GCM encryption & HMAC phone hashing
│   ├── pii-logger.server.ts   # Redacted structured JSON logger
│   └── tenant-db.server.ts    # Multi-tenant scoping and helpers
└── root.tsx
```

---

## 4. Domain & Verification Rules

### Phone Normalization
- Converts Eastern Arabic-Indic numerals (`٠-٩`) and Persian / Extended Arabic-Indic numerals (`۰-۹`) to standard ASCII (`0-9`).
- Parses and formats to E.164 using `libphonenumber-js`. Default country: `AE` (United Arab Emirates).
- Generates a tenant-scoped phone hash (`HMAC-SHA256`) for velocity checks and blacklist lookups without storing plaintext phone numbers in unindexed/insecure formats.

### Verification Lifecycle & State Machine
- **States**: `PENDING`, `VERIFIED`, `CANCELLED_BY_BUYER`, `CANCELLED_TIMEOUT`, `RESOLVED_EXTERNALLY`, `NEEDS_REVIEW`.
- **Terminal States**: `VERIFIED`, `CANCELLED_BY_BUYER`, `CANCELLED_TIMEOUT`, `RESOLVED_EXTERNALLY`.
- **Invariance Rule**: Terminal verification states cannot be mutated by late inbound replies.

### Inbound Message Handling & Free-Text Allowlist
- Quick-reply button payloads take precedence (`COD_CONFIRM`, `COD_CANCEL`).
- Free-text fallback is evaluated ONLY when the buyer has exactly 1 `PENDING` order for the given phone number:
  - **Confirm Allowlist**: `yes`, `ok`, `confirm`, `confirmed`, `نعم`, `تم`, `مؤكد`, `اكد`, `أؤكد`.
  - **Cancel Allowlist**: `no`, `cancel`, `cancelled`, `لا`, `الغاء`, `إلغاء`, `الغي`.
  - Any ambiguity, multiple pending orders, or unlisted text transitions state to `NEEDS_REVIEW`.

---

## 5. Security & Multi-Tenancy Principles
- **Mandatory Authentication**: All admin routes call `await authenticate.admin(request)` first.
- **Tenant Isolation**: Every database operation on tenant tables must scope queries by `shopId` derived from `session.shop`.
- **Data Protection**: Sensitive credentials (e.g. WhatsApp access tokens) encrypted via AES-256-GCM with authentication tags.
- **PII Redaction**: All logging pipelines pass through `pii-logger.server.ts` to sanitize customer names, phone numbers, addresses, and auth tokens.
