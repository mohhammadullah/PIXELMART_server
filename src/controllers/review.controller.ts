import type { Request, Response } from "express";
import { ObjectId, type Collection } from "mongodb";

import { type UserDoc, getDb, idFilter, idString } from "../config/db.js";
import { AppError } from "../errors/app-error.js";
import { type ReviewDoc, ReviewStatus } from "../schemas/review.js";
import type { ProductDoc } from "../types/product.js";

// Type assertion for Express params
type ProductParams = { productId: string };

/** Minimal order shape needed to authorize a review. */
interface ReviewOrderRecord {
  buyerId: string;
  sellerId: string;
  productId: ObjectId | string;
  status: string;
}

/** Review document as persisted in MongoDB. */
interface StoredReviewDoc {
  _id?: ObjectId;
  buyerId: string;
  sellerId: string;
  productId: ObjectId | string;
  rating: number;
  title: string;
  content: string;
  status: ReviewStatus;
  createdAt: Date;
  updatedAt: Date;
}

/** Get orders collection directly via getDb */
function getOrdersCollection(): Collection<ReviewOrderRecord> {
  return getDb().collection<ReviewOrderRecord>("orders");
}

/** Get reviews collection */
function getReviewsCollection(): Collection<StoredReviewDoc> {
  return getDb().collection<StoredReviewDoc>("reviews");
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

function isDuplicateKeyError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { code?: unknown; codeName?: unknown };
  return candidate.code === 11000 || candidate.codeName === "DuplicateKey";
}

/** Resolve an ObjectId or a public product slug to the stored product ObjectId. */
async function resolveProductObjId(productIdOrSlug: string): Promise<ObjectId | null> {
  const lookup = ObjectId.isValid(productIdOrSlug)
    ? { _id: new ObjectId(productIdOrSlug) }
    : { slug: productIdOrSlug };
  const doc = await getDb()
    .collection<ProductDoc>("products")
    .findOne(lookup, { projection: { _id: 1 } });
  return doc?._id ? new ObjectId(idString(doc._id)) : null;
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
  const body = req.body as Record<string, unknown>;

  if (typeof rating !== "number" || !Number.isInteger(rating) || rating < 1 || rating > 5) {
    throw new AppError(400, "INVALID_RATING", "Rating must be an integer between 1 and 5");
  }
  if (typeof title !== "string" || title.trim().length === 0) {
    throw new AppError(400, "INVALID_REVIEW", "Title is required");
  }
  if (typeof content !== "string" || content.trim().length === 0) {
    throw new AppError(400, "INVALID_REVIEW", "Content is required");
  }

  // Validate product exists and is approved (accept ObjectId or public slug).
  const db = getDb();
  const productObjId = await resolveProductObjId(productId);
  if (!productObjId) {
    throw new AppError(404, "PRODUCT_NOT_FOUND", "Product not found or not approved");
  }
  const product = await db
    .collection<ProductDoc>("products")
    .findOne({ _id: productObjId, status: "approved" });
  if (!product) {
    throw new AppError(404, "PRODUCT_NOT_FOUND", "Product not found or not approved");
  }

  // Derive the seller from the product; any client-supplied identity
  // fields are validated against the server-derived values.
  const sellerId = idString(product.sellerId);
  if (body.buyerId !== undefined && body.buyerId !== buyerId) {
    throw new AppError(400, "INVALID_REVIEW", "buyerId does not match the authenticated user");
  }
  if (body.productId !== undefined && body.productId !== productId) {
    throw new AppError(400, "INVALID_REVIEW", "productId does not match the route parameter");
  }
  if (body.sellerId !== undefined && body.sellerId !== sellerId) {
    throw new AppError(400, "INVALID_REVIEW", "sellerId does not match the product seller");
  }

  // Seller cannot review their own product.
  if (sellerId === idString(req.user.id)) {
    throw new AppError(403, "SELF_REVIEW", "Sellers cannot review their own product");
  }

  // Validate buyer has a successfully paid order for this product.
  const ordersCol = getOrdersCollection();
  const paidOrder = await ordersCol.findOne({
    buyerId,
    productId: productObjId,
    status: "paid",
  });

  if (!paidOrder || idString(paidOrder.sellerId) !== sellerId) {
    throw new AppError(
      403,
      "UNAUTHORIZED_REVIEW",
      "Only buyers with a successfully paid order can review this product",
    );
  }

  // Check for existing review (one review per buyer per product).
  const reviewsCol = getReviewsCollection();
  const existingReview = await reviewsCol.findOne({ buyerId, productId: productObjId });
  if (existingReview) {
    throw new AppError(409, "DUPLICATE_REVIEW", "You have already reviewed this product");
  }

  // Persist review.
  await ensureReviewIndexes();
  const now = new Date();
  try {
    const result = await reviewsCol.insertOne({
      buyerId,
      sellerId,
      productId: productObjId,
      rating,
      title,
      content,
      status: "approved",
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
      status: "approved",
      createdAt: now,
      updatedAt: now,
    };

    res.status(201).json({ review });
  } catch (error) {
    // Concurrent duplicate submissions can race past the check above;
    // the unique index {buyerId:1, productId:1} turns this into a 409.
    if (isDuplicateKeyError(error)) {
      throw new AppError(409, "DUPLICATE_REVIEW", "You have already reviewed this product");
    }
    throw error;
  }
}

/** GET /api/buyer/products/:productId/reviews — list product reviews (paginated) */
export async function listProductReviews(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }

  const productId = (req.params as ProductParams).productId;
  const rawPage = Number(req.query.page);
  const rawLimit = Number(req.query.limit);
  const page = Number.isInteger(rawPage) && rawPage > 0 ? rawPage : 1;
  const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 100) : 10;
  const skip = (page - 1) * limit;

  const productObjId = await resolveProductObjId(productId);
  if (!productObjId) {
    res.status(200).json({ reviews: [], averageRating: 0, total: 0, page, lastPage: 0 });
    return;
  }

  const reviewsCol = getReviewsCollection();
  const total = await reviewsCol.countDocuments({ productId: productObjId, status: "approved" });
  const reviews = await reviewsCol
    .find({ productId: productObjId, status: "approved" })
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limit)
    .toArray();

  const ratings = reviews.map((r) => r.rating);
  const averageRating = calculateAverageRating(ratings);

  res.status(200).json({
    reviews,
    averageRating,
    total,
    page,
    lastPage: Math.ceil(total / limit),
  });
}

/** GET /api/reviews — latest approved customer reviews for the public homepage. */
export async function listPublicReviews(_req: Request, res: Response): Promise<void> {
  const db = getDb();
  const reviews = await getReviewsCollection()
    .find({ status: "approved" })
    .sort({ createdAt: -1 })
    .limit(4)
    .toArray();

  const buyerIds = [...new Set(reviews.map((r) => r.buyerId))];
  const productIds = [
    ...new Set(reviews.map((r) => idString(r.productId)).filter((id) => ObjectId.isValid(id))),
  ].map((id) => new ObjectId(id));

  const [users, products] = await Promise.all([
    db
      .collection<UserDoc>("user")
      .find({ _id: { $in: buyerIds.map((id) => idFilter(id)) } }, { projection: { name: 1 } })
      .toArray(),
    db
      .collection<ProductDoc>("products")
      .find({ _id: { $in: productIds } }, { projection: { title: 1, slug: 1, status: 1 } })
      .toArray(),
  ]);

  const nameById = new Map(users.map((u) => [idString(u._id), u.name]));
  const productById = new Map(products.map((p) => [idString(p._id), p]));

  res.status(200).json({
    reviews: reviews
      .filter((r) => productById.get(idString(r.productId))?.status === "approved")
      .map((r) => {
        const product = productById.get(idString(r.productId));
        return {
          id: idString(r._id),
          rating: r.rating,
          title: r.title,
          content: r.content,
          createdAt: r.createdAt,
          reviewerName: nameById.get(r.buyerId) ?? "PixelMart buyer",
          productTitle: product?.title ?? "Digital product",
          productSlug: product?.slug ?? null,
        };
      }),
  });
}

/** GET /api/buyer/products/:productId/rating — get rating summary */
export async function getProductRating(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }

  const productId = (req.params as ProductParams).productId;
  const productObjId = await resolveProductObjId(productId);
  if (!productObjId) {
    res.status(200).json({ averageRating: 0, totalReviews: 0, ratingDistribution: {} });
    return;
  }

  const reviewsCol = getReviewsCollection();
  const reviews = await reviewsCol.find({ productId: productObjId, status: "approved" }).toArray();

  const ratings = reviews.map((r) => r.rating);
  const averageRating = calculateAverageRating(ratings);
  const ratingDistribution: Record<string, number> = {};
  ratings.forEach((rating) => {
    const key = rating.toString();
    ratingDistribution[key] = (ratingDistribution[key] || 0) + 1;
  });

  res.status(200).json({
    averageRating,
    totalReviews: ratings.length,
    ratingDistribution,
  });
}
