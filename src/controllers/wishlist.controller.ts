import type { Request, Response } from "express";

import { type UserDoc, getDb, idFilter, idString } from "../config/db.js";
import { AppError } from "../errors/app-error.js";
import type { WishlistAddInput } from "../schemas/wishlist.js";
import type { CategoryDoc, FileDoc, ProductDoc } from "../types/product.js";
import type { WishlistItemDoc, WishlistItemWithProduct } from "../types/wishlist.js";

async function loadCategoriesById(ids: string[]): Promise<Map<string, { id: string; name: string; slug: string }>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const docs = await getDb()
    .collection<CategoryDoc>("categories")
    .find({ _id: { $in: unique.map(idFilter) } })
    .toArray();
  return new Map(
    docs.map((doc) => [
      idString(doc._id),
      { id: idString(doc._id), name: doc.name, slug: doc.slug },
    ]),
  );
}

async function loadFilesById(
  ids: string[],
): Promise<Map<string, { id: string; originalName: string; mimeType: string; sizeBytes: number }>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const docs = await getDb()
    .collection<FileDoc>("files")
    .find({ _id: { $in: unique.map(idFilter) } })
    .toArray();
  return new Map(
    docs.map((doc) => [
      idString(doc._id),
      {
        id: idString(doc._id),
        originalName: doc.originalName,
        mimeType: doc.mimeType,
        sizeBytes: doc.sizeBytes,
      },
    ]),
  );
}

async function loadSellersById(
  sellerIds: string[],
): Promise<Map<string, { id: string; name: string; storeName: string }>> {
  const unique = [...new Set(sellerIds)];
  if (unique.length === 0) return new Map();
  const db = getDb();
  const [users] = await Promise.all([
    db
      .collection<UserDoc>("user")
      .find({ _id: { $in: unique.map(idFilter) } })
      .toArray(),
  ]);

  return new Map(
    users.map((user) => {
      const id = idString(user._id);
      return [
        id,
        {
          id,
          name: user.name,
          storeName: user.name,
        },
      ];
    }),
  );
}

function hydrateWishlistItem(
  item: WishlistItemDoc,
  product: ProductDoc,
  category: { id: string; name: string; slug: string } | null,
  file: { id: string; originalName: string; mimeType: string; sizeBytes: number } | null,
  seller: { id: string; name: string; storeName: string } | null,
): WishlistItemWithProduct {
  const hasPreviewImage = Boolean(product.previewFileId);

  return {
    productId: idString(product._id),
    addedAt: item.createdAt instanceof Date ? item.createdAt.toISOString() : String(item.createdAt),
    product: {
      id: idString(product._id),
      title: product.title,
      slug: product.slug,
      summary: product.summary,
      category,
      priceCents: product.priceCents,
      currency: product.currency,
      seller,
      fileInfo: file ? { mimeType: file.mimeType, sizeBytes: file.sizeBytes } : null,
      hasPreviewImage,
      previewUrl: hasPreviewImage && product.status === "approved" ? `/api/products/${idString(product._id)}/preview` : null,
      status: product.status,
      ratingAvg: product.ratingAvg,
      ratingCount: product.ratingCount,
    },
  };
}

/**
 * POST /api/buyer/wishlist
 * Add a product to the authenticated buyer's wishlist.
 * Prevents duplicates via unique index on {userId, productId}.
 * Validates product existence and handles deleted/unavailable products safely.
 */
export async function addToWishlist(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new AppError(401, "UNAUTHORIZED", "Authentication required");

  const body = req.body as WishlistAddInput;
  const db = getDb();

  // Check if product exists (any status - we'll surface the status in the response)
  const product = await db.collection<ProductDoc>("products").findOne({ _id: idFilter(body.productId) });
  if (!product) {
    throw new AppError(404, "PRODUCT_NOT_FOUND", "Product not found");
  }

  const now = new Date();
  const wishlistItem: Omit<WishlistItemDoc, "_id"> = {
    userId: idFilter(req.user.id),
    productId: idFilter(body.productId),
    createdAt: now,
  };

  try {
    await db.collection<WishlistItemDoc>("wishlist").insertOne(wishlistItem);
  } catch (error: unknown) {
    // Check for duplicate key error (MongoDB error code 11000)
    if (error instanceof Error && "code" in error && (error as { code: number }).code === 11000) {
      throw new AppError(409, "WISHLIST_DUPLICATE", "Product is already in your wishlist");
    }
    throw error;
  }

  // Hydrate response with product details
  const categoryIds = [idString(product.categoryId)];
  const fileIds = [idString(product.fileId)];
  const sellerIds = [idString(product.sellerId)];

  const [categories, files, sellers] = await Promise.all([
    loadCategoriesById(categoryIds),
    loadFilesById(fileIds),
    loadSellersById(sellerIds),
  ]);

  const category = categories.get(idString(product.categoryId)) ?? null;
  const file = files.get(idString(product.fileId)) ?? null;
  const seller = sellers.get(idString(product.sellerId)) ?? null;

  const responseItem = hydrateWishlistItem(wishlistItem, product, category, file, seller);

  res.status(201).json({ item: responseItem });
}

/**
 * DELETE /api/buyer/wishlist/:productId
 * Remove a product from the authenticated buyer's wishlist.
 * Enforces ownership - users can only remove from their own wishlist.
 */
export async function removeFromWishlist(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new AppError(401, "UNAUTHORIZED", "Authentication required");

  const { productId } = req.params as { productId: string };
  const db = getDb();

  const result = await db.collection<WishlistItemDoc>("wishlist").deleteOne({
    userId: idFilter(req.user.id),
    productId: idFilter(productId),
  });

  if (result.deletedCount === 0) {
    throw new AppError(404, "WISHLIST_ITEM_NOT_FOUND", "Product not found in your wishlist");
  }

  res.status(200).json({ removed: true, productId });
}

/**
 * GET /api/buyer/wishlist
 * Retrieve the authenticated buyer's wishlist with pagination.
 * Returns safe DTOs with product details including status (to handle
 * deleted/unavailable/rejected/non-approved products gracefully).
 */
export async function getWishlist(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new AppError(401, "UNAUTHORIZED", "Authentication required");

  const db = getDb();
  const { page, limit } = req.query as unknown as { page: number; limit: number };

  const p = Math.max(1, Number(page ?? 1));
  const l = Math.min(50, Math.max(1, Number(limit ?? 20)));
  const skip = (p - 1) * l;

  // Fetch wishlist items with pagination (newest first)
  const items = await db
    .collection<WishlistItemDoc>("wishlist")
    .find({ userId: idFilter(req.user.id) })
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(l)
    .toArray();

  if (items.length === 0) {
    res.status(200).json({ items: [], total: 0, page: p, limit: l });
    return;
  }

  // Collect product IDs
  const productIds = items.map((item) => idString(item.productId));

  // Fetch products - include all statuses so we can surface status in the DTO
  // (client will decide how to display non-approved products)
  const products = await db
    .collection<ProductDoc>("products")
    .find({ _id: { $in: productIds.map(idFilter) } })
    .toArray();

  // Create maps for efficient lookup
  const productMap = new Map<string, ProductDoc>();
  for (const product of products) {
    productMap.set(idString(product._id), product);
  }

  // Collect related IDs for hydration
  const categoryIds: string[] = [];
  const fileIds: string[] = [];
  const sellerIds: string[] = [];

  for (const item of items) {
    const product = productMap.get(idString(item.productId));
    if (product) {
      categoryIds.push(idString(product.categoryId));
      fileIds.push(idString(product.fileId));
      sellerIds.push(idString(product.sellerId));
    }
  }

  const [categories, files, sellers] = await Promise.all([
    loadCategoriesById(categoryIds),
    loadFilesById(fileIds),
    loadSellersById(sellerIds),
  ]);

  // Build hydrated response items
  const hydratedItems: WishlistItemWithProduct[] = [];
  for (const item of items) {
    const product = productMap.get(idString(item.productId));
    if (!product) {
      // Product was deleted - skip from response (or could include a tombstone)
      continue;
    }

    const category = categories.get(idString(product.categoryId)) ?? null;
    const file = files.get(idString(product.fileId)) ?? null;
    const seller = sellers.get(idString(product.sellerId)) ?? null;

    hydratedItems.push(hydrateWishlistItem(item, product, category, file, seller));
  }

  // Total count for pagination
  const total = await db.collection<WishlistItemDoc>("wishlist").countDocuments({ userId: idFilter(req.user.id) });

  res.status(200).json({ items: hydratedItems, total, page: p, limit: l });
}

/**
 * GET /api/buyer/wishlist/check/:productId
 * Check if a product is in the authenticated buyer's wishlist.
 * Useful for product cards to show active wishlist state.
 */
export async function checkWishlist(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new AppError(401, "UNAUTHORIZED", "Authentication required");

  const { productId } = req.params as { productId: string };
  const db = getDb();

  const item = await db.collection<WishlistItemDoc>("wishlist").findOne(
    { userId: idFilter(req.user.id), productId: idFilter(productId) },
    { projection: { _id: 1, createdAt: 1 } },
  );

  if (!item) {
    res.status(200).json({ inWishlist: false, productId });
    return;
  }

  res.status(200).json({
    inWishlist: true,
    productId,
    addedAt: item.createdAt instanceof Date ? item.createdAt.toISOString() : String(item.createdAt),
  });
}