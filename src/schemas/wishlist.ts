import { z } from "zod";

import { commonSchemas } from "../middleware/validate.js";

export const wishlistAddSchema = z
  .object({
    productId: commonSchemas.id,
  })
  .strict();

export const wishlistListQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(50).default(20),
});

export type WishlistAddInput = z.infer<typeof wishlistAddSchema>;