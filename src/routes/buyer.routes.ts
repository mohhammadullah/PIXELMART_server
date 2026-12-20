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
import { verifyBuyerOnly, verifyNotBlocked } from "../middleware/verify-role.js";
import { verifyToken } from "../middleware/verify-token.js";
import { wishlistAddSchema, wishlistListQuerySchema } from "../schemas/wishlist.js";
import { asyncHandler } from "../utils/async-handler.js";

/**
 * Buyer workspace routes.
 *
 * All routes require an authenticated, non-blocked user. The wishlist is
 * buyer-private: only the `buyer` role may access it. Sellers and admins are
 * rejected with 403 so that wishlist data never leaks to other roles.
 */
export const buyerRouter = Router();

buyerRouter.use(verifyToken);
buyerRouter.use(verifyNotBlocked);

buyerRouter.get(
  "/dashboard-stats",
  verifyBuyerOnly,
  asyncHandler(getDashboardStats),
);

buyerRouter.get(
  "/wishlist",
  verifyBuyerOnly,
  validate(wishlistListQuerySchema, "query"),
  asyncHandler(getWishlist),
);

buyerRouter.post(
  "/wishlist",
  verifyBuyerOnly,
  validate(wishlistAddSchema, "body"),
  asyncHandler(addToWishlist),
);

buyerRouter.delete(
  "/wishlist/:productId",
  verifyBuyerOnly,
  validate(z.object({ productId: commonSchemas.id }), "params"),
  asyncHandler(removeFromWishlist),
);

buyerRouter.get(
  "/wishlist/check/:productId",
  verifyBuyerOnly,
  validate(z.object({ productId: commonSchemas.id }), "params"),
  asyncHandler(checkWishlist),
);