import { Router } from "express";
import { z } from "zod";

import { createReview, listProductReviews, getProductRating } from "../controllers/review.controller.js";
import { verifyToken } from "../middleware/verify-token.js";
import { verifyNotBlocked } from "../middleware/verify-role.js";
import { verifyBuyerOnly } from "../middleware/verify-role.js";
import { asyncHandler } from "../utils/async-handler.js";

export const reviewRouter = Router();

/**
 * Reviews & ratings workspace routes.
 * All routes require an authenticated, non-blocked buyer user.
 * Sellers and admins are rejected from buyer-only review routes.
 */

/** POST /api/buyer/products/:productId/reviews — create a review */
reviewRouter.post(
  "/products/:productId/reviews",
  verifyToken,
  verifyNotBlocked,
  verifyBuyerOnly,
  asyncHandler(createReview),
);

/** GET /api/buyer/products/:productId/reviews — list product reviews (paginated) */
reviewRouter.get(
  "/products/:productId/reviews",
  verifyToken,
  verifyNotBlocked,
  asyncHandler(listProductReviews),
);

/** GET /api/buyer/products/:productId/rating — get rating summary and distribution */
reviewRouter.get(
  "/products/:productId/rating",
  verifyToken,
  verifyNotBlocked,
  asyncHandler(getProductRating),
);