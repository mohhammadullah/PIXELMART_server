import { Router } from "express";
import { z } from "zod";

import {
  addToWishlist,
  checkWishlist,
  getWishlist,
  removeFromWishlist,
} from "../controllers/wishlist.controller.js";
import { getDashboardStats } from "../controllers/buyer.controller.js";
import { commonSchemas, validate } from "../middleware/validate.js";
import { verifyBuyer, verifyNotBlocked } from "../middleware/verify-role.js";
import { verifyToken } from "../middleware/verify-token.js";
import { wishlistAddSchema, wishlistListQuerySchema } from "../schemas/wishlist.js";
import { asyncHandler } from "../utils/async-handler.js";

/**
 * Buyer workspace routes.
 * All routes require verifyToken + verifyNotBlocked (mounted below), plus verifyBuyer
 * for role-scoped access.
 */
export const buyerRouter = Router();

buyerRouter.use(verifyToken);
buyerRouter.use(verifyNotBlocked);
buyerRouter.use(verifyBuyer);

buyerRouter.get(
  "/dashboard-stats",
  asyncHandler(getDashboardStats),
);

buyerRouter.get(
  "/wishlist",
  validate(wishlistListQuerySchema, "query"),
  asyncHandler(getWishlist),
);

buyerRouter.post(
  "/wishlist",
  validate(wishlistAddSchema, "body"),
  asyncHandler(addToWishlist),
);

buyerRouter.delete(
  "/wishlist/:productId",
  validate(z.object({ productId: commonSchemas.id }), "params"),
  asyncHandler(removeFromWishlist),
);

buyerRouter.get(
  "/wishlist/check/:productId",
  validate(z.object({ productId: commonSchemas.id }), "params"),
  asyncHandler(checkWishlist),
);