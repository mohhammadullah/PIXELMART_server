import express, { Router } from "express";
import { z } from "zod";

import { getSellerFilePreview, uploadSellerFile } from "../controllers/files.controller.js";
import {
  createSellerProduct,
  deleteSellerProduct,
  getSellerProduct,
  listSellerProducts,
  updateSellerProduct,
} from "../controllers/products.controller.js";
import { commonSchemas, validate } from "../middleware/validate.js";
import { verifySeller } from "../middleware/verify-role.js";
import {
  productCreateSchema,
  productUpdateSchema,
  sellerProductListQuerySchema,
} from "../schemas/product.js";
import { asyncHandler } from "../utils/async-handler.js";

/**
 * Mounted under /api/seller (after protectedRouter's verifyToken + verifyNotBlocked).
 * Every route requires seller (or admin) role, and every mutation enforces product/file ownership.
 */
export const sellerProductsRouter = Router();

sellerProductsRouter.use(verifySeller);

sellerProductsRouter.post(
  "/files",
  express.raw({ type: "multipart/form-data", limit: "26mb" }),
  asyncHandler(uploadSellerFile),
);

sellerProductsRouter.get(
  "/files/:id/preview",
  validate(z.object({ id: commonSchemas.id }), "params"),
  asyncHandler(getSellerFilePreview),
);

sellerProductsRouter.get(
  "/products",
  validate(sellerProductListQuerySchema, "query"),
  asyncHandler(listSellerProducts),
);

sellerProductsRouter.post(
  "/products",
  validate(productCreateSchema, "body"),
  asyncHandler(createSellerProduct),
);

sellerProductsRouter.get(
  "/products/:id",
  validate(z.object({ id: commonSchemas.id }), "params"),
  asyncHandler(getSellerProduct),
);

sellerProductsRouter.patch(
  "/products/:id",
  validate(z.object({ id: commonSchemas.id }), "params"),
  validate(productUpdateSchema, "body"),
  asyncHandler(updateSellerProduct),
);

sellerProductsRouter.delete(
  "/products/:id",
  validate(z.object({ id: commonSchemas.id }), "params"),
  asyncHandler(deleteSellerProduct),
);
