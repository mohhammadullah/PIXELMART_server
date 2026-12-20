import { z } from "zod";

/**
 * Phase 10 recommendation request validation.
 * All list endpoints are bounded (max 12 items per section) so responses and
 * database work stay small and no endpoint can request the whole catalog.
 */

const limitSchema = z.coerce.number().int().min(1).max(12);

export const forYouRecommendationQuerySchema = z.object({
  limit: limitSchema.default(8),
});

export const similarRecommendationQuerySchema = z.object({
  limit: limitSchema.default(6),
  relatedLimit: limitSchema.default(6),
});

export const trendingRecommendationQuerySchema = z.object({
  limit: limitSchema.default(8),
});

export const categoryRecommendationQuerySchema = z.object({
  limit: limitSchema.default(8),
});

export const recommendationProductParamsSchema = z.object({
  productId: z.string().regex(/^[0-9a-fA-F]{24}$/, "Invalid product id"),
});

export const recommendationCategoryParamsSchema = z.object({
  slug: z.string().regex(/^[a-z0-9-]{1,80}$/, "Invalid category slug"),
});
