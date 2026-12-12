/**
 * Online payment gateways (ADR 0032): hosted card checkout and dynamic QR, confirmed by signed webhooks. The server
 * talks to a provider only through `GatewayAdapter`; one folder per provider implements it (`simulator/` first).
 * Card numbers never reach this code: the gateway hosts the card form (SAQ A). Amounts are integer minor units.
 */

export type GatewayMethod = "card_online" | "qr";

export interface GatewayCapabilities {
  readonly methods: readonly GatewayMethod[];
  readonly refunds: boolean;
  readonly partialRefunds: boolean;
  /** ISO 4217 codes the gateway settles in. */
  readonly currencies: readonly string[];
}

export interface GatewayCreate {
  /** Our intent id (UUIDv7); the gateway echoes it as metadata. */
  readonly intentId: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly method: GatewayMethod;
  /** Where the hosted page sends the buyer back (card_online only). */
  readonly returnUrl?: string | undefined;
  readonly expiresAt: Date;
  /** Same key, same gateway payment: a retry after a lost answer never opens a second one. */
  readonly idempotencyKey: string;
}

export interface GatewayCreated {
  /** The gateway's id for this payment; unique per provider. */
  readonly providerRef: string;
  /** Hosted payment page (card_online). */
  readonly redirectUrl?: string | undefined;
  /** String to render as a QR code (qr). */
  readonly qrPayload?: string | undefined;
}

export type GatewayEventType =
  | "payment.pending"
  | "payment.succeeded"
  | "payment.failed"
  | "payment.canceled"
  | "refund.succeeded"
  | "refund.failed";

export interface GatewayCard {
  readonly brand: string;
  readonly last4: string;
  readonly authCode: string;
}

/** A verified webhook, reduced to the fields we keep. Everything else in the payload is dropped. */
export interface GatewayEvent {
  /** The gateway's event id: the dedupe key (the same event may be delivered many times). */
  readonly id: string;
  readonly type: GatewayEventType;
  readonly providerRef: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly occurredAt: Date;
  /** Refund events: the gateway's refund id; our refund id is its idempotency key. */
  readonly refundRef?: string | undefined;
  readonly card?: GatewayCard | undefined;
  /** Short machine code for failures (e.g. `declined`, `expired`); never free text from the buyer. */
  readonly failureCode?: string | undefined;
}

export interface GatewayRefund {
  readonly providerRef: string;
  readonly amountMinor: number;
  readonly currency: string;
  /** Our refund id. */
  readonly idempotencyKey: string;
}

export interface GatewayRefundResult {
  readonly refundRef: string;
  /** `pending`: the gateway confirms later with a `refund.*` webhook. */
  readonly state: "succeeded" | "pending" | "failed";
}

/** One line of a settlement report. Lines from a platform-wide account hold every tenant's payments. */
export interface SettlementLine {
  /** The gateway's id for this line; unique per provider. Re-importing the same line is a no-op. */
  readonly lineId: string;
  readonly kind: "capture" | "refund";
  readonly providerRef: string;
  readonly refundRef?: string | undefined;
  /** Our intent id for captures; our refund id (the idempotency key) for refunds. */
  readonly reference: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly settledAt: Date;
}

/** Thrown by `parseWebhook` for a missing, stale or wrong signature, or a malformed verified body. No detail leaks. */
export class WebhookSignatureError extends Error {
  constructor() {
    super("webhook rejected");
    this.name = "WebhookSignatureError";
  }
}

export interface GatewayAdapter {
  /** Path segment of the webhook route, e.g. `simulator`. */
  readonly provider: string;
  readonly capabilities: GatewayCapabilities;
  readonly createIntent: (input: GatewayCreate) => Promise<GatewayCreated>;
  /** Cancels a pending payment. Resolves even if the gateway already ended it; the webhook tells the outcome. */
  readonly cancel: (providerRef: string) => Promise<void>;
  readonly refund: (input: GatewayRefund) => Promise<GatewayRefundResult>;
  /** Settlement lines with `settledAt` in [from, to). Absent when the gateway has no report. */
  readonly settlements?: (from: Date, to: Date) => Promise<readonly SettlementLine[]>;
  /**
   * Verifies the signature over the exact raw bytes FIRST (constant time, timestamp tolerance), then parses.
   * Throws `WebhookSignatureError` on any failure.
   */
  readonly parseWebhook: (
    raw: Uint8Array,
    header: (name: string) => string | undefined,
    now: Date,
  ) => Promise<GatewayEvent>;
}
