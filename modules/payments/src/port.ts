import type { TxHandle } from "@wise-biz/db";
import type { GatewayAdapter } from "@wise-biz/payments-adapters/gateway";

export interface OrderPaymentPort {
  /** Inside the caller's tx. Never throws for business refusals. */
  balanceDue(
    tx: TxHandle,
    tenantId: string,
    orderId: string,
  ): Promise<{ currency: string; dueMinor: number; open: boolean } | null>;
  recordGatewayPayment(
    tx: TxHandle,
    input: {
      tenantId: string;
      orderId: string;
      amountMinor: number;
      currency: string;
      method: "card" | "transfer";
      reference: string;
      requestId: string;
      now: Date;
      ids: { uuidv7(): string };
    },
  ): Promise<
    | { accepted: true }
    | { accepted: false; reason: "not_found" | "closed" | "currency" | "overpaid" }
  >;
}

/** The pay link as payments hands it to the shortlinks module to store (P2-08b-4). */
export interface PayLink {
  id: string;
  tenantId: string;
  orderId: string;
  /** Null: whatever is due when the shopper opens it. */
  amountMinor: number | null;
  expiresAt: Date;
  createdBy: string;
  now: Date;
}

/** A stored pay link without its code (the code is shown once, at creation). */
export interface PayLinkRow {
  id: string;
  orderId: string;
  amountMinor: number | null;
  expiresAt: Date;
  createdAt: Date;
  revokedAt: Date | null;
}

/** Stores, lists and revokes pay links in the caller's tx (shortlinks implements it). */
export interface PayLinkIssuer {
  issue(tx: TxHandle, link: PayLink): Promise<{ code: string; url: string }>;
  /** The order's links, newest first. */
  list(tx: TxHandle, tenantId: string, orderId: string): Promise<PayLinkRow[]>;
  /** Revokes an unrevoked link. Undefined: unknown id; `revoked: false`: it was already revoked. */
  revoke(
    tx: TxHandle,
    tenantId: string,
    id: string,
    by: string,
    now: Date,
  ): Promise<{ row: PayLinkRow; revoked: boolean } | undefined>;
}

export interface PaymentsDeps {
  gateway: GatewayAdapter | undefined;
  orders: OrderPaymentPort;
  /** Pay links (P2-08b-4). Absent: creating a link is a 409. */
  payLinks?: PayLinkIssuer;
  /** Intent lifetime; default 15 minutes. */
  intentTtlMs?: number;
  /** Dev-only simulator HTTP surface (ADR 0032); verifies its own HMAC. Absent: the path is 404. */
  sandbox?: (req: Request) => Promise<Response>;
  /**
   * Dev-only simulator hosted checkout page (ADR 0032). `deliver` posts the signed webhook to this module's own webhook
   * route and says whether it was accepted. Absent: the path is 404.
   */
  hostedPage?: (
    req: Request,
    deliver: (w: { body: Uint8Array; headers: Record<string, string> }) => Promise<boolean>,
  ) => Promise<Response>;
}

export const DEFAULT_INTENT_TTL_MS = 15 * 60 * 1000;
export const PAY_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
