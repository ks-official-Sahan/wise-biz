import type { OutboxEvent, TxHandle } from "@wise-biz/db";
import type { CommandContext } from "@wise-biz/module-kit";

/**
 * What sales needs from other modules, as structural types: the composition root wires inventory, pricing and tenancy
 * in (modules never import each other, AGENTS.md rule 9). Every port runs in the caller's tenant transaction.
 */

/** The terminal the transport (P1-06 sync) verified: signature, chain, active status and its branch. */
export interface TerminalContext {
  readonly tenantId: string;
  readonly terminalId: string;
  readonly branchId: string;
  readonly requestId: string;
  readonly now: Date;
  readonly ids: { uuidv7(): string };
}

export interface StockMovement {
  readonly locationId: string;
  readonly variantId: string;
  readonly batchId?: string | null;
  /** Signed decimal string (- out, + in). */
  readonly qty: string;
  readonly reason: "sale" | "return" | "writeoff";
  readonly sourceLine: number;
  readonly unitCostMinor?: number | null;
}

export interface BatchFacts {
  readonly variantId: string;
  readonly expiresOn: string | null;
  readonly unitCostMinor: number;
}

export interface InventoryPort {
  recordMovements(
    tx: TxHandle,
    ctx: CommandContext,
    source: { readonly type: string; readonly id: string; readonly occurredAt: Date },
    movements: readonly StockMovement[],
    opts: { readonly sellExpired?: boolean },
  ): Promise<{ readonly events: readonly OutboxEvent[] }>;
  batches(
    tx: TxHandle,
    tenantId: string,
    batchIds: readonly string[],
  ): Promise<ReadonlyMap<string, BatchFacts>>;
  selectBatchesFefo(
    tx: TxHandle,
    tenantId: string,
    q: {
      readonly locationId: string;
      readonly variantId: string;
      readonly qty: string;
      readonly today: string;
    },
  ): Promise<{
    readonly allocations: readonly { readonly batchId: string; readonly qty: string }[];
    readonly shortfall: string;
  }>;
}

export interface QuoteInput {
  readonly priceListId: string;
  readonly lines: readonly {
    readonly id: string;
    readonly variantId: string;
    readonly qty: string;
    readonly priceOverrideMinor?: number;
    readonly batchId?: string;
  }[];
  readonly coupons?: readonly string[];
  readonly customerGroup?: string;
}

/** The parts of the pricing quote a re-price compares. */
export interface QuoteResult {
  readonly engine: string;
  /** `<priceListId>:<version>`. */
  readonly priceListId: string;
  readonly subtotalMinor: number;
  readonly discountMinor: number;
  readonly feeMinor: number;
  readonly taxMinor: number;
  readonly totalMinor: number;
  readonly cashRoundingMinor: number;
  readonly payableMinor: number;
  readonly lines: readonly {
    readonly lineDiscounts: readonly { readonly promotionId: string }[];
    readonly cartDiscounts: readonly { readonly promotionId: string }[];
  }[];
}

export interface PricingPort {
  /** Throws DomainError VALIDATION_FAILED (before any failing SQL) when the cart cannot be priced now. */
  quote(tx: TxHandle, tenantId: string, input: QuoteInput, at: Date): Promise<QuoteResult>;
  /** Per rate, in order: was it recorded for that pair (base = foreign, quote = sale currency) and in force by `at`? */
  knownFxRates(
    tx: TxHandle,
    tenantId: string,
    rates: readonly { base: string; quote: string; rate: string }[],
    at: Date,
  ): Promise<boolean[]>;
}

export interface OperatorFacts {
  readonly active: boolean;
  /** "all" for the owner; otherwise unconditional grants only (a conditional grant never approves offline). */
  readonly permissions: ReadonlySet<string> | "all";
}

export interface TenancyPort {
  operators(
    tx: TxHandle,
    tenantId: string,
    userIds: readonly string[],
  ): Promise<ReadonlyMap<string, OperatorFacts>>;
  /** tenancy.tenants.permissions_version: a device that declares less used a stale policy snapshot. */
  policyVersion(tx: TxHandle, tenantId: string): Promise<number>;
  /** False when the branch is suspended (P2-09): it keeps its data but opens no new shifts. Unknown branch -> true. */
  branchOpen(tx: TxHandle, tenantId: string, branchId: string): Promise<boolean>;
}

/** Payments (P2-08b-3): the QR intents a terminal opened, settled by the sale that names them. */
export interface GatewayTenderPort {
  /** Claims this terminal's captured intent for the sale (exact amount and currency); false when it does not match. */
  claim(
    tx: TxHandle,
    t: TerminalContext,
    req: { intentId: string; saleId: string; amountMinor: number; currency: string },
  ): Promise<boolean>;
  /** Queues gateway refunds for the sale's claimed captures (one intent, up to an amount); returns the amount queued. */
  refund(
    tx: TxHandle,
    t: TerminalContext,
    req: {
      saleId: string;
      currency: string;
      reason: "sale_voided" | "sale_returned";
      intentId?: string;
      amountMinor?: number;
    },
  ): Promise<number>;
}

/** Billing (P2-09 #30): a suspended subscription opens no new shifts; an open shift is never cut off. */
export interface BillingPort {
  suspended(tx: TxHandle, tenantId: string): Promise<boolean>;
}

export interface SalesPorts {
  readonly inventory: InventoryPort;
  readonly pricing: PricingPort;
  readonly tenancy: TenancyPort;
  /** Wired by the composition root; absent only in unit doubles. */
  readonly billing?: BillingPort;
  /** Absent: a gateway tender cannot be verified and is flagged `gateway_tender_unverified`. */
  readonly gateway?: GatewayTenderPort;
}

export interface SalesOptions {
  /** Re-price tolerance (same pricing inputs only): within it a mismatch is flagged, beyond it rejected. */
  readonly priceTolerance?: { readonly bps: number; readonly minMinor: number };
  /** How far a device clock may run ahead of the server. */
  readonly clockSkewMs?: number;
  /** Oldest document accepted (stock ledger partitions exist 12 months back). */
  readonly maxDocumentAgeDays?: number;
  /** A sale may be voided without an override this long after it completed. */
  readonly voidWindowMs?: number;
}

export const DEFAULT_OPTIONS = {
  priceTolerance: { bps: 50, minMinor: 1 },
  clockSkewMs: 5 * 60_000,
  maxDocumentAgeDays: 300,
  voidWindowMs: 30 * 60_000,
} as const satisfies Required<SalesOptions>;
