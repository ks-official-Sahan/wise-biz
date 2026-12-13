import { money } from "@wise-biz/money";
import {
  Badge,
  Button,
  Chip,
  ListRow,
  MoneyText,
  NumberPad,
  Sheet,
  Text,
  createStyles,
} from "@wise-biz/ui";
import { useState } from "react";
import { ScrollView, View } from "react-native";

import { PointsPanel } from "../../loyalty/ui/PointsPanel.tsx";
import { formatMinor } from "../../sell/model/view.ts";
import { foreignCash, parseMajor, suggestedAmounts } from "../model/tender.ts";

import { KeepPanel } from "./KeepPanel.tsx";
import { QrCode } from "./QrCode.tsx";

import type { LoyaltyView } from "../../loyalty/model/loyalty.ts";
import type { FxOption } from "../model/fx.ts";
import type { TenderState } from "../model/session.ts";

const useStyles = createStyles((t) => ({
  body: { padding: t.space[4], gap: t.space[3], maxHeight: 640 },
  due: { alignItems: "center", gap: t.space[1] },
  row: { flexDirection: "row", flexWrap: "wrap", gap: t.space[2] },
  entry: { alignItems: "flex-end" },
  done: { alignItems: "center", gap: t.space[3], paddingVertical: t.space[4] },
}));

export interface TenderSheetProps {
  readonly visible: boolean;
  readonly state: TenderState;
  readonly payableMinor: number;
  readonly currency: string;
  readonly locale: string;
  /** False hides the card button (no terminal set up, or offline without store and forward). */
  readonly cardAvailable: boolean;
  readonly onCash: (receivedMinor: number) => void;
  /** Currencies with a current synced rate; empty hides the currency choice. */
  readonly fx?: readonly FxOption[] | undefined;
  readonly onForeignCash?: (f: { currency: string; receivedMinor: number; fxRate: string }) => void;
  readonly onCard: () => void;
  readonly onCancelCard: () => void;
  readonly onRemove: (id: string) => void;
  readonly onReprint: () => void;
  readonly onRetrySave: () => void;
  readonly onClearCardBlock: () => void;
  /** Set only when QR payments are possible (gateway configured, till online): shows the QR action. */
  readonly qr?:
    | {
        readonly onPay: () => void;
        readonly onCancel: () => void;
        readonly onClearBlock: () => void;
      }
    | undefined;
  readonly onClose: () => void;
  readonly onNewSale: () => void;
  /** Set only when a customer is attached and loyalty is enabled: shows the Points action. */
  readonly points?:
    | {
        readonly view: LoyaltyView;
        readonly customerId: string;
        readonly onRedeem: (amountMinor: number) => void;
      }
    | undefined;
  /** Change to points (ADR 0037): used in the keep phase, after cash with change. */
  readonly keep?:
    | {
        readonly customerAttached: boolean;
        readonly onKeep: (minor: number, phone: string | undefined) => Promise<void>;
        readonly onSkip: () => void;
      }
    | undefined;
}

const KIND = {
  cash: "Cash",
  card: "Card",
  bank_transfer: "QR",
  voucher: "Voucher",
  store_credit: "Store credit",
  loyalty: "Points",
} as const;

/**
 * Tender sheet: what is owed, quick cash amounts, a keypad for any amount, card, and the tenders so far. After the sale
 * is saved it turns into the change screen (change is the biggest thing on it) with the print state.
 */
export function TenderSheet(p: TenderSheetProps) {
  const s = useStyles();
  const [entry, setEntry] = useState("");
  const [pointsOpen, setPointsOpen] = useState(false);
  // The currency the keypad counts in: undefined is the sale currency.
  const [fxPick, setFxPick] = useState<FxOption>();
  const { state } = p;
  const owed = state.remainingMinor;
  const money_ = (minor: number) => money(minor, p.currency);
  const entryCurrency = fxPick?.currency ?? p.currency;
  const typed = entry === "" ? undefined : parseMajor(entry, entryCurrency);
  const fxPreview =
    fxPick === undefined || typed === undefined
      ? undefined
      : foreignCash(owed, p.currency, {
          currency: fxPick.currency,
          receivedMinor: typed,
          fxRate: fxPick.rate,
        });
  const fxOptions = p.onForeignCash === undefined ? [] : (p.fx ?? []);

  const pickCurrency = (o: FxOption | undefined) => {
    setFxPick(o);
    setEntry("");
  };

  const submitEntry = () => {
    if (typed === undefined || typed <= 0) return;
    if (fxPick === undefined) p.onCash(typed);
    else if (fxPreview !== undefined && fxPreview.amountMinor > 0)
      p.onForeignCash?.({ currency: fxPick.currency, receivedMinor: typed, fxRate: fxPick.rate });
    else return;
    setEntry("");
  };

  if (state.phase === "done") {
    return (
      <Sheet visible={p.visible} title="Sale complete" onClose={p.onNewSale} testID="tender-sheet">
        <View style={s.done}>
          {state.changeMinor > 0 ? (
            <>
              <Text variant="heading">Change due</Text>
              <View testID="tender-change">
                <MoneyText
                  value={money_(state.changeMinor)}
                  locale={p.locale}
                  size="total"
                  emphasis
                />
              </View>
            </>
          ) : (
            <Text variant="heading">Paid in full</Text>
          )}
          {(state.keptMinor ?? 0) > 0 ? (
            <Text tone="muted" testID="tender-kept">
              {`${formatMinor(state.keptMinor ?? 0, p.currency, p.locale)} kept as points`}
            </Text>
          ) : null}
          {state.printed === "failed" ? (
            <View role="alert" style={s.done}>
              <Text tone="danger" testID="tender-print-failed">
                The receipt did not print. The sale is saved.
              </Text>
              <Button
                label="Print again"
                variant="secondary"
                onPress={p.onReprint}
                testID="tender-reprint"
              />
            </View>
          ) : state.printed === "none" ? (
            <Text tone="muted" testID="tender-no-printer">
              No printer is set up on this terminal.
            </Text>
          ) : (
            <Text tone="muted">{state.printed === "ok" ? "Receipt printed." : "Printing…"}</Text>
          )}
          <Button
            label="New sale"
            onPress={p.onNewSale}
            fullWidth
            size="lg"
            testID="tender-new-sale"
          />
        </View>
      </Sheet>
    );
  }

  const busy = state.phase !== "tendering";
  // Escape, back and the backdrop must not abandon a card or QR prompt, a save in progress or captured money.
  const captured = state.tenders.some((t) => t.kind === "card" || t.gateway !== undefined);
  const canClose = state.phase === "tendering" && !captured;
  const close = canClose ? p.onClose : () => undefined;
  return (
    <Sheet visible={p.visible} title="Payment" onClose={close} testID="tender-sheet">
      <ScrollView contentContainerStyle={s.body}>
        <View style={s.due}>
          <Text tone="muted">Amount due</Text>
          <View testID="tender-due">
            <MoneyText value={money_(owed)} locale={p.locale} size="total" emphasis />
          </View>
          {owed < p.payableMinor ? (
            <Text
              variant="caption"
              tone="muted"
            >{`Total ${formatMinor(p.payableMinor, p.currency, p.locale)}`}</Text>
          ) : null}
        </View>

        {state.message === undefined ? null : (
          <View role="alert">
            <Text
              tone={state.message.tone === "danger" ? "danger" : "muted"}
              testID="tender-message"
            >
              {state.message.text}
            </Text>
          </View>
        )}

        {state.phase === "keep" && p.keep !== undefined ? (
          <KeepPanel
            keepableMinor={state.keepableMinor ?? 0}
            currency={p.currency}
            locale={p.locale}
            customerAttached={p.keep.customerAttached}
            onKeep={p.keep.onKeep}
            onSkip={p.keep.onSkip}
          />
        ) : state.phase === "qr" ? (
          <View style={s.done}>
            {state.qr === undefined ? (
              <Badge tone="info" label="Getting the QR code" />
            ) : (
              <>
                <QrCode
                  value={state.qr.payload}
                  size={240}
                  label={`QR code to pay ${formatMinor(state.qr.amountMinor, p.currency, p.locale)}`}
                />
                <Text variant="title" numeric testID="tender-qr-amount">
                  {formatMinor(state.qr.amountMinor, p.currency, p.locale)}
                </Text>
                <Badge tone="info" label="Waiting for the customer to pay" />
              </>
            )}
            <Button
              label="Cancel QR"
              variant="secondary"
              onPress={p.qr?.onCancel ?? (() => undefined)}
              testID="tender-cancel-qr"
            />
          </View>
        ) : state.phase === "card" ? (
          <View style={s.done}>
            <Badge
              tone="info"
              label={
                state.cardState === "pending" ? "Waiting for the card" : "Starting the terminal"
              }
            />
            <Button
              label="Cancel card"
              variant="secondary"
              onPress={p.onCancelCard}
              testID="tender-cancel-card"
            />
          </View>
        ) : (
          <>
            {p.points === undefined ? null : (
              <>
                <Button
                  label={pointsOpen ? "Hide points" : "Pay with points"}
                  variant="secondary"
                  onPress={() => {
                    setPointsOpen((o) => !o);
                  }}
                  disabled={busy}
                  fullWidth
                  testID="tender-points-toggle"
                />
                {pointsOpen ? (
                  <PointsPanel
                    view={p.points.view}
                    customerId={p.points.customerId}
                    currency={p.currency}
                    remainingMinor={owed}
                    tenders={state.tenders}
                    locale={p.locale}
                    onRedeem={p.points.onRedeem}
                  />
                ) : null}
              </>
            )}
            {fxOptions.length === 0 ? null : (
              <View style={s.row} accessibilityRole="radiogroup" accessibilityLabel="Cash currency">
                <Chip
                  label={p.currency}
                  selected={fxPick === undefined}
                  onPress={() => {
                    pickCurrency(undefined);
                  }}
                  testID="tender-fx-base"
                />
                {fxOptions.map((o) => (
                  <Chip
                    key={o.currency}
                    label={o.currency}
                    selected={fxPick?.currency === o.currency}
                    onPress={() => {
                      pickCurrency(o);
                    }}
                    testID={`tender-fx-${o.currency}`}
                  />
                ))}
              </View>
            )}
            {fxPick === undefined ? (
              <View style={s.row}>
                {suggestedAmounts(owed, p.currency).map((a, i) => (
                  <Chip
                    key={a}
                    label={
                      a === owed
                        ? `Exact ${formatMinor(a, p.currency, p.locale)}`
                        : formatMinor(a, p.currency, p.locale)
                    }
                    selected={false}
                    onPress={() => {
                      p.onCash(a);
                    }}
                    testID={`tender-suggest-${String(i)}`}
                  />
                ))}
              </View>
            ) : (
              <Text variant="caption" tone="muted" testID="tender-fx-rate">
                {`1 ${fxPick.currency} = ${fxPick.rate} ${p.currency}`}
              </Text>
            )}
            <View style={s.entry}>
              <Text variant="title" numeric testID="tender-entry">
                {`${fxPick === undefined ? "" : `${fxPick.currency} `}${entry === "" ? "0" : entry}`}
              </Text>
              {fxPreview === undefined ? null : (
                <Text variant="caption" tone="muted" testID="tender-fx-worth">
                  {`Worth ${p.currency} ${formatMinor(fxPreview.amountMinor + fxPreview.changeMinor, p.currency, p.locale)}`}
                </Text>
              )}
            </View>
            <NumberPad
              allowDecimal
              onKey={(k) => {
                if (k === "delete") setEntry((e) => e.slice(0, -1));
                else if (k === "." && entry.includes(".")) return;
                else if (entry.length < 12) setEntry((e) => e + k);
              }}
              onSubmit={submitEntry}
              testID="tender-pad"
            />
            <Button
              label={fxPick === undefined ? "Take cash" : `Take ${fxPick.currency} cash`}
              onPress={submitEntry}
              disabled={
                busy ||
                typed === undefined ||
                typed <= 0 ||
                state.needsSave === true ||
                (fxPick !== undefined && (fxPreview?.amountMinor ?? 0) <= 0)
              }
              fullWidth
              testID="tender-cash"
            />
            {state.needsSave === true ? (
              <Button
                label="Save sale"
                onPress={p.onRetrySave}
                fullWidth
                testID="tender-retry-save"
              />
            ) : null}
            {state.cardBlocked === true ? (
              <Button
                label="I checked the terminal"
                variant="secondary"
                onPress={p.onClearCardBlock}
                fullWidth
                testID="tender-clear-block"
              />
            ) : null}
            {state.qrBlocked === true && p.qr !== undefined ? (
              <Button
                label="I checked the QR payment"
                variant="secondary"
                onPress={p.qr.onClearBlock}
                fullWidth
                testID="tender-clear-qr-block"
              />
            ) : null}
            {p.qr !== undefined && state.qrBlocked !== true ? (
              <Button
                label="Pay by QR"
                variant="secondary"
                onPress={p.qr.onPay}
                disabled={busy || state.needsSave === true}
                fullWidth
                testID="tender-qr"
              />
            ) : null}
            {p.cardAvailable && state.cardBlocked !== true ? (
              <Button
                label="Pay by card"
                variant="secondary"
                onPress={p.onCard}
                disabled={busy}
                fullWidth
                testID="tender-card"
              />
            ) : null}
          </>
        )}

        {state.tenders.length === 0 ? null : (
          <View>
            <Text variant="label" tone="muted">
              Paid so far
            </Text>
            {state.tenders.map((t) => (
              <ListRow
                key={t.id}
                title={
                  t.card?.last4 !== undefined
                    ? `${KIND[t.kind]} ****${t.card.last4}`
                    : t.foreign !== undefined
                      ? `${KIND[t.kind]} ${t.foreign.currency} ${formatMinor(t.foreign.amountMinor, t.foreign.currency, p.locale)}`
                      : KIND[t.kind]
                }
                trailing={<MoneyText value={money_(t.amountMinor)} locale={p.locale} size="sm" />}
                {...(t.kind === "card" || t.gateway !== undefined
                  ? {}
                  : {
                      onPress: () => {
                        p.onRemove(t.id);
                      },
                    })}
              />
            ))}
          </View>
        )}
        <Button
          label="Back to cart"
          variant="ghost"
          onPress={close}
          fullWidth
          disabled={
            state.phase === "card" ||
            state.phase === "qr" ||
            state.phase === "keep" ||
            state.phase === "committing" ||
            captured
          }
        />
      </ScrollView>
    </Sheet>
  );
}
