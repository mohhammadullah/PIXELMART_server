import { randomBytes } from "node:crypto";
import type { Request, Response } from "express";
import { ObjectId } from "mongodb";

import { type UserDoc, getDb, idFilter, idString } from "../config/db.js";
import { AppError } from "../errors/app-error.js";
import { assertOwner } from "../middleware/ownership.js";
import type { SellerApplicationDoc } from "./sellers.controller.js";
import type {
  ProductCreateInput,
  ProductModerationInput,
  ProductUpdateInput,
} from "../schemas/product.js";
import type { CategoryDoc, FileDoc, ProductDoc, ProductStatus } from "../types/product.js";

function slugifyTitle(title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 72);
  return base || "digital-product";
}

async function generateUniqueSlug(title: string, excludeId?: string): Promise<string> {
  const db = getDb();
  const base = slugifyTitle(title);
  let candidate = base;

  for (let attempt = 0; attempt < 5; attempt++) {
    const filter: Record<string, unknown> = { slug: candidate };
    if (excludeId) {
      filter._id = { $ne: idFilter(excludeId) };
    }
    const existing = await db.collection<ProductDoc>("products").findOne(filter, { projection: { _id: 1 } });
    if (!existing) return candidate;
    candidate = `${base}-${randomBytes(2).toString("hex")}`;
  }

  return `${base}-${randomBytes(4).toString("hex")}`;
}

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
  const [users, apps] = await Promise.all([
    db
      .collection<UserDoc>("user")
      .find({ _id: { $in: unique.map(idFilter) } })
      .toArray(),
    db
      .collection<SellerApplicationDoc>("seller_applications")
      .find({ userId: { $in: unique.map(idFilter) }, status: "approved" })
      .toArray(),
  ]);

  const storeMap = new Map<string, string>();
  for (const app of apps) {
    storeMap.set(idString(app.userId), app.businessName);
  }

  return new Map(
    users.map((user) => {
      const id = idString(user._id);
      return [
        id,
        {
          id,
          name: user.name,
          storeName: storeMap.get(id) ?? user.name,
        },
      ];
    }),
  );
}

export interface PublicProductDto {
  id: string;
  title: string;
  slug: string;
  summary: string;
  description: string;
  whatsIncluded: string[];
  category: { id: string; name: string; slug: string } | null;
  tags: string[];
  priceCents: number;
  currency: "usd";
  seller: { id: string; name: string; storeName: string } | null;
  status: ProductStatus;
  fileInfo: { mimeType: string; sizeBytes: number } | null;
  hasPreviewImage: boolean;
  previewUrl: string | null;
  ratingAvg: number;
  ratingCount: number;
  salesCount: number;
  publishedAt: Date | null;
  createdAt: Date | string;
  updatedAt: Date | string;
}

export interface SellerProductDto extends PublicProductDto {
  fileId: string;
  previewFileId: string | null;
  sellerPreviewUrl: string | null;
  file: { id: string; originalName: string; mimeType: string; sizeBytes: number } | null;
  moderationReason: string | null;
  moderatedBy: string | null;
  moderatedAt: Date | null;
}

export async function hydrateProducts(docs: ProductDoc[], includeSellerFields: false): Promise<PublicProductDto[]>;
export async function hydrateProducts(docs: ProductDoc[], includeSellerFields: true): Promise<SellerProductDto[]>;
export async function hydrateProducts(
  docs: ProductDoc[],
  includeSellerFields: boolean,
): Promise<Array<PublicProductDto | SellerProductDto>> {
  const categoryIds = docs.map((d) => idString(d.categoryId));
  const fileIds = docs.map((d) => idString(d.fileId));
  const sellerIds = docs.map((d) => idString(d.sellerId));

  const [categories, files, sellers] = await Promise.all([
    loadCategoriesById(categoryIds),
    loadFilesById(fileIds),
    loadSellersById(sellerIds),
  ]);

  return docs.map((doc): PublicProductDto | SellerProductDto => {
    const id = idString(doc._id);
    const category = categories.get(idString(doc.categoryId)) ?? null;
    const file = files.get(idString(doc.fileId)) ?? null;
    const seller = sellers.get(idString(doc.sellerId)) ?? null;
    const hasPreviewImage = Boolean(doc.previewFileId);

    const publicDto: PublicProductDto = {
      id,
      title: doc.title,
      slug: doc.slug,
      summary: doc.summary,
      description: doc.description,
      whatsIncluded: doc.whatsIncluded,
      category,
      tags: doc.tags,
      priceCents: doc.priceCents,
      currency: doc.currency,
      seller,
      status: doc.status,
      fileInfo: file ? { mimeType: file.mimeType, sizeBytes: file.sizeBytes } : null,
      hasPreviewImage,
      previewUrl: hasPreviewImage && doc.status === "approved" ? `/api/products/${id}/preview` : null,
      ratingAvg: doc.ratingAvg,
      ratingCount: doc.ratingCount,
      salesCount: doc.salesCount,
      publishedAt: doc.publishedAt,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
    };

    if (!includeSellerFields) {
      return publicDto;
    }

    return {
      ...publicDto,
      fileId: idString(doc.fileId),
      previewFileId: doc.previewFileId ? idString(doc.previewFileId) : null,
      sellerPreviewUrl: doc.previewFileId ? `/api/seller/files/${idString(doc.previewFileId)}/preview` : null,
      file,
      moderationReason: doc.moderationReason,
      moderatedBy: doc.moderatedBy,
      moderatedAt: doc.moderatedAt,
    };
  });
}

async function assertCategoryExists(categoryId: string): Promise<CategoryDoc> {
  const category = await getDb()
    .collection<CategoryDoc>("categories")
    .findOne({ _id: idFilter(categoryId) });
  if (!category) {
    throw new AppError(400, "INVALID_CATEGORY", "Selected category does not exist");
  }
  return category;
}

async function assertOwnedFile(
  fileId: string,
  userId: string,
  expectedPurpose: "asset" | "preview",
): Promise<FileDoc> {
  const file = await getDb().collection<FileDoc>("files").findOne({ _id: idFilter(fileId) });
  if (!file) {
    throw new AppError(400, "FILE_NOT_FOUND", `Referenced ${expectedPurpose} file does not exist`);
  }
  assertOwner(userId, idString(file.ownerId));
  if (file.purpose !== expectedPurpose) {
    throw new AppError(
      400,
      "INVALID_FILE_PURPOSE",
      `Referenced file must have purpose '${expectedPurpose}'`,
    );
  }
  return file;
}

// ---------------------------------------------------------------------------
// Public Discovery Endpoints
// ---------------------------------------------------------------------------

/** GET /api/categories — list taxonomy categories with live approved-product counts. */
export async function listCategories(_req: Request, res: Response): Promise<void> {
  const db = getDb();
  const [categories, counts] = await Promise.all([
    db.collection<CategoryDoc>("categories").find({}).sort({ sortOrder: 1, name: 1 }).toArray(),
    db
      .collection<ProductDoc>("products")
      .aggregate<{ _id: unknown; count: number }>([
        { $match: { status: "approved" } },
        { $group: { _id: "$categoryId", count: { $sum: 1 } } },
      ])
      .toArray(),
  ]);

  const countByCategory = new Map<string, number>();
  for (const row of counts) {
    countByCategory.set(idString(row._id), row.count);
  }

  res.status(200).json({
    categories: categories.map((category) => ({
      id: idString(category._id),
      name: category.name,
      slug: category.slug,
      description: category.description,
      productCount: countByCategory.get(idString(category._id)) ?? 0,
    })),
  });
}

/** GET /api/categories/:slug — single category and its approved products. */
export async function getCategoryBySlug(req: Request, res: Response): Promise<void> {
  const db = getDb();
  const { slug } = req.params as { slug: string };
  const { page, limit } = req.query as unknown as { page: number; limit: number };

  const category = await db.collection<CategoryDoc>("categories").findOne({ slug });
  if (!category) {
    throw new AppError(404, "CATEGORY_NOT_FOUND", "Category not found");
  }

  const p = Math.max(1, Number(page ?? 1));
  const l = Math.min(48, Math.max(1, Number(limit ?? 12)));
  const skip = (p - 1) * l;

  const filter = { status: "approved" as const, categoryId: category._id! };
  const [docs, total] = await Promise.all([
    db
      .collection<ProductDoc>("products")
      .find(filter)
      .sort({ publishedAt: -1, createdAt: -1 })
      .skip(skip)
      .limit(l)
      .toArray(),
    db.collection<ProductDoc>("products").countDocuments(filter),
  ]);

  const products = await hydrateProducts(docs, false);

  res.status(200).json({
    category: {
      id: idString(category._id),
      name: category.name,
      slug: category.slug,
      description: category.description,
      productCount: total,
    },
    products,
    total,
    page: p,
    limit: l,
  });
}

const FILE_TYPE_MIME_MAP: Record<string, string[]> = {
  zip: ["application/zip", "application/x-zip-compressed"],
  pdf: ["application/pdf"],
  text: ["text/plain"],
  txt: ["text/plain"],
  md: ["text/markdown", "text/plain"],
  json: ["application/json"],
  png: ["image/png"],
  jpg: ["image/jpeg"],
  jpeg: ["image/jpeg"],
  webp: ["image/webp"],
  svg: ["image/svg+xml"],
  woff2: ["font/woff2"],
  ttf: ["font/ttf"],
  otf: ["font/otf"],
};

async function resolveFileTypeIds(fileType: string): Promise<Array<ObjectId | string>> {
  const normalized = fileType.trim().toLowerCase().replace(/^\./, "");
  const mimes = normalized.includes("/")
    ? [normalized]
    : (FILE_TYPE_MIME_MAP[normalized] ?? []);
  if (mimes.length === 0) return [];
  const docs = await getDb()
    .collection<FileDoc>("files")
    .find({ purpose: "asset", mimeType: { $in: mimes } }, { projection: { _id: 1 } })
    .toArray();
  return docs.map((doc) => doc._id!);
}

type EffectiveStats = { ratingAvg: number; ratingCount: number; salesCount: number };

/**
 * Derive rating and sales metrics from genuine approved reviews and paid orders.
 * Denormalized product fields are used as a floor so seeded/legacy values are
 * never reduced, while real transactions always take precedence.
 */
async function resolveEffectiveStats(productIds: string[]): Promise<Map<string, EffectiveStats>> {
  const unique = [...new Set(productIds)];
  const stats = new Map<string, EffectiveStats>();
  if (unique.length === 0) return stats;

  const objectIds = unique.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id));
  const matchIn = [...new Set([...objectIds, ...unique])];
  const db = getDb();

  const [reviewGroups, orderGroups] = await Promise.all([
    db
      .collection("reviews")
      .aggregate<{ _id: string; avg: number; count: number }>([
        { $match: { productId: { $in: matchIn }, status: "approved" } },
        { $group: { _id: { $toString: "$productId" }, avg: { $avg: "$rating" }, count: { $sum: 1 } } },
      ])
      .toArray(),
    db
      .collection("orders")
      .aggregate<{ _id: string; count: number }>([
        { $match: { productId: { $in: matchIn }, status: { $in: ["paid", "delivered"] } } },
        { $group: { _id: { $toString: "$productId" }, count: { $sum: 1 } } },
      ])
      .toArray(),
  ]);

  const reviewsById = new Map(reviewGroups.map((g) => [g._id, g]));
  const salesById = new Map(orderGroups.map((g) => [g._id, g.count]));
  for (const id of unique) {
    const r = reviewsById.get(id);
    stats.set(id, {
      ratingAvg: r ? Math.round(r.avg * 10) / 10 : 0,
      ratingCount: r?.count ?? 0,
      salesCount: salesById.get(id) ?? 0,
    });
  }
  return stats;
}

function withEffectiveStats(doc: ProductDoc, real: EffectiveStats | undefined): EffectiveStats {
  const denormRatingCount = Number(doc.ratingCount ?? 0);
  const denormRatingAvg = Number(doc.ratingAvg ?? 0);
  const denormSalesCount = Number(doc.salesCount ?? 0);
  const ratingCount = Math.max(denormRatingCount, real?.ratingCount ?? 0);
  const ratingAvg =
    real && real.ratingCount > 0
      ? real.ratingAvg
      : ratingCount > 0
        ? denormRatingAvg
        : 0;
  return {
    ratingAvg,
    ratingCount,
    salesCount: Math.max(denormSalesCount, real?.salesCount ?? 0),
  };
}

/** GET /api/products — public list of approved products only. */
export async function listPublicProducts(req: Request, res: Response): Promise<void> {
  const db = getDb();
  const vq = req.validatedQuery as
    | {
        category?: string;
        search?: string;
        minPrice?: number;
        maxPrice?: number;
        minRating?: number;
        fileType?: string;
        sort?: "newest" | "price-asc" | "price-desc" | "best-selling";
        page: number;
        limit: number;
      }
    | undefined;

  const { category, search, minPrice, maxPrice, minRating, fileType, sort, page, limit } = vq ?? {};

  const p = Math.max(1, Number(page ?? 1));
  const l = Math.min(48, Math.max(1, Number(limit ?? 12)));
  const skip = (p - 1) * l;

  const filter: Record<string, unknown> = { status: "approved" };
  let resolvedCategory: { id: string; name: string; slug: string; description: string } | null = null;

  if (category) {
    const normalized = category.trim();
    let catDoc = await db
      .collection<CategoryDoc>("categories")
      .findOne(ObjectId.isValid(normalized) ? { _id: idFilter(normalized) } : { slug: normalized.toLowerCase() });
    if (!catDoc && normalized.length > 0 && !ObjectId.isValid(normalized)) {
      // Fallback: tolerate legacy/name-based links (case-insensitive exact name match).
      const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      catDoc = await db
        .collection<CategoryDoc>("categories")
        .findOne({ name: { $regex: `^${escaped}$`, $options: "i" } });
    }
    if (!catDoc) {
      res.status(200).json({ products: [], total: 0, page: p, limit: l, totalPages: 0, category: null });
      return;
    }
    filter.categoryId = catDoc._id;
    resolvedCategory = {
      id: idString(catDoc._id),
      name: catDoc.name,
      slug: catDoc.slug,
      description: catDoc.description,
    };
  }

  if (search) {
    filter.$text = { $search: search };
  }

  if (minPrice !== undefined || maxPrice !== undefined) {
    const priceFilter: Record<string, unknown> = {};
    if (minPrice !== undefined) priceFilter.$gte = minPrice;
    if (maxPrice !== undefined) priceFilter.$lte = maxPrice;
    filter.priceCents = priceFilter;
  }

  if (fileType) {
    filter.fileId = { $in: await resolveFileTypeIds(fileType) };
  }

  const sortOrder: Record<string, 1 | -1> = {};
  if (sort === "price-asc") sortOrder.priceCents = 1;
  else if (sort === "price-desc") sortOrder.priceCents = -1;
  else sortOrder.publishedAt = -1;
  sortOrder.createdAt = -1;

  const docs = await db.collection<ProductDoc>("products").find(filter).sort(sortOrder).toArray();

  const realStats = await resolveEffectiveStats(docs.map((doc) => idString(doc._id)));
  const effectiveById = new Map<string, EffectiveStats>();
  const withStats = docs.map((doc) => {
    const effective = withEffectiveStats(doc, realStats.get(idString(doc._id)));
    effectiveById.set(idString(doc._id), effective);
    return { doc, effective };
  });

  const rated =
    minRating !== undefined
      ? withStats.filter((item) => item.effective.ratingAvg >= minRating)
      : withStats;

  if (sort === "best-selling") {
    rated.sort(
      (a, b) =>
        b.effective.salesCount - a.effective.salesCount ||
        b.effective.ratingAvg - a.effective.ratingAvg ||
        b.effective.ratingCount - a.effective.ratingCount ||
        new Date(b.doc.createdAt ?? 0).getTime() - new Date(a.doc.createdAt ?? 0).getTime(),
    );
  }

  const total = rated.length;
  const pagedDocs = rated.slice(skip, skip + l).map((item) => item.doc);
  const products = (await hydrateProducts(pagedDocs, false)).map((product) => {
    const effective = effectiveById.get(product.id);
    return effective ? { ...product, ...effective } : product;
  });

  res.status(200).json({
    products,
    total,
    page: p,
    limit: l,
    totalPages: Math.ceil(total / l),
    ...(resolvedCategory ? { category: resolvedCategory } : {}),
  });
}

/** GET /api/products/:idOrSlug — public detail for an approved product only. */
export async function getPublicProduct(req: Request, res: Response): Promise<void> {
  const db = getDb();
  const { idOrSlug } = req.params as { idOrSlug: string };

  const lookup = ObjectId.isValid(idOrSlug)
    ? { _id: new ObjectId(idOrSlug), status: "approved" as const }
    : { slug: idOrSlug, status: "approved" as const };

  const doc = await db.collection<ProductDoc>("products").findOne(lookup);
  if (!doc) {
    throw new AppError(404, "PRODUCT_NOT_FOUND", "Product not found");
  }

  const [product] = await hydrateProducts([doc], false);
  const realStats = await resolveEffectiveStats([idString(doc._id)]);
  const effective = withEffectiveStats(doc, realStats.get(idString(doc._id)));
  res.status(200).json({ product: { ...product, ...effective } });
}

// ---------------------------------------------------------------------------
// Seller Product Management Endpoints (Ownership Enforced)
// ---------------------------------------------------------------------------

/** GET /api/seller/products — list products owned by the signed-in seller. */
export async function listSellerProducts(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new AppError(401, "UNAUTHORIZED", "Authentication required");

  const db = getDb();
  const { status, page, limit } = req.query as unknown as {
    status?: ProductStatus;
    page: number;
    limit: number;
  };

  const p = Math.max(1, Number(page ?? 1));
  const l = Math.min(50, Math.max(1, Number(limit ?? 20)));
  const skip = (p - 1) * l;

  const filter: Record<string, unknown> = { sellerId: idFilter(req.user.id) };
  if (status) filter.status = { $eq: status };

  const [docs, total] = await Promise.all([
    db
      .collection<ProductDoc>("products")
      .find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(l)
      .toArray(),
    db.collection<ProductDoc>("products").countDocuments(filter),
  ]);

  const products = await hydrateProducts(docs, true);
  res.status(200).json({ products, total, page: p, limit: l });
}

/** POST /api/seller/products — create a product owned by req.user.id. */
export async function createSellerProduct(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new AppError(401, "UNAUTHORIZED", "Authentication required");

  const body = req.body as ProductCreateInput;
  const category = await assertCategoryExists(body.categoryId);
  await assertOwnedFile(body.fileId, req.user.id, "asset");
  if (body.previewFileId) {
    await assertOwnedFile(body.previewFileId, req.user.id, "preview");
  }

  const slug = await generateUniqueSlug(body.title);
  const now = new Date();
  const initialStatus: ProductStatus = body.submitForReview ? "pending" : "draft";

  const doc: Omit<ProductDoc, "_id"> = {
    sellerId: idFilter(req.user.id),
    title: body.title,
    slug,
    summary: body.summary,
    description: body.description,
    whatsIncluded: body.whatsIncluded,
    categoryId: category._id ?? idFilter(body.categoryId),
    tags: [...new Set(body.tags)],
    priceCents: body.priceCents,
    currency: "usd",
    fileId: idFilter(body.fileId),
    previewFileId: body.previewFileId ? idFilter(body.previewFileId) : null,
    status: initialStatus,
    moderationReason: null,
    moderatedBy: null,
    moderatedAt: null,
    ratingAvg: 0,
    ratingCount: 0,
    salesCount: 0,
    publishedAt: null,
    createdAt: now,
    updatedAt: now,
  };

  const result = await getDb().collection<ProductDoc>("products").insertOne(doc);
  const [product] = await hydrateProducts([{ ...doc, _id: result.insertedId }], true);
  res.status(201).json({ product });
}

/** GET /api/seller/products/:id — get a single owned product. */
export async function getSellerProduct(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new AppError(401, "UNAUTHORIZED", "Authentication required");

  const { id } = req.params as { id: string };
  const doc = await getDb().collection<ProductDoc>("products").findOne({ _id: idFilter(id) });
  if (!doc) {
    throw new AppError(404, "PRODUCT_NOT_FOUND", "Product not found");
  }

  assertOwner(req.user.id, idString(doc.sellerId));
  const [product] = await hydrateProducts([doc], true);
  res.status(200).json({ product });
}

/** PATCH /api/seller/products/:id — update an owned product. */
export async function updateSellerProduct(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new AppError(401, "UNAUTHORIZED", "Authentication required");

  const db = getDb();
  const { id } = req.params as { id: string };
  const body = req.body as ProductUpdateInput;

  const existing = await db.collection<ProductDoc>("products").findOne({ _id: idFilter(id) });
  if (!existing) {
    throw new AppError(404, "PRODUCT_NOT_FOUND", "Product not found");
  }

  assertOwner(req.user.id, idString(existing.sellerId));

  let categoryId = existing.categoryId;
  if (body.categoryId !== undefined) {
    const category = await assertCategoryExists(body.categoryId);
    categoryId = category._id ?? idFilter(body.categoryId);
  }

  if (body.fileId !== undefined) {
    await assertOwnedFile(body.fileId, req.user.id, "asset");
  }
  if (body.previewFileId !== undefined && body.previewFileId !== null) {
    await assertOwnedFile(body.previewFileId, req.user.id, "preview");
  }

  let nextSlug = existing.slug;
  if (body.title !== undefined && body.title !== existing.title) {
    nextSlug = await generateUniqueSlug(body.title, idString(existing._id));
  }

  let nextStatus: ProductStatus = existing.status;
  let nextPublishedAt: Date | null = existing.publishedAt;
  let nextModerationReason: string | null = existing.moderationReason;
  let nextModeratedBy: string | null = existing.moderatedBy;
  let nextModeratedAt: Date | null = existing.moderatedAt;

  if (body.submitForReview === true) {
    nextStatus = "pending";
    nextPublishedAt = null;
    nextModerationReason = null;
    nextModeratedBy = null;
    nextModeratedAt = null;
  } else if (body.submitForReview === false) {
    nextStatus = "draft";
    nextPublishedAt = null;
  } else if (existing.status === "approved") {
    // Any content edit to a live approved product returns it to pending review
    // so unmoderated changes cannot bypass admin approval.
    nextStatus = "pending";
    nextPublishedAt = null;
    nextModerationReason = null;
    nextModeratedBy = null;
    nextModeratedAt = null;
  }

  const now = new Date();
  const updates: Partial<ProductDoc> = {
    ...(body.title !== undefined && { title: body.title, slug: nextSlug }),
    ...(body.summary !== undefined && { summary: body.summary }),
    ...(body.description !== undefined && { description: body.description }),
    ...(body.whatsIncluded !== undefined && { whatsIncluded: body.whatsIncluded }),
    ...(body.categoryId !== undefined && { categoryId }),
    ...(body.tags !== undefined && { tags: [...new Set(body.tags)] }),
    ...(body.priceCents !== undefined && { priceCents: body.priceCents }),
    ...(body.fileId !== undefined && { fileId: idFilter(body.fileId) }),
    ...(body.previewFileId !== undefined && {
      previewFileId: body.previewFileId ? idFilter(body.previewFileId) : null,
    }),
    status: nextStatus,
    publishedAt: nextPublishedAt,
    moderationReason: nextModerationReason,
    moderatedBy: nextModeratedBy,
    moderatedAt: nextModeratedAt,
    updatedAt: now,
  };

  await db.collection<ProductDoc>("products").updateOne({ _id: idFilter(id) }, { $set: updates });

  const updated = await db.collection<ProductDoc>("products").findOne({ _id: idFilter(id) });
  if (!updated) {
    throw new AppError(404, "PRODUCT_NOT_FOUND", "Product not found");
  }

  const [product] = await hydrateProducts([updated], true);
  res.status(200).json({ product });
}

/** DELETE /api/seller/products/:id — delete an owned product. */
export async function deleteSellerProduct(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new AppError(401, "UNAUTHORIZED", "Authentication required");

  const db = getDb();
  const { id } = req.params as { id: string };
  const existing = await db.collection<ProductDoc>("products").findOne({ _id: idFilter(id) });
  if (!existing) {
    throw new AppError(404, "PRODUCT_NOT_FOUND", "Product not found");
  }

  assertOwner(req.user.id, idString(existing.sellerId));
  await db.collection<ProductDoc>("products").deleteOne({ _id: idFilter(id) });

  res.status(200).json({ deleted: true, id: idString(existing._id) });
}

// ---------------------------------------------------------------------------
// Admin Product Moderation Endpoints
// ---------------------------------------------------------------------------

/** GET /api/admin/products — list products for admin moderation. */
export async function listAdminProducts(req: Request, res: Response): Promise<void> {
  const db = getDb();
  const { status, page, limit } = req.query as unknown as {
    status?: ProductStatus;
    page: number;
    limit: number;
  };

  const p = Math.max(1, Number(page ?? 1));
  const l = Math.min(50, Math.max(1, Number(limit ?? 20)));
  const skip = (p - 1) * l;

  const filter: Record<string, unknown> = {};
  if (status) filter.status = { $eq: status };

  const [docs, total] = await Promise.all([
    db
      .collection<ProductDoc>("products")
      .find(filter)
      .sort({ updatedAt: -1 })
      .skip(skip)
      .limit(l)
      .toArray(),
    db.collection<ProductDoc>("products").countDocuments(filter),
  ]);

  const products = await hydrateProducts(docs, true);
  res.status(200).json({ products, total, page: p, limit: l });
}

/** PATCH /api/admin/products/:id/moderation — approve or reject a submitted product. */
export async function moderateProduct(req: Request, res: Response): Promise<void> {
  const db = getDb();
  const { id } = req.params as { id: string };
  const actorId = req.user?.id;
  const body = req.body as ProductModerationInput;

  const existing = await db.collection<ProductDoc>("products").findOne({ _id: idFilter(id) });
  if (!existing) {
    throw new AppError(404, "PRODUCT_NOT_FOUND", "Product not found");
  }

  if (idString(existing.sellerId) === actorId) {
    throw new AppError(403, "SELF_MODERATION_FORBIDDEN", "You cannot moderate your own product");
  }

  if (existing.status === "draft") {
    throw new AppError(400, "PRODUCT_IS_DRAFT", "Draft products must be submitted by the seller before moderation");
  }

  const nextStatus: ProductStatus = body.decision === "approve" ? "approved" : "rejected";
  const now = new Date();

  const updateResult = await db.collection<ProductDoc>("products").updateOne(
    { _id: idFilter(id), status: { $ne: "draft" } },
    {
      $set: {
        status: nextStatus,
        moderationReason: body.reason.trim() ? body.reason.trim() : null,
        moderatedBy: actorId ?? null,
        moderatedAt: now,
        publishedAt: nextStatus === "approved" ? existing.publishedAt ?? now : null,
        updatedAt: now,
      },
    },
  );

  if (updateResult.matchedCount === 0) {
    throw new AppError(400, "PRODUCT_IS_DRAFT", "Draft products cannot be moderated");
  }

  const updated = await db.collection<ProductDoc>("products").findOne({ _id: idFilter(id) });
  if (!updated) {
    throw new AppError(404, "PRODUCT_NOT_FOUND", "Product not found");
  }

  const [product] = await hydrateProducts([updated], true);
  res.status(200).json({ product });
}
