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

export interface PaymentsDeps {
  gateway: GatewayAdapter | undefined;
  orders: OrderPaymentPort;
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
