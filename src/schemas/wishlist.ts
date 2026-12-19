import { z } from "zod";

const productIdSchema = z.string().regex(/^[0-9a-fA-F]{24}$/, "Invalid product id");

export const wishlistAddSchema = z
  .object({
    productId: productIdSchema,
  })
  .strict();

export const wishlistListQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(50).default(20),
});

export type WishlistAddInput = z.infer<typeof wishlistAddSchema>;