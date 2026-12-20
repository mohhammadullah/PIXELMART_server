import { Router } from "express";

import {
  getCategoryRecommendations,
  getForYouRecommendations,
  getSimilarRecommendations,
  getTrendingRecommendations,
} from "../controllers/recommendation.controller.js";
import { recommendationRateLimit } from "../middleware/recommendation-rate-limit.js";
import { validate } from "../middleware/validate.js";
import { verifyNotBlocked, verifyBuyerOnly } from "../middleware/verify-role.js";
import { verifyToken } from "../middleware/verify-token.js";
import {
  categoryRecommendationQuerySchema,
  forYouRecommendationQuerySchema,
  recommendationCategoryParamsSchema,
  recommendationProductParamsSchema,
  similarRecommendationQuerySchema,
  trendingRecommendationQuerySchema,
} from "../schemas/recommendation.js";
import { asyncHandler } from "../utils/async-handler.js";

/**
 * Phase 10 recommendation routes (mounted at /api/recommendations).
 * Personalized route requires an authenticated, non-blocked buyer; the other
 * routes are public and strictly non-personalized.
 */
export const recommendationRouter = Router();

recommendationRouter.get(
  "/for-you",
  verifyToken,
  verifyNotBlocked,
  verifyBuyerOnly,
  recommendationRateLimit,
  validate(forYouRecommendationQuerySchema, "query"),
  asyncHandler(getForYouRecommendations),
);

recommendationRouter.get(
  "/trending",
  recommendationRateLimit,
  validate(trendingRecommendationQuerySchema, "query"),
  asyncHandler(getTrendingRecommendations),
);

recommendationRouter.get(
  "/products/:productId/similar",
  recommendationRateLimit,
  validate(recommendationProductParamsSchema, "params"),
  validate(similarRecommendationQuerySchema, "query"),
  asyncHandler(getSimilarRecommendations),
);

recommendationRouter.get(
  "/categories/:slug",
  recommendationRateLimit,
  validate(recommendationCategoryParamsSchema, "params"),
  validate(categoryRecommendationQuerySchema, "query"),
  asyncHandler(getCategoryRecommendations),
);
