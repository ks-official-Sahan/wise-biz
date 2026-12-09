import { defineEvent } from "@wise-biz/contracts";
import { z } from "zod";

/**
 * One topic keyed by tenant. Payloads carry ids and field NAMES only, never a PII value: consumers that need the data
 * read it through the API with the tenant's own access. Names have three segments (`module.entity.verb`).
 */
export const CUSTOMERS_TOPIC = "customers";

const purpose = z.enum(["marketing_email", "marketing_sms", "loyalty"]);

export const CustomerCreatedV1 = defineEvent(
  "customers.customer.created",
  1,
  z.object({ customerId: z.string(), fields: z.array(z.string()) }),
);
export const CustomerUpdatedV1 = defineEvent(
  "customers.customer.updated",
  1,
  z.object({ customerId: z.string(), changed: z.array(z.string()) }),
);
export const CustomerErasedV1 = defineEvent(
  "customers.customer.erased",
  1,
  z.object({ customerId: z.string() }),
);
/** `customerId` is the merged-away source; its points and aliases move to `intoId`. */
export const CustomerMergedV1 = defineEvent(
  "customers.customer.merged",
  1,
  z.object({ customerId: z.string(), intoId: z.string(), mergedAt: z.string() }),
);
export const ConsentRecordedV1 = defineEvent(
  "customers.consent.recorded",
  1,
  z.object({ customerId: z.string(), purpose, granted: z.boolean() }),
);
export const GroupUpsertedV1 = defineEvent(
  "customers.group.upserted",
  1,
  z.object({ groupId: z.string(), archived: z.boolean() }),
);
/** Ids and counts only: no address, no name, no body. */
export const CampaignQueuedV1 = defineEvent(
  "customers.campaign.queued",
  1,
  z.object({ campaignId: z.string() }),
);
export const CampaignSentV1 = defineEvent(
  "customers.campaign.sent",
  1,
  z.object({
    campaignId: z.string(),
    sentCount: z.number().int(),
    skippedCount: z.number().int(),
    failedCount: z.number().int(),
  }),
);

export const CUSTOMERS_EVENTS = [
  CustomerCreatedV1,
  CustomerUpdatedV1,
  CustomerErasedV1,
  CustomerMergedV1,
  ConsentRecordedV1,
  GroupUpsertedV1,
  CampaignQueuedV1,
  CampaignSentV1,
] as const;
