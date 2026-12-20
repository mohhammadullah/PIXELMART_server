import { ObjectId, type Document } from "mongodb";

import { getDb } from "../../config/db.js";
import {
  MAX_EXPORT_ROWS,
  MAX_SERIES_POINTS,
  ORDER_PRODUCT_LOOKUP_STAGES,
  ORDER_STATUSES,
  buildStatusDistribution,
  countPaidLike,
  intervalDateFormat,
  isPaidOrderStatus,
  mapOrderProduct,
  normalizeStatusCounts,
  numberValue,
  ownerFieldMatch,
  paidOrderMatch,
  serializeDateRange,
  statusCountMap,
  toIsoString,
  totalStatusCount,
  withDateRange,
  type AnalyticsDateRange,
  type AnalyticsInterval,
  type OrderProductSummary,
  type RawOrderProductDoc,
  type StatusCount,
} from "./shared.js";

/**
 * Buyer insights are strictly scoped to the authenticated buyer's own orders
 * and wishlist. They intentionally omit platform commission, seller shares,
 * seller/buyer identifiers, Stripe identifiers, and all account PII.
 */
export interface BuyerOrderDto {
  id: string;
  status: string;
  amountCents: number;
  createdAt: string;
  product: OrderProductSummary | null;
}

export interface BuyerSpendingPoint {
  bucket: string;
  spendingCents: number;
  paidOrders: number;
}

export interface BuyerCategoryDto {
  categoryId: string | null;
  name: string;
  slug: string | null;
  paidOrders: number;
  spendingCents: number;
}

export interface BuyerWishlistItemDto {
  productId: string;
  title: string;
  slug: string | null;
  priceCents: number;
  status: string | null;
  categoryName: string | null;
  addedAt: string;
}

export interface BuyerOverviewResponse {
  generatedAt: string;
  range: { from: string | null; to: string | null };
  interval: AnalyticsInterval;
  summary: {
    currency: "usd";
    totalOrders: number;
    successfulPurchases: number;
    totalSpendingCents: number;
    averageOrderValueCents: number;
    pendingOrders: number;
    failedOrders: number;
    cancelledOrders: number;
    expiredOrders: number;
  };
  statusDistribution: StatusCount[];
  spendingSeries: BuyerSpendingPoint[];
  categories: BuyerCategoryDto[];
  wishlist: {
    total: number;
    recent: BuyerWishlistItemDto[];
  };
  recentOrders: BuyerOrderDto[];
}

export interface BuyerExportOrderRow {
  id: string;
  createdAt: string;
  status: string;
  productTitle: string;
  amountCents: number;
  countsAsSpending: boolean;
}

interface RawBuyerOrderRow {
  _id: ObjectId | string;
  status?: unknown;
  amountCents?: unknown;
  createdAt?: unknown;
  product?: RawOrderProductDoc | null;
}

interface RawBuyerSpendingRow {
  paidOrders?: unknown;
  spendingCents?: unknown;
}

interface RawBuyerCategoryRow {
  _id?: ObjectId | string | null;
  paidOrders?: unknown;
  spendingCents?: unknown;
  categoryDoc?: { name?: unknown; slug?: unknown } | null;
}

interface RawWishlistRow {
  productId?: ObjectId | string | null;
  createdAt?: unknown;
  productDoc?: {
    _id?: ObjectId | string;
    title?: unknown;
    slug?: unknown;
    priceCents?: unknown;
    status?: unknown;
  } | null;
  categoryDoc?: { name?: unknown } | null;
}

interface BuyerOrderFacets {
  statusCounts: Array<{ _id?: unknown; count?: unknown }>;
  spending: RawBuyerSpendingRow[];
  recentOrders: RawBuyerOrderRow[];
}

function mapBuyerOrderRow(row: RawBuyerOrderRow): BuyerOrderDto {
  return {
    id: String(row._id),
    status: typeof row.status === "string" ? row.status : "unknown",
    amountCents: numberValue(row.amountCents),
    createdAt: toIsoString(row.createdAt),
    product: mapOrderProduct(row.product),
  };
}

function mapBuyerCategoryRow(row: RawBuyerCategoryRow): BuyerCategoryDto {
  const category = row.categoryDoc;
  return {
    categoryId: row._id === null || row._id === undefined ? null : String(row._id),
    name:
      typeof category?.name === "string" && category.name.length > 0
        ? category.name
        : "Uncategorized",
    slug: typeof category?.slug === "string" ? category.slug : null,
    paidOrders: numberValue(row.paidOrders),
    spendingCents: numberValue(row.spendingCents),
  };
}

function mapWishlistRow(row: RawWishlistRow): BuyerWishlistItemDto | null {
  const product = row.productDoc;
  if (!product || product._id === undefined || row.productId === null || row.productId === undefined) {
    return null;
  }
  return {
    productId: String(product._id),
    title: typeof product.title === "string" && product.title.length > 0 ? product.title : "Untitled product",
    slug: typeof product.slug === "string" ? product.slug : null,
    priceCents: numberValue(product.priceCents),
    status: typeof product.status === "string" ? product.status : null,
    categoryName:
      typeof row.categoryDoc?.name === "string" && row.categoryDoc.name.length > 0
        ? row.categoryDoc.name
        : null,
    addedAt: toIsoString(row.createdAt),
  };
}

/** Paid-like spending buckets (day/week/month) for one buyer and date range. */
export async function getBuyerSpendingSeries(
  buyerId: string,
  range: AnalyticsDateRange,
  interval: AnalyticsInterval,
  limit = MAX_SERIES_POINTS,
): Promise<BuyerSpendingPoint[]> {
  const match = withDateRange(
    { ...ownerFieldMatch("buyerId", buyerId), ...paidOrderMatch() },
    range,
  );
  const rows = await getDb()
    .collection("orders")
    .aggregate<Document>([
      { $match: match },
      {
        $group: {
          _id: {
            $dateToString: {
              format: intervalDateFormat(interval),
              date: "$createdAt",
              timezone: "UTC",
            },
          },
          spendingCents: { $sum: "$amountCents" },
          paidOrders: { $sum: 1 },
        },
      },
      { $sort: { _id: 1 } },
      { $limit: limit },
    ])
    .toArray();

  return rows
    .filter((row) => typeof row._id === "string" && row._id.length > 0)
    .map((row) => ({
      bucket: row._id as string,
      spendingCents: numberValue(row.spendingCents),
      paidOrders: numberValue(row.paidOrders),
    }));
}

/** GET /api/buyer/analytics/overview — own spending, categories, wishlist summary. */
export async function getBuyerOverview(params: {
  buyerId: string;
  range: AnalyticsDateRange;
  interval: AnalyticsInterval;
}): Promise<BuyerOverviewResponse> {
  const db = getDb();
  const ordersCol = db.collection("orders");
  const buyerOrderMatch = ownerFieldMatch("buyerId", params.buyerId);
  const paidMatch = withDateRange({ ...buyerOrderMatch, ...paidOrderMatch() }, params.range);

  const [orderFacetRows, spendingSeries, categoryRows, wishlistRows, wishlistTotal] = await Promise.all([
    ordersCol
      .aggregate<BuyerOrderFacets>([
        { $match: withDateRange(buyerOrderMatch, params.range) },
        {
          $facet: {
            statusCounts: [{ $group: { _id: "$status", count: { $sum: 1 } } }],
            spending: [
              { $match: paidOrderMatch() },
              {
                $group: {
                  _id: null,
                  paidOrders: { $sum: 1 },
                  spendingCents: { $sum: "$amountCents" },
                },
              },
            ],
            recentOrders: [
              { $sort: { createdAt: -1, _id: -1 } },
              { $limit: 5 },
              ...ORDER_PRODUCT_LOOKUP_STAGES,
            ],
          },
        },
      ])
      .toArray(),
    getBuyerSpendingSeries(params.buyerId, params.range, params.interval),
    ordersCol
      .aggregate<RawBuyerCategoryRow>([
        { $match: paidMatch },
        {
          $lookup: {
            from: "products",
            localField: "productId",
            foreignField: "_id",
            as: "productDocs",
          },
        },
        { $addFields: { product: { $arrayElemAt: ["$productDocs", 0] } } },
        { $addFields: { categoryKey: { $ifNull: ["$product.categoryId", null] } } },
        {
          $group: {
            _id: "$categoryKey",
            paidOrders: { $sum: 1 },
            spendingCents: { $sum: "$amountCents" },
          },
        },
        { $sort: { spendingCents: -1, paidOrders: -1, _id: 1 } },
        { $limit: 10 },
        {
          $lookup: {
            from: "categories",
            localField: "_id",
            foreignField: "_id",
            as: "categoryDocs",
          },
        },
        { $addFields: { categoryDoc: { $arrayElemAt: ["$categoryDocs", 0] } } },
        { $project: { categoryDocs: 0 } },
      ])
      .toArray(),
    db
      .collection("wishlist")
      .aggregate<RawWishlistRow>([
        { $match: ownerFieldMatch("userId", params.buyerId) },
        { $sort: { createdAt: -1, _id: -1 } },
        { $limit: 5 },
        {
          $lookup: {
            from: "products",
            localField: "productId",
            foreignField: "_id",
            as: "productDocs",
          },
        },
        { $addFields: { productDoc: { $arrayElemAt: ["$productDocs", 0] } } },
        {
          $lookup: {
            from: "categories",
            localField: "productDoc.categoryId",
            foreignField: "_id",
            as: "categoryDocs",
          },
        },
        { $addFields: { categoryDoc: { $arrayElemAt: ["$categoryDocs", 0] } } },
        { $project: { productDocs: 0, categoryDocs: 0 } },
      ])
      .toArray(),
    db
      .collection("wishlist")
      .countDocuments(ownerFieldMatch("userId", params.buyerId)),
  ]);

  const facet: BuyerOrderFacets = orderFacetRows[0] ?? {
    statusCounts: [],
    spending: [],
    recentOrders: [],
  };
  const rawStatusCounts = normalizeStatusCounts(facet.statusCounts);
  const statusMap = statusCountMap(rawStatusCounts);
  const successfulPurchases = countPaidLike(rawStatusCounts);
  const totalSpendingCents = numberValue(facet.spending[0]?.spendingCents);

  return {
    generatedAt: new Date().toISOString(),
    range: serializeDateRange(params.range),
    interval: params.interval,
    summary: {
      currency: "usd",
      totalOrders: totalStatusCount(rawStatusCounts),
      successfulPurchases,
      totalSpendingCents,
      averageOrderValueCents:
        successfulPurchases > 0 ? Math.round(totalSpendingCents / successfulPurchases) : 0,
      pendingOrders: statusMap.get("pending") ?? 0,
      failedOrders: statusMap.get("failed") ?? 0,
      cancelledOrders: statusMap.get("cancelled") ?? 0,
      expiredOrders: statusMap.get("expired") ?? 0,
    },
    statusDistribution: buildStatusDistribution(rawStatusCounts, ORDER_STATUSES),
    spendingSeries,
    categories: categoryRows
      .map(mapBuyerCategoryRow)
      .filter((category) => category.paidOrders > 0 || category.spendingCents > 0),
    wishlist: {
      total: wishlistTotal,
      recent: wishlistRows
        .map(mapWishlistRow)
        .filter((item): item is BuyerWishlistItemDto => item !== null),
    },
    recentOrders: (facet.recentOrders ?? []).map(mapBuyerOrderRow),
  };
}

/** Bounded own-order rows for buyer CSV exports. Never includes payment/seller internals. */
export async function listBuyerExportOrders(
  buyerId: string,
  range: AnalyticsDateRange,
  limit = MAX_EXPORT_ROWS,
): Promise<BuyerExportOrderRow[]> {
  const rows = await getDb()
    .collection("orders")
    .aggregate<RawBuyerOrderRow>([
      { $match: withDateRange(ownerFieldMatch("buyerId", buyerId), range) },
      { $sort: { createdAt: -1, _id: -1 } },
      { $limit: limit },
      ...ORDER_PRODUCT_LOOKUP_STAGES,
    ])
    .toArray();

  return rows.map((row) => {
    const product = mapOrderProduct(row.product);
    const status = typeof row.status === "string" ? row.status : "unknown";
    return {
      id: String(row._id),
      createdAt: toIsoString(row.createdAt),
      status,
      productTitle: product?.title ?? "Unavailable product",
      amountCents: numberValue(row.amountCents),
      countsAsSpending: isPaidOrderStatus(status),
    };
  });
}
