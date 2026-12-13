import { takeCardPayment } from "@wise-biz/payments-adapters";
import { TransportError } from "@wise-biz/sync";

import { cashTender, foreignCash, keepableChange, paid, remaining } from "./tender.ts";

import type { CommittedSale } from "./commit.ts";
import type { TenderEntry } from "./tender.ts";
import type { CardOutcome, IntentState, PaymentAdapter } from "@wise-biz/payments-adapters";

export type TenderPhase = "tendering" | "card" | "qr" | "keep" | "committing" | "done";

/** A gateway QR payment intent as the API answers it (`/v1/payments/terminal/intents`). */
export interface QrIntent {
  readonly id: string;
  readonly state: "created" | "pending" | "succeeded" | "failed" | "canceled";
  readonly amountMinor: number;
  readonly capturedMinor: number;
  /** What the customer scans; null when the gateway could not be reached. */
  readonly qrPayload: string | null;
  readonly createdAt: string;
  readonly expiresAt: string;
}

/** Online port to the payments API. Rejects with `TransportError` (status 0: no answer). */
export interface QrPort {
  readonly open: (b: { id: string; amountMinor: number; currency: string }) => Promise<QrIntent>;
  readonly get: (id: string) => Promise<QrIntent>;
  readonly cancel: (id: string) => Promise<QrIntent>;
}

const QR_POLL_MS = 2_000;
const QR_OPEN_TRIES = 3;
/** A payments call that has not answered by now counts as no answer, so the cashier is never stuck on it. */
const QR_CALL_MS = 10_000;
const noAnswer = (e: unknown) => e instanceof TransportError && e.status === 0;

function bounded<T>(call: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new TransportError("no answer from the payments service", { status: 0 }));
    }, QR_CALL_MS);
  });
  return Promise.race([call, late]).finally(() => {
    clearTimeout(timer);
  });
}

export interface TenderState {
  readonly phase: TenderPhase;
  readonly tenders: readonly TenderEntry[];
  readonly remainingMinor: number;
  readonly changeMinor: number;
  /** Live terminal state while a card payment runs. */
  readonly cardState?: IntentState;
  /** What to tell the cashier, or nothing. */
  readonly message?: { readonly tone: "danger" | "info"; readonly text: string };
  readonly sale?: CommittedSale;
  /** The sale is saved but the receipt did not print (or no printer is set up). */
  readonly printed?: "ok" | "failed" | "none";
  /** Paid in full but the save failed: the cashier can retry saving; nothing else is possible. */
  readonly needsSave?: boolean;
  /** A card result is unknown: no new card attempt until the cashier confirms the terminal was checked. */
  readonly cardBlocked?: boolean;
  /** The QR code on screen while a QR payment runs. */
  readonly qr?: { readonly payload: string; readonly amountMinor: number };
  /** A QR result is unknown: no new QR attempt until the cashier checks the payment. */
  readonly qrBlocked?: boolean;
  /** In the keep phase: the most change the customer can keep as points (ADR 0037). */
  readonly keepableMinor?: number;
  /** Change the customer kept as points on this sale. */
  readonly keptMinor?: number;
}

export interface TenderDeps {
  readonly payableMinor: number;
  readonly currency: string;
  /** The sale id: used for the card reference and for the committed sale, so both are one thing. */
  readonly saleRef: string;
  readonly adapter: PaymentAdapter | undefined;
  readonly online: () => boolean;
  readonly newId: () => string;
  /**
   * Commits the sale locally with these tenders (one transaction). `customerId` is set when the customer was found or
   * joined while keeping change as points, and replaces the cart's (which was empty or the same).
   */
  readonly commit: (
    tenders: readonly TenderEntry[],
    saleId: string,
    customerId?: string,
  ) => Promise<CommittedSale>;
  /** Prints the receipt of a committed sale; rejects when the printer fails. Undefined: no printer set up. */
  readonly print:
    ((sale: CommittedSale, tenders: readonly TenderEntry[]) => Promise<void>) | undefined;
  readonly onChange: (state: TenderState) => void;
  /** QR payments through the gateway; undefined hides them. */
  readonly qr?: QrPort;
  /** Offer change to points after cash with change (loyalty on in the sale's currency; ADR 0037). */
  readonly keepOffer?: boolean;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

/**
 * One payment, from the tender sheet to a finished sale. Cash and card tenders add up until nothing is owed; the sale
 * commits locally (one transaction) the moment it is fully paid; printing starts right after and can fail without
 * undoing the sale. A card decline or timeout leaves the cart and the other tenders exactly as they were.
 */
export function createTenderSession(d: TenderDeps) {
  let tenders: TenderEntry[] = [];
  let phase: TenderPhase = "tendering";
  let cardState: IntentState | undefined;
  let message: TenderState["message"];
  let sale: CommittedSale | undefined;
  let printed: TenderState["printed"];
  let attempt = 0;
  let cancelRequested = false;
  let cardBlocked = false;
  let qr: TenderState["qr"];
  let qrCancel = false;
  let qrBlocked = false;
  // Change to points: the amount, the customer it is for, and the cash tender whose change it came off.
  let kept = 0;
  let keptFor: string | undefined;
  let keptOn: string | undefined;
  const qrCancelled = () => qrCancel; // set by cancelQr while takeQr awaits
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = d.now ?? Date.now;

  const snapshot = (): TenderState => ({
    phase,
    tenders,
    remainingMinor: remaining(d.payableMinor, tenders),
    changeMinor: tenders.reduce((n, t) => n + (t.changeMinor ?? 0), 0),
    ...(cardState === undefined ? {} : { cardState }),
    ...(message === undefined ? {} : { message }),
    ...(sale === undefined ? {} : { sale }),
    ...(printed === undefined ? {} : { printed }),
    ...(phase === "tendering" && tenders.length > 0 && remaining(d.payableMinor, tenders) === 0
      ? { needsSave: true }
      : {}),
    ...(cardBlocked ? { cardBlocked } : {}),
    ...(qr === undefined ? {} : { qr }),
    ...(qrBlocked ? { qrBlocked } : {}),
    ...(phase === "keep" ? { keepableMinor: keepableChange(tenders) } : {}),
    ...(kept > 0 ? { keptMinor: kept } : {}),
  });
  const emit = () => {
    d.onChange(snapshot());
  };

  /** Ends the QR prompt without a tender. */
  function qrBack(tone: "danger" | "info", text: string): void {
    phase = "tendering";
    qr = undefined;
    message = { tone, text };
    emit();
  }

  /** The gateway has an answer for the intent: add the tender, refuse it, or go back. */
  async function qrSettle(i: QrIntent, amount: number): Promise<void> {
    if (i.state === "succeeded" && i.capturedMinor === amount) {
      qr = undefined;
      tenders = [
        ...tenders,
        { id: d.newId(), kind: "bank_transfer", amountMinor: amount, gateway: { intentId: i.id } },
      ];
      if (remaining(d.payableMinor, tenders) === 0) await finish();
      else {
        phase = "tendering";
        emit();
      }
    } else if (i.state === "succeeded") {
      // The server raises an unclaimed capture for the refund; the till never counts money it did not ask for.
      qrBack(
        "danger",
        "The QR payment captured a different amount. Refund it from the payments page.",
      );
    } else if (i.state === "failed")
      qrBack("info", "The QR payment failed. Try again or take another tender.");
    else qrBack("info", "The QR payment was cancelled.");
  }

  /** Asks the gateway to cancel; its answer decides. No answer: block, since the customer may have paid. */
  async function qrCancelNow(
    port: QrPort,
    id: string,
    amount: number,
    why?: string,
  ): Promise<void> {
    let i: QrIntent | undefined;
    try {
      i = await bounded(port.cancel(id));
    } catch {
      i = undefined;
    }
    if (i?.state === "succeeded" || i?.state === "failed") return qrSettle(i, amount);
    if (i?.state === "canceled") {
      qrBack("info", why ?? "The QR payment was cancelled.");
      return;
    }
    qrBlocked = true;
    qrBack(
      "danger",
      "Could not confirm the QR payment. Check the payments page before trying again.",
    );
  }

  async function finish(): Promise<void> {
    phase = "committing";
    message = undefined;
    emit();
    try {
      sale = await d.commit(tenders, d.saleRef, keptFor);
    } catch (e) {
      phase = "tendering";
      message = {
        tone: "danger",
        text: e instanceof Error ? e.message : "The sale could not be saved.",
      };
      emit();
      return;
    }
    phase = "done";
    if (d.print === undefined) {
      printed = "none";
      emit();
      return;
    }
    emit();
    try {
      await d.print(sale, tenders);
      printed = "ok";
    } catch {
      printed = "failed";
    }
    emit();
  }

  return {
    state: snapshot,

    /** Cash handed over now. Less than what is owed makes a partial tender; more gives change and finishes the sale. */
    async addCash(receivedMinor: number): Promise<void> {
      if (phase !== "tendering") return;
      const left = remaining(d.payableMinor, tenders);
      const { amountMinor, changeMinor } = cashTender(left, receivedMinor);
      if (amountMinor <= 0) return;
      tenders = [
        ...tenders,
        {
          id: d.newId(),
          kind: "cash",
          amountMinor,
          receivedMinor: Math.trunc(receivedMinor),
          ...(changeMinor > 0 ? { changeMinor } : {}),
        },
      ];
      message = undefined;
      if (remaining(d.payableMinor, tenders) > 0) emit();
      else if (d.keepOffer === true && keepableChange(tenders) > 0) {
        phase = "keep"; // the customer may keep some change as points before the sale is saved
        emit();
      } else await finish();
    },

    /**
     * The customer keeps `minor` of the change as points (ADR 0037): it comes off the cash tender's change and the sale
     * is saved for `customerId`. Ignored outside the keep phase or above the change.
     */
    async keep(minor: number, customerId: string): Promise<boolean> {
      if (phase !== "keep" || customerId === "") return false;
      const k = Math.trunc(minor);
      let i = tenders.length - 1;
      while (
        i >= 0 &&
        !(
          tenders[i]?.kind === "cash" &&
          tenders[i]?.foreign === undefined &&
          (tenders[i]?.changeMinor ?? 0) >= k
        )
      )
        i--;
      const t = tenders[i];
      if (t === undefined || !(k > 0)) return false;
      const { changeMinor = 0, ...rest } = t;
      tenders = tenders.map((x, j) =>
        j !== i ? x : changeMinor > k ? { ...rest, changeMinor: changeMinor - k } : rest,
      );
      kept = k;
      keptFor = customerId;
      keptOn = t.id;
      await finish();
      return true;
    },

    /** The customer takes all the change: the sale is saved as it was. */
    async skipKeep(): Promise<void> {
      if (phase === "keep") await finish();
    },

    /** Cash in another currency at a synced rate; change is given in the sale currency. */
    async addForeignCash(f: {
      currency: string;
      receivedMinor: number;
      fxRate: string;
    }): Promise<void> {
      if (phase !== "tendering") return;
      const t = foreignCash(remaining(d.payableMinor, tenders), d.currency, f);
      if (t === undefined || t.amountMinor <= 0) return;
      tenders = [
        ...tenders,
        {
          id: d.newId(),
          kind: "cash",
          amountMinor: t.amountMinor,
          ...(t.changeMinor > 0 ? { changeMinor: t.changeMinor } : {}),
          foreign: t.foreign,
        },
      ];
      message = undefined;
      if (remaining(d.payableMinor, tenders) === 0) await finish();
      else emit();
    },

    /** Loyalty points redeemed for `amountMinor` (already planned and capped by the caller); settled by the server after the sale. */
    async addLoyalty(amountMinor: number): Promise<void> {
      if (phase !== "tendering") return;
      const amount = Math.min(Math.trunc(amountMinor), remaining(d.payableMinor, tenders));
      if (amount <= 0) return;
      tenders = [...tenders, { id: d.newId(), kind: "loyalty", amountMinor: amount }];
      message = undefined;
      if (remaining(d.payableMinor, tenders) === 0) await finish();
      else emit();
    },

    /** Charges the card for what is left (or `amountMinor` when splitting). */
    async takeCard(amountMinor?: number): Promise<void> {
      if (phase !== "tendering" || d.adapter === undefined || cardBlocked) return;
      const left = remaining(d.payableMinor, tenders);
      const amount = Math.min(amountMinor ?? left, left);
      if (amount <= 0) return;
      phase = "card";
      cardState = undefined;
      message = undefined;
      cancelRequested = false;
      emit();
      let outcome: CardOutcome;
      try {
        outcome = await takeCardPayment({
          adapter: d.adapter,
          amountMinor: amount,
          currency: d.currency,
          reference: d.saleRef,
          attempt: ++attempt,
          online: d.online(),
          cancelled: () => cancelRequested,
          onState: (s) => {
            cardState = s;
            emit();
          },
          ...(d.sleep === undefined ? {} : { sleep: d.sleep }),
          ...(d.now === undefined ? {} : { now: d.now }),
        });
      } catch {
        outcome = {
          ok: false,
          reason: "uncertain",
          message: "Could not confirm the card result. Check the terminal before trying again.",
        };
      }
      cardState = undefined;
      if (!outcome.ok && outcome.reason === "uncertain") cardBlocked = true;
      if (!outcome.ok) {
        phase = "tendering";
        message = {
          tone: outcome.reason === "uncertain" ? "danger" : "info",
          text: outcome.message,
        };
        emit();
        return;
      }
      const card = outcome.intent.card;
      tenders = [
        ...tenders,
        {
          id: d.newId(),
          kind: "card",
          amountMinor: amount,
          card: {
            provider: "terminal",
            providerRef: outcome.intent.id,
            ...(card?.authCode === undefined ? {} : { authCode: card.authCode }),
            ...(card?.last4 === undefined ? {} : { last4: card.last4 }),
            ...(card?.brand === undefined ? {} : { brand: card.brand }),
          },
        },
      ];
      if (remaining(d.payableMinor, tenders) === 0) await finish();
      else {
        phase = "tendering";
        emit();
      }
    },

    /** Shows a QR code for what is left (or `amountMinor` when splitting) and waits for the gateway to capture it. */
    async takeQr(amountMinor?: number): Promise<void> {
      if (phase !== "tendering" || d.qr === undefined || qrBlocked) return;
      const left = remaining(d.payableMinor, tenders);
      const amount = Math.min(Math.trunc(amountMinor ?? left), left);
      if (amount <= 0) return;
      if (!d.online()) {
        message = { tone: "info", text: "QR payments need a connection. Take cash or card." };
        emit();
        return;
      }
      phase = "qr";
      message = undefined;
      qrCancel = false;
      emit();
      const id = d.newId();
      let i: QrIntent | undefined;
      // Same id on every try: the server replays the intent instead of opening a second one.
      for (let n = 1; i === undefined; n++) {
        try {
          i = await bounded(d.qr.open({ id, amountMinor: amount, currency: d.currency }));
        } catch (e) {
          if (!noAnswer(e) || n >= QR_OPEN_TRIES) {
            const text = noAnswer(e)
              ? "No connection to the payments service."
              : e instanceof Error
                ? e.message
                : "QR payment failed.";
            qrBack("info", text);
            return;
          }
          await sleep(QR_POLL_MS);
        }
      }
      if (i.qrPayload === null)
        return qrCancelNow(
          d.qr,
          id,
          amount,
          "QR payments are unavailable right now. Take another tender.",
        );
      qr = { payload: i.qrPayload, amountMinor: amount };
      emit();
      // The code's own lifetime from now: the till clock may differ from the server's.
      const expires = now() + Date.parse(i.expiresAt) - Date.parse(i.createdAt);
      for (;;) {
        if (qrCancelled()) return qrCancelNow(d.qr, id, amount);
        if (now() >= expires)
          return qrCancelNow(d.qr, id, amount, "The QR code expired. Try again.");
        await sleep(QR_POLL_MS);
        try {
          i = await bounded(d.qr.get(id));
        } catch {
          continue; // a lost answer is not a failed payment
        }
        if (i.state === "succeeded" || i.state === "failed" || i.state === "canceled")
          return qrSettle(i, amount);
      }
    },

    /** The cashier gives up on the QR prompt; the gateway's cancel answer decides what happened. */
    cancelQr(): void {
      qrCancel = true;
    },

    /** The cashier checked the payment: QR payments are allowed again. */
    clearQrBlock(): void {
      qrBlocked = false;
      message = undefined;
      emit();
    },

    /** The cashier checked the terminal: card payments are allowed again. */
    clearCardBlock(): void {
      cardBlocked = false;
      message = undefined;
      emit();
    },

    /** Retries saving a sale that is fully paid but failed to save (same sale id, so it cannot be saved twice). */
    async retrySave(): Promise<void> {
      if (phase !== "tendering" || remaining(d.payableMinor, tenders) !== 0 || tenders.length === 0)
        return;
      await finish();
    },

    /** The cashier gives up on the card prompt. */
    cancelCard(): void {
      cancelRequested = true;
    },

    /** Takes a cash tender back (before the sale is saved). Card and QR tenders are captured money: not removable here. */
    removeTender(id: string): void {
      if (phase !== "tendering") return;
      const t = tenders.find((x) => x.id === id);
      if (t === undefined || t.kind === "card" || t.gateway !== undefined) return;
      // A failed save after a keep: hand the kept change back to its tender, so no sale keeps change it no longer has.
      if (kept > 0)
        tenders = tenders.map((x) =>
          x.id !== keptOn ? x : { ...x, changeMinor: (x.changeMinor ?? 0) + kept },
        );
      kept = 0;
      keptFor = undefined;
      keptOn = undefined;
      tenders = tenders.filter((x) => x.id !== id);
      emit();
    },

    /** Prints again after a failed print (the sale is already saved). */
    async reprint(): Promise<void> {
      if (phase !== "done" || sale === undefined || d.print === undefined) return;
      try {
        await d.print(sale, tenders);
        printed = "ok";
      } catch {
        printed = "failed";
      }
      emit();
    },

    paid: () => paid(tenders),
  };
}

export type TenderSession = ReturnType<typeof createTenderSession>;
