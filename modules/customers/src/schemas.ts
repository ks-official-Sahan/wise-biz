import { z } from "zod";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Postgres text cannot hold NUL (22021): reject it here as a 422 instead of failing in the database.
const str = () => z.string().refine((s) => !s.includes("\u0000"), "must not contain NUL");
const uuid = z.string().regex(UUID_RE, "UUID");
const uuidv7 = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, "UUIDv7");
const name = str().trim().min(1).max(200);
const phone = str().trim().min(1).max(40);
const email = str().trim().min(1).max(254);
const note = str().max(2000);
const hlc = str().max(100);
const purpose = z.enum(["marketing_email", "marketing_sms", "loyalty"]);

export const IdParam = z.object({ id: uuid });
export const AddressParam = z.object({ id: uuid, addressId: uuid });
export const Empty = z.object({}).meta({ id: "CustomersEmpty" });

export const CreateCustomerSchema = z
  .object({
    id: uuidv7.optional(),
    displayName: name,
    groupId: uuid.optional(),
    phone: phone.optional(),
    email: email.optional(),
    note: note.optional(),
    hlc: hlc.optional(),
  })
  .meta({ id: "CustomersCreateCustomer" });

/** `null` clears a field. */
export const PatchCustomerSchema = z
  .object({
    displayName: name.optional(),
    groupId: uuid.nullable().optional(),
    phone: phone.nullable().optional(),
    email: email.nullable().optional(),
    note: note.nullable().optional(),
    hlc: hlc.optional(),
  })
  .meta({ id: "CustomersPatchCustomer" });

// Unnamed form for readers that need an inline JSON Schema (a named root renders as a bare $ref).
export const LookupInput = z
  .object({ phone: phone.optional(), email: email.optional() })
  .refine(
    (v) => (v.phone === undefined) !== (v.email === undefined),
    "exactly one of phone or email",
  );
export const LookupSchema = LookupInput.meta({ id: "CustomersLookup" });

/** What the API's internal Store MCP lookup answers; both ends parse it. Already masked when `masked`. */
export const ContactLookupResult = z.object({
  customer: z
    .object({
      id: z.string(),
      displayName: z.string(),
      phone: z.string().nullable(),
      email: z.string().nullable(),
      masked: z.boolean(),
    })
    .nullable(),
});

export const CustomerListQuery = z.object({
  q: str().trim().max(100).optional(),
  groupId: uuid.optional(),
  duplicates: z.enum(["true", "false"]).optional(),
  after: str().max(400).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const MergeSchema = z.object({ intoId: uuid }).meta({ id: "CustomersMerge" });

export const ConsentSchema = z
  .object({
    purpose,
    granted: z.boolean(),
    source: z.enum(["pos", "console", "storefront", "import"]).default("console"),
  })
  .meta({ id: "CustomersRecordConsent" });

export const AddressSchema = z
  .object({
    label: str().trim().max(40).default(""),
    line1: str().trim().min(1).max(200),
    line2: str().trim().max(200).optional(),
    city: str().trim().min(1).max(100),
    region: str().trim().max(100).optional(),
    postalCode: str().trim().max(20).optional(),
    country: str().trim().min(2).max(2).toUpperCase(),
  })
  .meta({ id: "CustomersAddAddress" });

export const CreateGroupSchema = z
  .object({ name: str().trim().min(1).max(100) })
  .meta({ id: "CustomersCreateGroup" });

export const PatchGroupSchema = z
  .object({ name: str().trim().min(1).max(100).optional(), archived: z.boolean().optional() })
  .refine((v) => v.name !== undefined || v.archived !== undefined, "name or archived")
  .meta({ id: "CustomersPatchGroup" });

const subject = str()
  .trim()
  .min(1)
  .max(150)
  .refine((s) => !/[\r\n]/.test(s), "must be one line");
const segment = z.object({
  recencyDays: z.number().int().min(1).max(3650).nullable(),
  minFrequency: z.number().int().min(1).nullable(),
  minMonetaryMinor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
  groupId: uuid.nullable(),
});
export type CampaignSegment = z.infer<typeof segment>;

export const CreateCampaignSchema = z
  .object({
    name: str().trim().min(1).max(100),
    subject,
    body: str().min(1).max(10000),
    segment,
  })
  .meta({ id: "CustomersCreateCampaign" });

export const PatchCampaignSchema = z
  .object({
    name: str().trim().min(1).max(100).optional(),
    subject: subject.optional(),
    body: str().min(1).max(10000).optional(),
    segment: segment.partial().optional(),
  })
  .meta({ id: "CustomersPatchCampaign" });

// Responses are loose objects: the use cases build them, tests assert them.
export const AnyResponse = z.unknown();
