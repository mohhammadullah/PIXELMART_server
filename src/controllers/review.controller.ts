import { randomBytes } from "node:crypto";
import type { Request, Response } from "express";
import { ObjectId } from "mongodb";

import { type UserDoc, getDb, idString, idFilter } from "../config/db.js";
import { AppError } from "../errors/app-error.js";
import { type ReviewDoc, ReviewStatus } from "../schemas/review.js";

// Type assertion for Express params
type ProductParams = { productId: string };

/** Get orders collection directly via getDb */
function getOrdersCollection() {
  return getDb().collection("orders");
}

/** Get reviews collection */
function getReviewsCollection() {
  const col = getDb().collection("reviews");
  return col;
}

async function ensureReviewIndexes(): Promise<void> {
  const col = getReviewsCollection();
  await col.createIndex({ buyerId: 1, productId: 1 }, { unique: true, sparse: true });
  await col.createIndex({ productId: 1, createdAt: -1 });
  await col.createIndex({ sellerId: 1 });
  await col.createIndex({ status: 1 });
}

function calculateAverageRating(ratings: number[]): number {
  if (ratings.length === 0) return 0;
  const sum = ratings.reduce((acc, val) => acc + val, 0);
  return Math.round((sum / ratings.length) * 10) / 10; // round to 1 decimal
}

/** POST /api/buyer/products/:productId/reviews — create a review */
export async function createReview(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }

  const buyerId = idString(req.user.id);
  const { productId } = req.params as { productId: string };
  const { rating, title, content } = req.body as {
    rating: number;
    title: string;
    content: string;
  };
  const sellerId = idString(req.body.sellerId);

  // Validate product exists and is approved
  const db = getDb();
  const productObjId = ObjectId.isValid(idFilter(productId))
    ? new ObjectId(idFilter(productId))
    : idFilter(productId) as unknown as ObjectId;
  const product = await db.collection("products").findOne({
    _id: productObjId,
    status: "approved" as const,
  });
  if (!product) {
    throw new AppError(404, "PRODUCT_NOT_FOUND", "Product not found or not approved");
  }

  // Seller cannot review their own product
  if (sellerId === req.user.id) {
    throw new AppError(403, "SELF_REVIEW", "Sellers cannot review their own product");
  }

  // Validate buyer has a successfully paid order for this product
  const ordersCol = getOrdersCollection();
  const hasPaidOrder = await ordersCol.findOne({
    buyerId,
    productId: productObjId,
    sellerId: new ObjectId(idFilter(sellerId)),
    status: "paid" as const,
  });

  if (!hasPaidOrder) {
    throw new AppError(
      403,
      "UNAUTHORIZED_REVIEW",
      "Only buyers with a successfully paid order can review this product",
    );
  }

  // Check for existing review (one review per buyer per product)
  const reviewsCol = getReviewsCollection();
  const existingReview = await reviewsCol.findOne({ buyerId, productId: productObjId });
  if (existingReview) {
    throw new AppError(409, "DUPLICATE_REVIEW", "You have already reviewed this product");
  }

  // Persist review
  await ensureReviewIndexes();
  const now = new Date();
  const result = await reviewsCol.insertOne({
    buyerId,
    sellerId,
    productId: productObjId,
    rating,
    title,
    content,
    status: "approved" as ReviewStatus,
    createdAt: now,
    updatedAt: now,
  });

  const review: ReviewDoc = {
    _id: result.insertedId.toString(),
    buyerId,
    sellerId,
    productId: idString(product._id),
    rating,
    title,
    content,
    status: "approved" as ReviewStatus,
    createdAt: now,
    updatedAt: now,
  };

  res.status(201).json({ review });
}

/** GET /api/buyer/products/:productId/reviews — list product reviews (paginated) */
export async function listProductReviews(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }

  const productId = (req.params as ProductParams).productId;
  const page = Number(req.query.page) || 1;
  const limit = Number(req.query.limit) || 10;
  const skip = (page - 1) * limit;

  const db = getDb();
  const productObjId = ObjectId.isValid(idFilter(productId))
    ? new ObjectId(idFilter(productId))
    : idFilter(productId) as unknown as ObjectId;

  const reviewsCol = getReviewsCollection();
  const total = await reviewsCol.countDocuments({ productId: productObjId, status: "approved" });
  const reviews = await reviewsCol
    .find({ productId: productObjId, status: "approved" })
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limit)
    .toArray();

  const ratings = reviews.map((r: any) => r.rating);
  const averageRating = calculateAverageRating(ratings);

  res.status(200).json({
    reviews,
    averageRating,
    total,
    page,
    lastPage: Math.ceil(total / limit),
  });
}

/** GET /api/buyer/products/:productId/rating — get rating summary */
export async function getProductRating(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }

  const productId = (req.params as ProductParams).productId;
  const db = getDb();
  const productObjId = ObjectId.isValid(idFilter(productId))
    ? new ObjectId(idFilter(productId))
    : idFilter(productId) as unknown as ObjectId;

  const reviewsCol = getReviewsCollection();
  const reviews = await reviewsCol.find({ productId: productObjId, status: "approved" }).toArray();

  const ratings = reviews.map((r: any) => r.rating);
  const averageRating = calculateAverageRating(ratings);
  const ratingDistribution: Record<string, number> = {};
  ratings.forEach((rating: number) => {
    const key = rating.toString();
    ratingDistribution[key] = (ratingDistribution[key] || 0) + 1;
  });

  res.status(200).json({
    averageRating,
    totalReviews: ratings.length,
    ratingDistribution,
  });
}