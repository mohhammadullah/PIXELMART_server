import { Router } from "express";
import { z } from "zod";

import { listAdminProducts, moderateProduct } from "../controllers/products.controller.js";
import { commonSchemas, validate } from "../middleware/validate.js";
import { verifyAdmin, verifyNotBlocked } from "../middleware/verify-role.js";
import { verifyToken } from "../middleware/verify-token.js";
import { adminProductListQuerySchema, productModerationSchema } from "../schemas/product.js";
import { asyncHandler } from "../utils/async-handler.js";

/** Mounted under /api/admin. Self-protected (defense in depth). */
export const adminProductsRouter = Router();

adminProductsRouter.use(verifyToken);
adminProductsRouter.use(verifyNotBlocked);
adminProductsRouter.use(verifyAdmin);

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
