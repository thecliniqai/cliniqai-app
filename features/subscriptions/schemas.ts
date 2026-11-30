import { z } from "zod";
import { gstinValid, gstStateCodeValid } from "@/lib/billing/gstin";
import { PROVIDER_ID_PATTERN } from "@/lib/billing/provider";

/** V2-13b 13B-02: the billing profile form (SUB §5.1 step 3) and the checkout handler result. The SQL command re-checks all of it. */

const blankToNull = (v: string | null | undefined) => (v ? v : null);

export const billingProfileSchema = z
  .object({
    legalName: z.string().trim().min(2, "Enter the legal name (at least 2 characters)").max(200, "Use at most 200 characters"),
    stateCode: z.string().refine(gstStateCodeValid, "Choose the clinic's state"),
    gstin: z
      .string()
      .trim()
      .toUpperCase()
      .optional()
      .nullable()
      .transform(blankToNull)
      .refine((v) => v === null || gstinValid(v), "Enter a valid GSTIN (15 characters) or leave it empty"),
    address: z.string().trim().max(500, "Use at most 500 characters").optional().nullable().transform(blankToNull),
    billingEmail: z
      .string()
      .trim()
      .toLowerCase()
      .optional()
      .nullable()
      .transform(blankToNull)
      .refine((v) => v === null || z.string().email().max(254).safeParse(v).success, "Enter a valid billing email or leave it empty"),
    whatsappBillingOptIn: z.boolean().default(false),
    plansBranches: z.boolean().default(false),
    expectedVersion: z.number().int().positive().optional().nullable(),
  })
  .refine((v) => v.gstin === null || v.gstin.slice(0, 2) === v.stateCode, {
    message: "The GSTIN's first two digits must match the state",
    path: ["gstin"],
  });

export type BillingProfileInput = z.input<typeof billingProfileSchema>;

export const verifyCheckoutSchema = z
  .object({
    paymentId: z.string().regex(PROVIDER_ID_PATTERN),
    subscriptionId: z.string().regex(PROVIDER_ID_PATTERN),
    signature: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
