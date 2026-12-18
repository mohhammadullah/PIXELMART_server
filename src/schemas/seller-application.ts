import { z } from "zod";

import { commonSchemas } from "../middleware/validate.js";

export const sellerApplicationSchemas = {
  create: z
    .object({
      businessName: z
        .string()
        .min(2, "Business name must be at least 2 characters")
        .max(100, "Business name must be at most 100 characters")
        .trim(),
      businessDescription: z
        .string()
        .min(10, "Business description must be at least 10 characters")
        .max(1000, "Business description must be at most 1000 characters")
        .trim(),
    })
    .strict(),

  update: z
    .object({
      businessName: z
        .string()
        .min(2, "Business name must be at least 2 characters")
        .max(100, "Business name must be at most 100 characters")
        .trim()
        .optional(),
      businessDescription: z
        .string()
        .min(10, "Business description must be at least 10 characters")
        .max(1000, "Business description must be at most 1000 characters")
        .trim()
        .optional(),
    })
    .strict()
    .refine(
      (data) => data.businessName !== undefined || data.businessDescription !== undefined,
      { message: "At least one field must be provided" },
    ),

  list: commonSchemas.pagination.extend({
    status: z.enum(["pending", "approved", "rejected"]).optional(),
  }),

  adminDecision: z
    .object({
      decision: z.enum(["approve", "reject"]),
      reason: z.string().max(500).optional().default(""),
    })
    .strict(),
};

export type SellerApplicationCreate = z.infer<typeof sellerApplicationSchemas.create>;
export type SellerApplicationUpdate = z.infer<typeof sellerApplicationSchemas.update>;
export type SellerApplicationList = z.infer<typeof sellerApplicationSchemas.list>;
export type SellerApplicationDecision = z.infer<typeof sellerApplicationSchemas.adminDecision>;
