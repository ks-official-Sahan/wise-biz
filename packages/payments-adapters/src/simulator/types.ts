/** Simulator public types; own file so http.ts and index.ts do not import each other. */
import type { GatewayAdapter } from "../gateway.ts";

export interface SimulatorOptions {
  /** HMAC secret, at least 32 characters. */
  readonly secret: string;
  /** Public base of the simulator routes, e.g. `http://localhost:3001/v1/payments/sim`. */
  readonly baseUrl: string;
  readonly clock?: (() => Date) | undefined;
}

export type SimPaymentState = "pending" | "succeeded" | "failed" | "canceled";

export interface SimPayment {
  readonly providerRef: string;
  readonly intentId: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly method: "card_online" | "qr";
  readonly state: SimPaymentState;
  /** Where the hosted page sends the shopper after paying; set by the server at create time. */
  readonly returnUrl?: string | undefined;
}

export interface SimLedgerEntry {
  readonly providerRef: string;
  readonly kind: "capture" | "refund";
  readonly amountMinor: number;
  readonly currency: string;
  readonly at: Date;
  readonly intentId: string;
  readonly lineId: string;
  readonly refundRef?: string | undefined;
  /** Intent id for a capture; the refund idempotency key for a refund. */
  readonly reference: string;
}

export interface SignedWebhook {
  readonly body: Uint8Array;
  readonly headers: Record<string, string>;
}

export interface Simulator extends GatewayAdapter {
  readonly settlements: NonNullable<GatewayAdapter["settlements"]>;
  readonly complete: (
    providerRef: string,
    outcome: "approve" | "decline",
  ) => Promise<SignedWebhook>;
  readonly expire: (providerRef: string) => Promise<SignedWebhook>;
  readonly redeliver: (eventId: string) => Promise<SignedWebhook>;
  readonly payment: (providerRef: string) => SimPayment | undefined;
  readonly ledger: () => readonly SimLedgerEntry[];
}
