import { Router } from "express";
import { z } from "zod";

import { getPublicProductPreview } from "../controllers/files.controller.js";
import { listPublicReviews } from "../controllers/review.controller.js";
import {
  getCategoryBySlug,
  getPublicProduct,
  listCategories,
  listPublicProducts,
} from "../controllers/products.controller.js";
import { commonSchemas, validate } from "../middleware/validate.js";
import { publicProductListQuerySchema } from "../schemas/product.js";
import { asyncHandler } from "../utils/async-handler.js";

/**
 * Public catalog discovery routes (mounted before protectedRouter).
 * Strictly serves approved products and public categories only.
 */
export const publicCatalogRouter = Router();

publicCatalogRouter.get("/categories", asyncHandler(listCategories));

publicCatalogRouter.get(
  "/categories/:slug",
  validate(z.object({ slug: z.string().regex(/^[a-z0-9-]{1,80}$/) }), "params"),
  validate(
    z.object({
      page: z.coerce.number().int().positive().default(1),
      limit: z.coerce.number().int().positive().max(48).default(12),
    }),
    "query",
  ),
  asyncHandler(getCategoryBySlug),
);

publicCatalogRouter.get(
  "/products",
  validate(publicProductListQuerySchema, "query"),
  asyncHandler(listPublicProducts),
);

publicCatalogRouter.get(
  "/products/:id/preview",
  validate(z.object({ id: commonSchemas.id }), "params"),
  asyncHandler(getPublicProductPreview),
);

publicCatalogRouter.get("/reviews", asyncHandler(listPublicReviews));

publicCatalogRouter.get(
  "/products/:idOrSlug",
  validate(z.object({ idOrSlug: z.string().regex(/^[A-Za-z0-9-]{1,120}$/) }), "params"),
  asyncHandler(getPublicProduct),
);
