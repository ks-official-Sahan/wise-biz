/** Event contracts live in `@wise-biz/contracts` (consumers such as POS sync import them without this module). */
export { LOYALTY_EVENTS, LOYALTY_TOPIC } from "@wise-biz/contracts";

import { defineEvent } from "@wise-biz/contracts";
import { z } from "zod";

/** An earn rule was created, changed or deactivated. Ids and integers only; read the rule through the API. Subject: the rule id. */
export const EarnRuleChangedV1 = defineEvent(
  "loyalty.earn_rule.changed",
  1,
  z.strictObject({
    ruleId: z.string().min(1).max(64),
    kind: z.enum(["category", "promotion"]),
    targetId: z.string().min(1).max(64),
    active: z.boolean(),
    version: z.number().int().min(1),
  }),
);
