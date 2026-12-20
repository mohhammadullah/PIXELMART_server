import type { Request, Response } from "express";

import { AppError } from "../errors/app-error.js";
import {
  buildCategoryRecommendations,
  buildForYouRecommendations,
  buildSimilarRecommendations,
  buildTrendingRecommendations,
} from "../services/recommendation.service.js";

function noStore(res: Response): void {
  res.setHeader("Cache-Control", "no-store");
}

/**
 * GET /api/recommendations/for-you
 * Authenticated, non-blocked buyers only. Personalized when the buyer has
 * genuine purchase/wishlist signals; otherwise returns truthful popular picks.
 */
export async function getForYouRecommendations(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }
  const { limit } = req.validatedQuery as { limit: number };
  const result = await buildForYouRecommendations(req.user.id, limit);
  noStore(res);
  res.status(200).json(result);
}

/**
 * GET /api/recommendations/products/:productId/similar
 * Public, non-personalized similar products plus same-category related items.
 */
export async function getSimilarRecommendations(req: Request, res: Response): Promise<void> {
  const { productId } = req.validatedParams as { productId: string };
  const { limit, relatedLimit } = req.validatedQuery as { limit: number; relatedLimit: number };
  const result = await buildSimilarRecommendations(productId, limit, relatedLimit);
  noStore(res);
  res.status(200).json(result);
}

/**
 * GET /api/recommendations/trending
 * Public, deterministic genuine-popularity ranking; never calls AI.
 */
export async function getTrendingRecommendations(req: Request, res: Response): Promise<void> {
  const { limit } = req.validatedQuery as { limit: number };
  const result = await buildTrendingRecommendations(limit);
  noStore(res);
  res.status(200).json(result);
}

/**
 * GET /api/recommendations/categories/:slug
 * Public, non-personalized category recommendations.
 */
export async function getCategoryRecommendations(req: Request, res: Response): Promise<void> {
  const { slug } = req.validatedParams as { slug: string };
  const { limit } = req.validatedQuery as { limit: number };
  const result = await buildCategoryRecommendations(slug, limit);
  noStore(res);
  res.status(200).json(result);
}
