import { ObjectId, type Document } from "mongodb";

import { getDb } from "../../config/db.js";
import type { CategoryDoc, ProductDoc } from "../../types/product.js";
import {
  MAX_EXPORT_ROWS,
  MAX_SERIES_POINTS,
  ORDER_PRODUCT_LOOKUP_STAGES,
  ORDER_STATUSES,
  PAID_ORDER_STATUS_LIST,
  PRODUCT_STATUSES,
  buildMoneySummary,
  buildSalesSeriesPipeline,
  buildStatusDistribution,
  countPaidLike,
  dateRangeCondition,
  idVariants,
  mapOrderProduct,
  mapSalesSeries,
  normalizeStatusCounts,
  numberValue,
  ownerFieldMatch,
  paidOrderMatch,
  serializeDateRange,
  statusCountMap,
  toIsoString,
  totalPagesFor,
  totalStatusCount,
  withDateRange,
  type AnalyticsDateRange,
  type AnalyticsInterval,
  type MoneySummary,
  type OrderProductSummary,
  type RawOrderProductDoc,
  type SalesSeriesPoint,
  type StatusCount,
} from "./shared.js";

export interface SellerOrderDto {
  id: string;
  status: string;
  amountCents: number;
  commissionCents: number;
  sellerShareCents: number;
  createdAt: string;
  product: OrderProductSummary | null;
}

export interface SellerOverviewResponse {
  generatedAt: string;
  range: { from: string | null; to: string | null };
  products: {
    total: number;
    approved: number;
    pending: number;
    rejected: number;
    draft: number;
    statusDistribution: StatusCount[];
  };
  orders: {
    total: number;
    paid: number;
    pending: number;
    failed: number;
    cancelled: number;
    expired: number;
    statusDistribution: StatusCount[];
    fulfillment: {
      paid: number;
      shipped: number;
      out_for_delivery: number;
      delivered: number;
    };
  };
  financials: MoneySummary;
  recentOrders: SellerOrderDto[];
}

export interface SellerSalesResponse {
  generatedAt: string;
  range: { from: string | null; to: string | null };
  interval: AnalyticsInterval;
  summary: MoneySummary;
  series: SalesSeriesPoint[];
  orders: {
    items: SellerOrderDto[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
  statusDistribution: StatusCount[];
}

export interface SellerProductPerformanceDto {
  productId: string;
  title: string;
  slug: string | null;
  status: string | null;
  priceCents: number;
  category: { id: string; name: string; slug: string } | null;
  paidOrders: number;
  grossSalesCents: number;
  platformCommissionCents: number;
  sellerEarningsCents: number;
}

export interface SellerCategoryPerformanceDto {
  categoryId: string | null;
  name: string;
  slug: string | null;
  paidOrders: number;
  grossSalesCents: number;
  platformCommissionCents: number;
  sellerEarningsCents: number;
}

export interface SellerProductsResponse {
  generatedAt: string;
  range: { from: string | null; to: string | null };
  statusSummary: {
    total: number;
    approved: number;
    pending: number;
    rejected: number;
    draft: number;
  };
  products: SellerProductPerformanceDto[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  categories: SellerCategoryPerformanceDto[];
}

export interface SellerExportOrderRow {
  id: string;
  createdAt: string;
  status: string;
  productTitle: string;
  amountCents: number;
  commissionCents: number;
  sellerShareCents: number;
}

interface RawOrderRow {
  _id: ObjectId | string;
  status?: unknown;
  amountCents?: unknown;
  commissionCents?: unknown;
  sellerShareCents?: unknown;
  createdAt?: unknown;
  product?: RawOrderProductDoc | null;
}

interface RawFinancialRow {
  grossSalesCents?: unknown;
  platformCommissionCents?: unknown;
  sellerEarningsCents?: unknown;
  paidOrders?: unknown;
}

interface OverviewOrderFacets {
  statusCounts: Array<{ _id?: unknown; count?: unknown }>;
  financials: RawFinancialRow[];
  recentOrders: RawOrderRow[];
}

interface RawSellerProductRow {
  _id: ObjectId | string;
  title?: unknown;
  slug?: unknown;
  status?: unknown;
  priceCents?: unknown;
  categoryDoc?: CategoryDoc | null;
  paidOrders?: unknown;
  grossSalesCents?: unknown;
  platformCommissionCents?: unknown;
  sellerEarningsCents?: unknown;
}

interface RawSellerCategoryRow {
  _id?: ObjectId | string | null;
  paidOrders?: unknown;
  grossSalesCents?: unknown;
  platformCommissionCents?: unknown;
  sellerEarningsCents?: unknown;
  categoryDoc?: CategoryDoc | null;
}

interface SellerProductFacets {
  items: RawSellerProductRow[];
  total: Array<{ count?: unknown }>;
  categories: RawSellerCategoryRow[];
}

function mapSellerOrderRow(row: RawOrderRow): SellerOrderDto {
  return {
    id: String(row._id),
    status: typeof row.status === "string" ? row.status : "unknown",
    amountCents: numberValue(row.amountCents),
    commissionCents: numberValue(row.commissionCents),
    sellerShareCents: numberValue(row.sellerShareCents),
    createdAt: toIsoString(row.createdAt),
    product: mapOrderProduct(row.product),
  };
}

function mapSellerProductRow(row: RawSellerProductRow): SellerProductPerformanceDto {
  const category = row.categoryDoc;
  return {
    productId: String(row._id),
    title: typeof row.title === "string" && row.title.length > 0 ? row.title : "Untitled product",
    slug: typeof row.slug === "string" ? row.slug : null,
    status: typeof row.status === "string" ? row.status : null,
    priceCents: numberValue(row.priceCents),
    category:
      category && category._id !== undefined
        ? { id: String(category._id), name: category.name, slug: category.slug }
        : null,
    paidOrders: numberValue(row.paidOrders),
    grossSalesCents: numberValue(row.grossSalesCents),
    platformCommissionCents: numberValue(row.platformCommissionCents),
    sellerEarningsCents: numberValue(row.sellerEarningsCents),
  };
}

function mapSellerCategoryRow(row: RawSellerCategoryRow): SellerCategoryPerformanceDto {
  const category = row.categoryDoc;
  return {
    categoryId: row._id === null || row._id === undefined ? null : String(row._id),
    name: category ? category.name : "Uncategorized",
    slug: category ? category.slug : null,
    paidOrders: numberValue(row.paidOrders),
    grossSalesCents: numberValue(row.grossSalesCents),
    platformCommissionCents: numberValue(row.platformCommissionCents),
    sellerEarningsCents: numberValue(row.sellerEarningsCents),
  };
}

async function getSellerProductStatusCounts(sellerId: string): Promise<{
  counts: Map<string, number>;
  total: number;
  distribution: StatusCount[];
}> {
  const rows = await getDb()
    .collection<ProductDoc>("products")
    .aggregate<{ _id?: unknown; count?: unknown }>([
      { $match: ownerFieldMatch("sellerId", sellerId) },
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ])
    .toArray();
  const normalized = normalizeStatusCounts(rows);
  const counts = statusCountMap(normalized);
  const distribution = buildStatusDistribution(normalized, PRODUCT_STATUSES);
  const total = normalized.reduce((sum, row) => sum + row.count, 0);
  return { counts, total, distribution };
}

/**
 * Seller product performance: every product owned by the authenticated seller
 * (including zero-sale listings) left-joined to that seller's own paid-like
 * orders inside the date range. Orders are matched by BOTH productId and the
 * session-derived sellerId so no other seller's order can contribute.
 */
async function aggregateSellerProducts(
  sellerId: string,
  range: AnalyticsDateRange,
  options: { skip: number; limit: number; categoryLimit: number },
): Promise<SellerProductFacets> {
  const dateCondition = dateRangeCondition(range);
  const orderMatch: Record<string, unknown> = {
    $expr: { $eq: ["$productId", "$$productId"] },
    sellerId: { $in: idVariants(sellerId) },
    status: { $in: PAID_ORDER_STATUS_LIST },
    ...(dateCondition ? { createdAt: dateCondition } : {}),
  };

  const rows = await getDb()
    .collection<ProductDoc>("products")
    .aggregate<SellerProductFacets>([
      { $match: ownerFieldMatch("sellerId", sellerId) },
      {
        $lookup: {
          from: "orders",
          let: { productId: "$_id" },
          pipeline: [
            { $match: orderMatch },
            {
              $group: {
                _id: null,
                paidOrders: { $sum: 1 },
                grossSalesCents: { $sum: "$amountCents" },
                platformCommissionCents: { $sum: "$commissionCents" },
                sellerEarningsCents: { $sum: "$sellerShareCents" },
              },
            },
          ],
          as: "orderStats",
        },
      },
      { $addFields: { stats: { $arrayElemAt: ["$orderStats", 0] } } },
      {
        $addFields: {
          paidOrders: { $ifNull: ["$stats.paidOrders", 0] },
          grossSalesCents: { $ifNull: ["$stats.grossSalesCents", 0] },
          platformCommissionCents: { $ifNull: ["$stats.platformCommissionCents", 0] },
          sellerEarningsCents: { $ifNull: ["$stats.sellerEarningsCents", 0] },
        },
      },
      {
        $lookup: {
          from: "categories",
          localField: "categoryId",
          foreignField: "_id",
          as: "categoryDocs",
        },
      },
      { $addFields: { categoryDoc: { $arrayElemAt: ["$categoryDocs", 0] } } },
      {
        $facet: {
          items: [
            { $sort: { sellerEarningsCents: -1, paidOrders: -1, title: 1, _id: 1 } },
            { $skip: options.skip },
            { $limit: options.limit },
            {
              $project: {
                title: 1,
                slug: 1,
                status: 1,
                priceCents: 1,
                categoryDoc: 1,
                paidOrders: 1,
                grossSalesCents: 1,
                platformCommissionCents: 1,
                sellerEarningsCents: 1,
              },
            },
          ],
          total: [{ $count: "count" }],
          categories: [
            {
              $group: {
                _id: { $ifNull: ["$categoryId", null] },
                paidOrders: { $sum: "$paidOrders" },
                grossSalesCents: { $sum: "$grossSalesCents" },
                platformCommissionCents: { $sum: "$platformCommissionCents" },
                sellerEarningsCents: { $sum: "$sellerEarningsCents" },
              },
            },
            { $match: { paidOrders: { $gt: 0 } } },
            { $sort: { grossSalesCents: -1, paidOrders: -1, _id: 1 } },
            { $limit: options.categoryLimit },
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
          ],
        },
      },
    ])
    .toArray();
  return rows[0] ?? { items: [], total: [], categories: [] };
}

/** GET /api/seller/analytics/overview — own store summary and recent orders. */
export async function getSellerOverview(
  sellerId: string,
  range: AnalyticsDateRange,
): Promise<SellerOverviewResponse> {
  const ordersCol = getDb().collection("orders");
  const sellerOrderMatch = ownerFieldMatch("sellerId", sellerId);

  const [productStatus, orderFacetRows] = await Promise.all([
    getSellerProductStatusCounts(sellerId),
    ordersCol
      .aggregate<OverviewOrderFacets>([
        { $match: withDateRange(sellerOrderMatch, range) },
        {
          $facet: {
            statusCounts: [{ $group: { _id: "$status", count: { $sum: 1 } } }],
            financials: [
              { $match: paidOrderMatch() },
              {
                $group: {
                  _id: null,
                  paidOrders: { $sum: 1 },
                  grossSalesCents: { $sum: "$amountCents" },
                  platformCommissionCents: { $sum: "$commissionCents" },
                  sellerEarningsCents: { $sum: "$sellerShareCents" },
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
  ]);

  const facet: OverviewOrderFacets = orderFacetRows[0] ?? {
    statusCounts: [],
    financials: [],
    recentOrders: [],
  };
  const rawStatusCounts = normalizeStatusCounts(facet.statusCounts);
  const orderCounts = statusCountMap(rawStatusCounts);
  const statusDistribution = buildStatusDistribution(rawStatusCounts, ORDER_STATUSES);

  return {
    generatedAt: new Date().toISOString(),
    range: serializeDateRange(range),
    products: {
      total: productStatus.total,
      approved: productStatus.counts.get("approved") ?? 0,
      pending: productStatus.counts.get("pending") ?? 0,
      rejected: productStatus.counts.get("rejected") ?? 0,
      draft: productStatus.counts.get("draft") ?? 0,
      statusDistribution: productStatus.distribution,
    },
    orders: {
      total: totalStatusCount(rawStatusCounts),
      paid: countPaidLike(rawStatusCounts),
      pending: orderCounts.get("pending") ?? 0,
      failed: orderCounts.get("failed") ?? 0,
      cancelled: orderCounts.get("cancelled") ?? 0,
      expired: orderCounts.get("expired") ?? 0,
      statusDistribution,
      fulfillment: {
        paid: orderCounts.get("paid") ?? 0,
        shipped: orderCounts.get("shipped") ?? 0,
        out_for_delivery: orderCounts.get("out_for_delivery") ?? 0,
        delivered: orderCounts.get("delivered") ?? 0,
      },
    },
    financials: buildMoneySummary(facet.financials[0]),
    recentOrders: (facet.recentOrders ?? []).map(mapSellerOrderRow),
  };
}

/** Paid-like sales series for one seller (also used by CSV exports). */
export async function getSellerSalesSeries(
  sellerId: string,
  range: AnalyticsDateRange,
  interval: AnalyticsInterval,
  limit = MAX_SERIES_POINTS,
): Promise<SalesSeriesPoint[]> {
  const match = withDateRange(
    { ...ownerFieldMatch("sellerId", sellerId), ...paidOrderMatch() },
    range,
  );
  const rows = await getDb()
    .collection("orders")
    .aggregate<Document>(buildSalesSeriesPipeline(match, interval, limit))
    .toArray();
  return mapSalesSeries(rows);
}

/** GET /api/seller/analytics/sales — own paid revenue trend + bounded order log. */
export async function getSellerSales(params: {
  sellerId: string;
  range: AnalyticsDateRange;
  interval: AnalyticsInterval;
  page: number;
  limit: number;
}): Promise<SellerSalesResponse> {
  const col = getDb().collection("orders");
  const sellerOrderMatch = ownerFieldMatch("sellerId", params.sellerId);
  const allMatch = withDateRange(sellerOrderMatch, params.range);
  const paidMatch = withDateRange({ ...sellerOrderMatch, ...paidOrderMatch() }, params.range);
  const skip = (params.page - 1) * params.limit;

  const [summaryRows, seriesRows, salesFacetRows] = await Promise.all([
    col
      .aggregate<RawFinancialRow>([
        { $match: paidMatch },
        {
          $group: {
            _id: null,
            paidOrders: { $sum: 1 },
            grossSalesCents: { $sum: "$amountCents" },
            platformCommissionCents: { $sum: "$commissionCents" },
            sellerEarningsCents: { $sum: "$sellerShareCents" },
          },
        },
      ])
      .toArray(),
    col
      .aggregate<Document>(buildSalesSeriesPipeline(paidMatch, params.interval, MAX_SERIES_POINTS))
      .toArray(),
    col
      .aggregate<{
        statusCounts: Array<{ _id?: unknown; count?: unknown }>;
        orders: RawOrderRow[];
        total: Array<{ count?: unknown }>;
      }>([
        { $match: allMatch },
        {
          $facet: {
            statusCounts: [{ $group: { _id: "$status", count: { $sum: 1 } } }],
            orders: [
              { $sort: { createdAt: -1, _id: -1 } },
              { $skip: skip },
              { $limit: params.limit },
              ...ORDER_PRODUCT_LOOKUP_STAGES,
            ],
            total: [{ $count: "count" }],
          },
        },
      ])
      .toArray(),
  ]);

  const facet = salesFacetRows[0] ?? { statusCounts: [], orders: [], total: [] };
  const rawStatusCounts = normalizeStatusCounts(facet.statusCounts);
  const total = numberValue(facet.total[0]?.count);

  return {
    generatedAt: new Date().toISOString(),
    range: serializeDateRange(params.range),
    interval: params.interval,
    summary: buildMoneySummary(summaryRows[0]),
    series: mapSalesSeries(seriesRows),
    orders: {
      items: (facet.orders ?? []).map(mapSellerOrderRow),
      total,
      page: params.page,
      limit: params.limit,
      totalPages: totalPagesFor(total, params.limit),
    },
    statusDistribution: buildStatusDistribution(rawStatusCounts, ORDER_STATUSES),
  };
}

/** GET /api/seller/analytics/products — own product & category performance. */
export async function getSellerProducts(params: {
  sellerId: string;
  range: AnalyticsDateRange;
  page: number;
  limit: number;
}): Promise<SellerProductsResponse> {
  const skip = (params.page - 1) * params.limit;
  const [productStatus, facets] = await Promise.all([
    getSellerProductStatusCounts(params.sellerId),
    aggregateSellerProducts(params.sellerId, params.range, {
      skip,
      limit: params.limit,
      categoryLimit: 20,
    }),
  ]);
  const total = numberValue(facets.total[0]?.count);

  return {
    generatedAt: new Date().toISOString(),
    range: serializeDateRange(params.range),
    statusSummary: {
      total: productStatus.total,
      approved: productStatus.counts.get("approved") ?? 0,
      pending: productStatus.counts.get("pending") ?? 0,
      rejected: productStatus.counts.get("rejected") ?? 0,
      draft: productStatus.counts.get("draft") ?? 0,
    },
    products: (facets.items ?? []).map(mapSellerProductRow),
    total,
    page: params.page,
    limit: params.limit,
    totalPages: totalPagesFor(total, params.limit),
    categories: (facets.categories ?? []).map(mapSellerCategoryRow),
  };
}

/** Bounded own-order rows for seller CSV exports. */
export async function listSellerExportOrders(
  sellerId: string,
  range: AnalyticsDateRange,
  limit = MAX_EXPORT_ROWS,
): Promise<SellerExportOrderRow[]> {
  const rows = await getDb()
    .collection("orders")
    .aggregate<RawOrderRow>([
      { $match: withDateRange(ownerFieldMatch("sellerId", sellerId), range) },
      { $sort: { createdAt: -1, _id: -1 } },
      { $limit: limit },
      ...ORDER_PRODUCT_LOOKUP_STAGES,
    ])
    .toArray();

  return rows.map((row) => {
    const product = mapOrderProduct(row.product);
    return {
      id: String(row._id),
      createdAt: toIsoString(row.createdAt),
      status: typeof row.status === "string" ? row.status : "unknown",
      productTitle: product?.title ?? "Unavailable product",
      amountCents: numberValue(row.amountCents),
      commissionCents: numberValue(row.commissionCents),
      sellerShareCents: numberValue(row.sellerShareCents),
    };
  });
}

/** Bounded own-product performance rows for seller CSV exports. */
export async function listSellerExportProducts(
  sellerId: string,
  range: AnalyticsDateRange,
  limit = MAX_EXPORT_ROWS,
): Promise<SellerProductPerformanceDto[]> {
  const facets = await aggregateSellerProducts(sellerId, range, {
    skip: 0,
    limit,
    categoryLimit: 1,
  });
  return (facets.items ?? []).map(mapSellerProductRow);
}
