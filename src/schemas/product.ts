import { z } from "zod";

import { commonSchemas } from "../middleware/validate.js";

const productFields = {
  title: z.string().trim().min(3, "Title must be at least 3 characters").max(120),
  summary: z.string().trim().min(10, "Summary must be at least 10 characters").max(240),
  description: z.string().trim().min(20, "Description must be at least 20 characters").max(5000),
  whatsIncluded: z
    .array(z.string().trim().min(2).max(140))
    .min(1, "List at least one included item")
    .max(12),
  categoryId: commonSchemas.id,
  tags: z
    .array(
      z
        .string()
        .trim()
        .min(2)
        .max(32)
        .transform((tag) => tag.toLowerCase()),
    )
    .max(8)
    .default([]),
  priceCents: z
    .number()
    .int("Price must be an integer number of cents")
    .min(0, "Price cannot be negative")
    .max(10_000_000),
  fileId: commonSchemas.id,
  previewFileId: commonSchemas.id.nullable().optional(),
  submitForReview: z.boolean().optional(),
};

export const productCreateSchema = z
  .object({
    ...productFields,
    submitForReview: productFields.submitForReview.default(false),
  })
  .strict();

export const productUpdateSchema = z
  .object({
    title: productFields.title.optional(),
    summary: productFields.summary.optional(),
    description: productFields.description.optional(),
    whatsIncluded: productFields.whatsIncluded.optional(),
    categoryId: productFields.categoryId.optional(),
    tags: productFields.tags.optional(),
    priceCents: productFields.priceCents.optional(),
    fileId: productFields.fileId.optional(),
    previewFileId: productFields.previewFileId,
    submitForReview: productFields.submitForReview,
  })
  .strict()
  .refine((data) => Object.values(data).some((value) => value !== undefined), {
    message: "At least one field is required",
  });

export const productModerationSchema = z
  .object({
    decision: z.enum(["approve", "reject"]),
    reason: z.string().trim().max(500).optional().default(""),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.decision === "reject" && data.reason.trim().length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["reason"],
        message: "A reason is required when rejecting a product",
      });
    }
  });

export const publicProductListQuerySchema = z.object({
  category: z.string().trim().min(1).max(80).optional(),
  search: z.string().trim().min(1).max(100).optional(),
  minPrice: z.coerce.number().int().nonnegative().optional(),
  maxPrice: z.coerce.number().int().nonnegative().optional(),
  minRating: z.coerce.number().min(0).max(5).optional(),
  fileType: z.string().trim().min(1).max(60).optional(),
  sort: z.enum(["newest", "price-asc", "price-desc", "best-selling"]).default("newest"),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(48).default(12),
});

export const sellerProductListQuerySchema = z.object({
  status: z.enum(["draft", "pending", "approved", "rejected"]).optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(50).default(20),
});

export const adminProductListQuerySchema = z.object({
  status: z.enum(["draft", "pending", "approved", "rejected"]).optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(50).default(20),
});

export type ProductCreateInput = z.infer<typeof productCreateSchema>;
export type ProductUpdateInput = z.infer<typeof productUpdateSchema>;
export type ProductModerationInput = z.infer<typeof productModerationSchema>;
