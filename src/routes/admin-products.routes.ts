import { Router } from "express";
import { z } from "zod";

import { listAdminProducts, moderateProduct } from "../controllers/products.controller.js";
import { commonSchemas, validate } from "../middleware/validate.js";
import { adminProductListQuerySchema, productModerationSchema } from "../schemas/product.js";
import { asyncHandler } from "../utils/async-handler.js";

/** Mounted under /api/admin (after adminRouter's verifyToken + verifyNotBlocked + verifyAdmin). */
export const adminProductsRouter = Router();

adminProductsRouter.get(
  "/products",
  validate(adminProductListQuerySchema, "query"),
  asyncHandler(listAdminProducts),
);

adminProductsRouter.patch(
  "/products/:id/moderation",
  validate(z.object({ id: commonSchemas.id }), "params"),
  validate(productModerationSchema, "body"),
  asyncHandler(moderateProduct),
);
