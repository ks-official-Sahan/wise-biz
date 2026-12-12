import type { OutboxEvent, TxHandle } from "@wise-biz/db";
import type { CommandContext } from "@wise-biz/module-kit";

/**
 * What orders needs from other modules, as structural types. The composition root wires them in (modules never import
 * each other, AGENTS.md rule 9). Every port runs in the caller's tenant transaction, so RLS applies.
 */

export interface HoldLine {
  readonly locationId: string;
  readonly variantId: string;
  /** Decimal string, positive. */
  readonly qty: string;
  readonly sourceLine: number;
}

/** Soft stock holds (inventory's reserve / release / commit). Source type is always "order". */
export interface InventoryPort {
  /** Throws CONFLICT (so the whole transaction rolls back) when a hold would exceed what is on hand. */
  reserve(
    tx: TxHandle,
    ctx: CommandContext,
    source: { readonly type: string; readonly id: string; readonly expiresAt?: Date | null },
    lines: readonly HoldLine[],
  ): Promise<unknown>;
  /** Frees the order's open holds; returns how many were open. */
  releaseReservations(
    tx: TxHandle,
    ctx: CommandContext,
    source: { readonly type: string; readonly id: string },
  ): Promise<number>;
  /** Turns the open holds into sale movements; the returned events commit with the caller's outbox. */
  commitReservations(
    tx: TxHandle,
    ctx: CommandContext,
    source: { readonly type: string; readonly id: string; readonly occurredAt: Date },
  ): Promise<{ readonly events: readonly OutboxEvent[] }>;
}

export interface PricingLineIn {
  readonly id: string;
  readonly variantId: string;
  readonly qty: string;
}

/** The parts of a priced cart orders freezes. Mirrors pricing's `Quote` (PricedCart). */
export interface PricedCart {
  readonly currency: string;
  readonly priceListId: string;
  readonly lines: readonly {
    readonly id: string;
    readonly variantId: string;
    readonly qty: string;
    readonly unitPriceMinor: number;
    /** unit price x qty, before discounts. */
    readonly baseMinor: number;
    /** After every discount. */
    readonly amountMinor: number;
    readonly taxMinor: number;
    readonly totalMinor: number;
  }[];
}

export interface PricingPort {
  /** Throws VALIDATION_FAILED when the cart cannot be priced now (no such list, no price for a variant). */
  quote(
    tx: TxHandle,
    tenantId: string,
    input: { readonly priceListId: string; readonly lines: readonly PricingLineIn[] },
    at: Date,
  ): Promise<PricedCart>;
}

export interface RefsPort {
  branchExists(tx: TxHandle, tenantId: string, branchId: string): Promise<boolean>;
  locationExists(tx: TxHandle, tenantId: string, locationId: string): Promise<boolean>;
}

/** Names for documents and customer emails (tenancy's letterhead, catalog's variant names). */
export interface DocsPort {
  letterhead(
    tx: TxHandle,
    tenantId: string,
    branchId: string,
  ): Promise<{ readonly businessName: string; readonly branchName: string | null }>;
  /** Display names by variant id; a missing id is left out. One query, no N+1. */
  variantNames(
    tx: TxHandle,
    tenantId: string,
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, string>>;
}

/** Operator checks for commands from the till (sync verifies the signature; the operator is a user, so tenancy decides). */
export interface OperatorPort {
  /** False for an unknown or inactive membership. A conditional grant never counts (it cannot be checked offline). */
  can(tx: TxHandle, tenantId: string, userId: string, permission: string): Promise<boolean>;
}

export interface SalesPort {
  /** Branch of a completed (not voided) sale, or null when there is none. Redeem checks the sale it names. */
  saleBranch(tx: TxHandle, tenantId: string, saleId: string): Promise<string | null>;
}

export interface GatewayRefundPort {
  /**
   * Inside the cancel tx: queues gateway refunds for up to `amountMinor` of the order's online captures. Returns the
   * amount queued per payment method (the method the capture was recorded with); the rest is refunded by staff.
   */
  refund(
    tx: TxHandle,
    t: {
      tenantId: string;
      userId: string;
      requestId: string;
      now: Date;
      ids: { uuidv7(): string };
    },
    req: { orderId: string; currency: string; amountMinor: number },
  ): Promise<{ card: number; transfer: number }>;
}

export interface OrdersDeps {
  readonly inventory: InventoryPort;
  readonly pricing: PricingPort;
  readonly refs: RefsPort;
  readonly docs: DocsPort;
  readonly operators: OperatorPort;
  readonly sales: SalesPort;
  readonly gatewayRefunds: GatewayRefundPort;
}
