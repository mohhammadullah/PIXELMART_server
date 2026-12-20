import type { Db } from "mongodb";

import { logger } from "./logger.js";

/** Idempotent, additive index creation. Never drops collections or data. */
export async function ensureIndexes(db: Db): Promise<void> {
  await db.collection("user").createIndexes([
    { key: { email: 1 }, name: "user_email_unique", unique: true },
    { key: { role: 1 }, name: "user_role" },
    { key: { status: 1 }, name: "user_status" },
    { key: { role: 1, status: 1 }, name: "user_role_status" },
  ]);

  await db.collection("session").createIndexes([
    { key: { token: 1 }, name: "session_token_unique", unique: true },
    { key: { userId: 1 }, name: "session_user" },
    { key: { expiresAt: 1 }, name: "session_expiry_ttl", expireAfterSeconds: 0 },
  ]);

  await db.collection("account").createIndexes([
    { key: { providerId: 1, accountId: 1 }, name: "account_provider_unique", unique: true },
    { key: { userId: 1 }, name: "account_user" },
  ]);

  await db.collection("verification").createIndexes([
    { key: { identifier: 1, value: 1 }, name: "verification_unique", unique: true },
    { key: { expiresAt: 1 }, name: "verification_expiry_ttl", expireAfterSeconds: 0 },
  ]);

  await db.collection("seller_applications").createIndexes([
    { key: { userId: 1 }, name: "seller_application_user" },
    { key: { status: 1 }, name: "seller_application_status" },
    { key: { userId: 1, status: 1 }, name: "seller_application_user_status" },
    // At most one open (pending) application per applicant — enforces the
    // "only one pending application" rule atomically at the database layer.
    {
      key: { userId: 1 },
      name: "seller_application_one_pending_unique",
      unique: true,
      partialFilterExpression: { status: "pending" },
    },
  ]);

  await db.collection("categories").createIndexes([
    { key: { slug: 1 }, name: "category_slug_unique", unique: true },
    { key: { sortOrder: 1, name: 1 }, name: "category_sort_order" },
  ]);

  await db.collection("files").createIndexes([
    { key: { storageKey: 1 }, name: "file_storage_key_unique", unique: true },
    { key: { ownerId: 1, createdAt: -1 }, name: "file_owner_created" },
  ]);

  await db.collection("products").createIndexes([
    { key: { slug: 1 }, name: "product_slug_unique", unique: true },
    { key: { sellerId: 1, slug: 1 }, name: "product_seller_slug_unique", unique: true },
    { key: { sellerId: 1, status: 1, createdAt: -1 }, name: "product_seller_status" },
    { key: { status: 1, categoryId: 1, publishedAt: -1 }, name: "product_status_category" },
    { key: { status: 1, priceCents: 1 }, name: "product_status_price" },
    {
      key: { title: "text", summary: "text", tags: "text" },
      name: "product_text_search",
    },
  ]);

  // Wishlist indexes
  await db.collection("wishlist").createIndexes([
    { key: { userId: 1, createdAt: -1 }, name: "wishlist_user_created" },
    // Prevent duplicate product entries per user
    { key: { userId: 1, productId: 1 }, name: "wishlist_user_product_unique", unique: true },
    // For checking product existence in wishlist
    { key: { productId: 1 }, name: "wishlist_product" },
  ]);

  // Phase 10 recommendation indexes (additive; distinct key patterns from the
  // lazily created order indexes in order.controller.ts).
  await db.collection("products").createIndexes([
    // Related/similar candidate retrieval by shared tags (multikey).
    { key: { status: 1, tags: 1 }, name: "product_status_tags" },
    // Trending, cold-start, and category candidate ordering by genuine signals.
    {
      key: { status: 1, salesCount: -1, ratingAvg: -1, ratingCount: -1, publishedAt: -1, createdAt: -1 },
      name: "product_status_popularity",
    },
  ]);

  await db.collection("orders").createIndexes([
    // Personalized purchase signals for one buyer, newest first.
    { key: { buyerId: 1, status: 1, createdAt: -1 }, name: "order_buyer_status_created" },
    // Trending / paid-order counts grouped by product, limited to paid-like statuses.
    { key: { productId: 1, status: 1 }, name: "order_product_status" },
  ]);

  logger.info("database indexes ensured");
}
