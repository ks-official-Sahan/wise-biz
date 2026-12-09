"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";

import { ConfirmAction } from "@/components/confirm-action.tsx";
import {
  Alert,
  Badge,
  Button,
  Empty,
  ErrorState,
  LinkButton,
  Row,
  SelectField,
  SkeletonRows,
  Stack,
  TextField,
  cx,
  styles,
} from "@/components/ui.tsx";
import { isNotFound } from "@/lib/api.ts";
import {
  AUDIENCE_RULE,
  CAMPAIGN_FORM_EMPTY,
  STATUS_LABEL,
  audienceText,
  buildCampaign,
  countersText,
  formFromCampaign,
  isDirty,
  segmentText,
  useAudience,
  useCampaigns,
  useSaveCampaign,
  useSendCampaign,
  type Campaign,
  type CampaignForm,
} from "@/lib/campaigns.ts";
import { type CustomerGroup, useGroups } from "@/lib/customers.ts";
import { useReturnFocus } from "@/lib/procurement.ts";
import { useProfile } from "@/lib/queries.ts";
import { useTenant } from "@/lib/tenant.tsx";

import s from "../customers.module.css";

export default function CampaignsPage() {
  const { tenant } = useTenant();
  const t = tenant.tenantId;
  const profile = useProfile(t);
  const groups = useGroups(t);
  const campaigns = useCampaigns(t);
  /** "new" for a blank draft, else the id of the campaign open in the editor. */
  const [selected, setSelected] = useState("new");
  const currency = profile.data?.currency ?? null;
  const list = campaigns.data ?? [];
  /** Set on save so the editor keeps its campaign while the list refetches (no blank flash). */
  const [justSaved, setJustSaved] = useState<Campaign | null>(null);
  const current =
    list.find((c) => c.id === selected) ?? (justSaved?.id === selected ? justSaved : undefined);
  /** The open editor reports unsaved edits here; switching away would remount it and lose them. */
  const dirtyRef = useRef(false);
  const open = (next: string) => {
    if (next === selected) return;
    if (dirtyRef.current && !window.confirm("Discard your unsaved changes?")) return;
    setJustSaved(null);
    setSelected(next);
  };

  return (
    <Stack>
      <Row spread>
        <h1>Campaigns</h1>
        <div className={s.actions}>
          <LinkButton variant="secondary" href="/customers/groups">
            Groups
          </LinkButton>
          <LinkButton variant="secondary" href="/customers">
            All customers
          </LinkButton>
        </div>
      </Row>
      <p className={styles.muted}>
        Email goes to a segment you choose. {AUDIENCE_RULE} Sent campaigns cannot be changed.
      </p>

      {profile.isSuccess && currency === null ? (
        <Alert tone="info">
          Set the business currency in Settings before using campaigns. Minimum spend is in that
          currency.
        </Alert>
      ) : null}

      {currency !== null && campaigns.isPending ? <SkeletonRows label="Loading campaigns" /> : null}
      {currency !== null && campaigns.isError ? (
        isNotFound(campaigns.error) ? (
          <Empty title="Campaigns are not open to your role">
            Ask an owner to grant customer access.
          </Empty>
        ) : (
          <ErrorState
            error={campaigns.error}
            onRetry={() => {
              void campaigns.refetch();
            }}
          />
        )
      ) : null}

      {currency !== null && campaigns.isSuccess ? (
        <div className={s.split}>
          <section aria-labelledby="campaign-list-heading">
            <Row spread>
              <h2 id="campaign-list-heading">Campaigns</h2>
              <Button
                variant="secondary"
                aria-current={selected === "new" ? "true" : undefined}
                onClick={() => {
                  open("new");
                }}
              >
                New campaign
              </Button>
            </Row>
            {list.length === 0 ? (
              <Empty title="No campaigns yet">Write a draft to start one.</Empty>
            ) : (
              <ul className={s.list} aria-label="Campaigns">
                {list.map((c) => (
                  <CampaignRow
                    key={c.id}
                    campaign={c}
                    groupName={groupName(groups.data, c.segment.groupId)}
                    currency={currency}
                    selected={c.id === selected}
                    onOpen={() => {
                      open(c.id);
                    }}
                  />
                ))}
              </ul>
            )}
          </section>

          <section>
            {groups.isSuccess ? (
              <CampaignEditor
                key={selected}
                t={t}
                currency={currency}
                groups={groups.data}
                campaign={current}
                dirtyRef={dirtyRef}
                onSaved={(c) => {
                  setJustSaved(c);
                  setSelected(c.id);
                }}
              />
            ) : (
              <SkeletonRows label="Loading customer groups" />
            )}
          </section>
        </div>
      ) : null}
    </Stack>
  );
}

function groupName(
  groups: readonly CustomerGroup[] | undefined,
  id: string | null,
): string | undefined {
  return id === null ? undefined : groups?.find((g) => g.id === id)?.name;
}

function CampaignRow({
  campaign,
  groupName: name,
  currency,
  selected,
  onOpen,
}: {
  readonly campaign: Campaign;
  readonly groupName: string | undefined;
  readonly currency: string;
  readonly selected: boolean;
  readonly onOpen: () => void;
}) {
  return (
    <li className={s.item}>
      <Row spread>
        <Button variant="ghost" aria-current={selected ? "true" : undefined} onClick={onOpen}>
          {campaign.name}
        </Button>
        <Badge tone={campaign.status === "sent" ? "accent" : "neutral"}>
          {STATUS_LABEL[campaign.status]}
        </Badge>
      </Row>
      <p className={styles.muted}>Subject: {campaign.subject}</p>
      <p className={styles.muted}>To: {segmentText(campaign.segment, name, currency)}</p>
      {campaign.status === "draft" ? null : <p>{countersText(campaign)}</p>}
    </li>
  );
}

function CampaignEditor({
  t,
  currency,
  groups,
  campaign,
  dirtyRef,
  onSaved,
}: {
  readonly t: string;
  readonly currency: string;
  readonly groups: readonly CustomerGroup[];
  readonly campaign: Campaign | undefined;
  readonly dirtyRef: { current: boolean };
  readonly onSaved: (c: Campaign) => void;
}) {
  const [form, setForm] = useState<CampaignForm>(() =>
    campaign === undefined ? CAMPAIGN_FORM_EMPTY : formFromCampaign(campaign, currency),
  );
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const [sendOpen, setSendOpen] = useState(false);
  const focus = useReturnFocus();
  const headingId = useId();

  const readOnly = campaign !== undefined && campaign.status !== "draft";
  const dirty = campaign !== undefined && isDirty(form, campaign, currency);
  const unsaved = !readOnly && (campaign === undefined ? isBlankEdited(form) : dirty);
  useEffect(() => {
    dirtyRef.current = unsaved;
    return () => {
      dirtyRef.current = false;
    };
  }, [unsaved, dirtyRef]);
  /** The segment the shown audience count was checked for; a save that changes it hides the stale count. */
  const [checkedSegment, setCheckedSegment] = useState<string | null>(null);
  const segmentKey = campaign === undefined ? null : JSON.stringify(campaign.segment);
  const saved = useSaveCampaign(t, onSaved);
  const send = useSendCampaign(t);
  const audience = useAudience(t, campaign?.id ?? "", sendOpen);
  const set = (key: keyof CampaignForm) => (value: string) => {
    setForm((f) => ({ ...f, [key]: value }));
  };
  const groupOptions = useMemo(
    () => [
      { value: "", label: "Any group" },
      ...groups
        .filter((g) => g.archivedAt === null || g.id === form.groupId)
        .map((g) => ({
          value: g.id,
          label: g.archivedAt === null ? g.name : `${g.name} (archived)`,
        })),
    ],
    [groups, form.groupId],
  );

  return (
    <Stack>
      <Row spread>
        <h2 id={headingId}>{campaign === undefined ? "New campaign" : campaign.name}</h2>
        {campaign === undefined ? null : <Badge>{STATUS_LABEL[campaign.status]}</Badge>}
      </Row>

      {readOnly ? (
        <Alert tone="info">
          This campaign is {STATUS_LABEL[campaign.status].toLowerCase()}. It cannot be changed.
        </Alert>
      ) : null}

      <form
        className={s.form}
        aria-labelledby={headingId}
        onSubmit={(e) => {
          e.preventDefault();
          if (readOnly) return;
          const built = buildCampaign(form, currency);
          if (!built.ok) {
            setErrors(built.errors);
            return;
          }
          setErrors(new Map());
          void saved.submit({ id: campaign?.id ?? null, body: built.body });
        }}
      >
        {saved.error === null ? null : <Alert tone="danger">{saved.error}</Alert>}
        <fieldset className={s.fieldset} disabled={readOnly}>
          <TextField
            label="Name"
            required
            help="For your team only. Customers do not see it."
            maxLength={100}
            value={form.name}
            error={errors.get("name")}
            onChange={(e) => {
              set("name")(e.target.value);
            }}
          />
          <TextField
            label="Email subject"
            required
            help="One line, up to 150 characters."
            maxLength={150}
            value={form.subject}
            error={errors.get("subject")}
            onChange={(e) => {
              set("subject")(e.target.value);
            }}
          />
          <BodyField value={form.body} error={errors.get("body")} onChange={set("body")} />

          <h3>Who gets it</h3>
          <p className={styles.muted}>{AUDIENCE_RULE}</p>
          <div className={s.grid}>
            <TextField
              label="Bought in the last (days)"
              inputMode="numeric"
              help="Leave blank for any time."
              value={form.recencyDays}
              error={errors.get("recencyDays")}
              onChange={(e) => {
                set("recencyDays")(e.target.value);
              }}
            />
            <TextField
              label="Minimum visits"
              inputMode="numeric"
              help="Leave blank for any number."
              value={form.minFrequency}
              error={errors.get("minFrequency")}
              onChange={(e) => {
                set("minFrequency")(e.target.value);
              }}
            />
            <TextField
              label={`Minimum spend (${currency})`}
              inputMode="decimal"
              help="Leave blank for any amount."
              value={form.minSpend}
              error={errors.get("minSpend")}
              onChange={(e) => {
                set("minSpend")(e.target.value);
              }}
            />
            <SelectField
              label="Group"
              help="Only customers in this group."
              options={groupOptions}
              value={form.groupId}
              onChange={(e) => {
                set("groupId")(e.target.value);
              }}
            />
          </div>

          {readOnly ? null : (
            <Row spread>
              <Button type="submit" busy={saved.busy}>
                {campaign === undefined ? "Save draft" : "Save changes"}
              </Button>
            </Row>
          )}
        </fieldset>
      </form>

      {campaign === undefined ? null : (
        <Stack>
          <Row spread>
            <Button
              variant="secondary"
              disabled={readOnly}
              busy={audience.isFetching && !sendOpen}
              onClick={() => {
                setCheckedSegment(segmentKey);
                void audience.refetch();
              }}
            >
              Check audience
            </Button>
            <p aria-live="polite" className={styles.muted}>
              {audience.isSuccess && !sendOpen && checkedSegment === segmentKey
                ? audienceText(audience.data)
                : null}
            </p>
          </Row>
          {dirty ? <p className={styles.muted}>Save your changes before sending.</p> : null}
          {send.error === null ? null : <Alert tone="danger">{send.error}</Alert>}
          <Row spread>
            <span />
            <Button
              disabled={readOnly || dirty}
              onClick={(e) => {
                focus.remember(e.currentTarget);
                setSendOpen(true);
              }}
            >
              Send campaign
            </Button>
          </Row>
        </Stack>
      )}

      {sendOpen && campaign !== undefined ? (
        <ConfirmAction
          title="Send this campaign?"
          confirmLabel="Send campaign"
          onClose={() => {
            setSendOpen(false);
            focus.restore();
          }}
          run={() => send.submit({ id: campaign.id })}
        >
          <p>
            {campaign.name}, subject “{campaign.subject}”.
          </p>
          <p aria-live="polite">
            {audience.isPending || audience.isFetching
              ? "Counting customers."
              : audience.isError
                ? "Could not count customers. Try again."
                : audienceText(audience.data)}
          </p>
          <p>{AUDIENCE_RULE}</p>
          <p>Sending cannot be undone.</p>
        </ConfirmAction>
      ) : null}
    </Stack>
  );
}

const isBlankEdited = (f: CampaignForm) =>
  (Object.keys(CAMPAIGN_FORM_EMPTY) as (keyof CampaignForm)[]).some(
    (k) => f[k] !== CAMPAIGN_FORM_EMPTY[k],
  );

/** A labelled multi-line field. ui.tsx has no textarea, so this matches its TextField markup and classes. */
function BodyField({
  value,
  error,
  onChange,
}: {
  readonly value: string;
  readonly error: string | undefined;
  readonly onChange: (value: string) => void;
}) {
  const id = useId();
  const help = "Plain text. Line breaks are kept.";
  const describedBy = error !== undefined ? `${id}-error` : `${id}-help`;
  return (
    <div className={styles.field}>
      <label className={styles.label} htmlFor={id}>
        Message (required)
      </label>
      <textarea
        id={id}
        className={cx(styles.input, s.textarea)}
        rows={8}
        maxLength={10000}
        value={value}
        aria-invalid={error !== undefined || undefined}
        aria-describedby={describedBy}
        onChange={(e) => {
          onChange(e.target.value);
        }}
      />
      {error === undefined ? (
        <p id={`${id}-help`} className={styles.help}>
          {help}
        </p>
      ) : null}
      <div aria-live="polite">
        {error === undefined ? null : (
          <p id={`${id}-error`} className={styles.error}>
            <span aria-hidden>!</span>
            {error}
          </p>
        )}
      </div>
    </div>
  );
}
