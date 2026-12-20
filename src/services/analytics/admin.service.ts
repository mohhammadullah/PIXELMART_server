import { ObjectId, type Document } from "mongodb";

import { getDb, type UserDoc } from "../../config/db.js";
import type { CategoryDoc, ProductDoc } from "../../types/product.js";
import {
  MAX_EXPORT_ROWS,
  MAX_SERIES_POINTS,
  ORDER_PRODUCT_LOOKUP_STAGES,
  ORDER_STATUSES,
  PRODUCT_STATUSES,
  buildMoneySummary,
  buildSalesSeriesPipeline,
  buildStatusDistribution,
  countPaidLike,
  mapOrderProduct,
  mapSalesSeries,
  normalizeStatusCounts,
  numberValue,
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

export interface AdminOrderDto {
  id: string;
  status: string;
  amountCents: number;
  commissionCents: number;
  sellerShareCents: number;
  createdAt: string;
  product: OrderProductSummary | null;
}

export interface AdminOverviewResponse {
  generatedAt: string;
  range: { from: string | null; to: string | null };
  users: {
    total: number;
    buyers: number;
    sellers: number;
    admins: number;
    active: number;
    blocked: number;
  };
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
  };
  financials: MoneySummary;
  recentOrders: AdminOrderDto[];
}

export interface AdminSalesResponse {
  generatedAt: string;
  range: { from: string | null; to: string | null };
  interval: AnalyticsInterval;
  summary: MoneySummary;
  series: SalesSeriesPoint[];
  orders: {
    items: AdminOrderDto[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
  statusDistribution: StatusCount[];
}

export interface AdminProductPerformanceDto {
  productId: string;
  title: string;
  slug: string | null;
  status: string | null;
  category: { id: string; name: string; slug: string } | null;
  paidOrders: number;
  grossSalesCents: number;
  platformCommissionCents: number;
  sellerEarningsCents: number;
}

export interface AdminCategoryPerformanceDto {
  categoryId: string | null;
  name: string;
  slug: string | null;
  paidOrders: number;
  grossSalesCents: number;
  platformCommissionCents: number;
  sellerEarningsCents: number;
}

export interface AdminProductsResponse {
  generatedAt: string;
  range: { from: string | null; to: string | null };
  products: AdminProductPerformanceDto[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  categories: AdminCategoryPerformanceDto[];
}

export interface AdminExportOrderRow {
  id: string;
  createdAt: string;
  status: string;
  productTitle: string;
  categoryName: string;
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

interface RawAdminProductRow {
  _id: ObjectId | string;
  paidOrders?: unknown;
  grossSalesCents?: unknown;
  platformCommissionCents?: unknown;
  sellerEarningsCents?: unknown;
  product?: { title?: unknown; slug?: unknown; status?: unknown } | null;
  categoryDoc?: CategoryDoc | null;
}

interface RawAdminCategoryRow {
  _id?: ObjectId | string | null;
  paidOrders?: unknown;
  grossSalesCents?: unknown;
  platformCommissionCents?: unknown;
  sellerEarningsCents?: unknown;
  categoryDoc?: CategoryDoc | null;
}

interface AdminProductFacets {
  items: RawAdminProductRow[];
  total: Array<{ count?: unknown }>;
  categories: RawAdminCategoryRow[];
}

function mapAdminOrderRow(row: RawOrderRow): AdminOrderDto {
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

function mapAdminProductRow(row: RawAdminProductRow): AdminProductPerformanceDto {
  const product = row.product;
  const category = row.categoryDoc;
  return {
    productId: String(row._id),
    title:
      typeof product?.title === "string" && product.title.length > 0
        ? product.title
        : "Unavailable product",
    slug: typeof product?.slug === "string" ? product.slug : null,
    status: typeof product?.status === "string" ? product.status : null,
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

function mapAdminCategoryRow(row: RawAdminCategoryRow): AdminCategoryPerformanceDto {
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

/** GET /api/admin/analytics/overview — real marketplace-wide metrics. */
export async function getAdminOverview(range: AnalyticsDateRange): Promise<AdminOverviewResponse> {
  const db = getDb();
  const ordersCol = db.collection("orders");

  const [userRows, productRows, orderFacetRows] = await Promise.all([
    db
      .collection<UserDoc>("user")
      .aggregate<{ _id: { role?: unknown; status?: unknown }; count?: unknown }>([
        { $group: { _id: { role: "$role", status: "$status" }, count: { $sum: 1 } } },
      ])
      .toArray(),
    db
      .collection<ProductDoc>("products")
      .aggregate<{ _id?: unknown; count?: unknown }>([
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ])
      .toArray(),
    ordersCol
      .aggregate<OverviewOrderFacets>([
        { $match: withDateRange({}, range) },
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

  let totalUsers = 0;
  let buyers = 0;
  let sellers = 0;
  let admins = 0;
  let active = 0;
  let blocked = 0;
  for (const row of userRows) {
    const count = numberValue(row.count);
    totalUsers += count;
    const role = typeof row._id?.role === "string" ? row._id.role : "";
    if (role === "buyer") buyers += count;
    else if (role === "seller") sellers += count;
    else if (role === "admin") admins += count;
    const status = typeof row._id?.status === "string" ? row._id.status : "";
    if (status === "active") active += count;
    else if (status === "blocked") blocked += count;
  }

  const productCounts = statusCountMap(normalizeStatusCounts(productRows));
  const productDistribution: StatusCount[] = PRODUCT_STATUSES.map((status) => ({
    status,
    count: productCounts.get(status) ?? 0,
  }));
  const totalProducts = productDistribution.reduce((sum, row) => sum + row.count, 0);

  const facet: OverviewOrderFacets = orderFacetRows[0] ?? {
    statusCounts: [],
    financials: [],
    recentOrders: [],
  };
  const orderStatusCounts = normalizeStatusCounts(facet.statusCounts);
  const orderCounts = statusCountMap(orderStatusCounts);
  const orderDistribution = buildStatusDistribution(orderStatusCounts, ORDER_STATUSES);

  return {
    generatedAt: new Date().toISOString(),
    range: serializeDateRange(range),
    users: { total: totalUsers, buyers, sellers, admins, active, blocked },
    products: {
      total: totalProducts,
      approved: productCounts.get("approved") ?? 0,
      pending: productCounts.get("pending") ?? 0,
      rejected: productCounts.get("rejected") ?? 0,
      draft: productCounts.get("draft") ?? 0,
      statusDistribution: productDistribution,
    },
    orders: {
      total: totalStatusCount(orderStatusCounts),
      paid: countPaidLike(orderStatusCounts),
      pending: orderCounts.get("pending") ?? 0,
      failed: orderCounts.get("failed") ?? 0,
      cancelled: orderCounts.get("cancelled") ?? 0,
      expired: orderCounts.get("expired") ?? 0,
      statusDistribution: orderDistribution,
    },
    financials: buildMoneySummary(facet.financials[0]),
    recentOrders: (facet.recentOrders ?? []).map(mapAdminOrderRow),
  };
}

/** Paid-like sales series for the admin export and sales endpoint. */
export async function getAdminSalesSeries(
  range: AnalyticsDateRange,
  interval: AnalyticsInterval,
  limit = MAX_SERIES_POINTS,
): Promise<SalesSeriesPoint[]> {
  const rows = await getDb()
    .collection("orders")
    .aggregate<Document>(
      buildSalesSeriesPipeline(withDateRange(paidOrderMatch(), range), interval, limit),
    )
    .toArray();
  return mapSalesSeries(rows);
}

/** GET /api/admin/analytics/sales — paid revenue summary, trend series, bounded order log. */
export async function getAdminSales(params: {
  range: AnalyticsDateRange;
  interval: AnalyticsInterval;
  page: number;
  limit: number;
}): Promise<AdminSalesResponse> {
  const col = getDb().collection("orders");
  const allMatch = withDateRange({}, params.range);
  const paidMatch = withDateRange(paidOrderMatch(), params.range);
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
      items: (facet.orders ?? []).map(mapAdminOrderRow),
      total,
      page: params.page,
      limit: params.limit,
      totalPages: totalPagesFor(total, params.limit),
    },
    statusDistribution: buildStatusDistribution(rawStatusCounts, ORDER_STATUSES),
  };
}

async function aggregateAdminProductAnalytics(
  range: AnalyticsDateRange,
  options: { skip: number; limit: number; categoryLimit: number },
): Promise<AdminProductFacets> {
  const rows = await getDb()
    .collection("orders")
    .aggregate<AdminProductFacets>([
      { $match: withDateRange(paidOrderMatch(), range) },
      {
        $group: {
          _id: "$productId",
          paidOrders: { $sum: 1 },
          grossSalesCents: { $sum: "$amountCents" },
          platformCommissionCents: { $sum: "$commissionCents" },
          sellerEarningsCents: { $sum: "$sellerShareCents" },
        },
      },
      { $lookup: { from: "products", localField: "_id", foreignField: "_id", as: "productDocs" } },
      { $addFields: { product: { $arrayElemAt: ["$productDocs", 0] } } },
      { $addFields: { categoryKey: { $ifNull: ["$product.categoryId", null] } } },
      {
        $facet: {
          items: [
            { $sort: { grossSalesCents: -1, paidOrders: -1, _id: 1 } },
            { $skip: options.skip },
            { $limit: options.limit },
            {
              $lookup: {
                from: "categories",
                localField: "product.categoryId",
                foreignField: "_id",
                as: "categoryDocs",
              },
            },
            { $addFields: { categoryDoc: { $arrayElemAt: ["$categoryDocs", 0] } } },
            { $project: { productDocs: 0, categoryDocs: 0 } },
          ],
          total: [{ $count: "count" }],
          categories: [
            {
              $group: {
                _id: "$categoryKey",
                paidOrders: { $sum: "$paidOrders" },
                grossSalesCents: { $sum: "$grossSalesCents" },
                platformCommissionCents: { $sum: "$platformCommissionCents" },
                sellerEarningsCents: { $sum: "$sellerEarningsCents" },
              },
            },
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

/** GET /api/admin/analytics/products — best-selling products and category performance. */
export async function getAdminProducts(params: {
  range: AnalyticsDateRange;
  page: number;
  limit: number;
}): Promise<AdminProductsResponse> {
  const skip = (params.page - 1) * params.limit;
  const facet = await aggregateAdminProductAnalytics(params.range, {
    skip,
    limit: params.limit,
    categoryLimit: 20,
  });
  const total = numberValue(facet.total[0]?.count);

  return {
    generatedAt: new Date().toISOString(),
    range: serializeDateRange(params.range),
    products: (facet.items ?? []).map(mapAdminProductRow),
    total,
    page: params.page,
    limit: params.limit,
    totalPages: totalPagesFor(total, params.limit),
    categories: (facet.categories ?? []).map(mapAdminCategoryRow),
  };
}

/** Bounded rows for admin orders CSV. Never projects buyer PII or Stripe ids. */
export async function listAdminExportOrders(
  range: AnalyticsDateRange,
  limit = MAX_EXPORT_ROWS,
): Promise<AdminExportOrderRow[]> {
  const rows = await getDb()
    .collection("orders")
    .aggregate<RawOrderRow & { category?: { name?: unknown } | null }>([
      { $match: withDateRange({}, range) },
      { $sort: { createdAt: -1, _id: -1 } },
      { $limit: limit },
      ...ORDER_PRODUCT_LOOKUP_STAGES,
      {
        $lookup: {
          from: "categories",
          localField: "product.categoryId",
          foreignField: "_id",
          as: "categoryDocs",
        },
      },
      { $addFields: { category: { $arrayElemAt: ["$categoryDocs", 0] } } },
      { $project: { categoryDocs: 0 } },
    ])
    .toArray();

  return rows.map((row) => {
    const product = mapOrderProduct(row.product);
    return {
      id: String(row._id),
      createdAt: toIsoString(row.createdAt),
      status: typeof row.status === "string" ? row.status : "unknown",
      productTitle: product?.title ?? "Unavailable product",
      categoryName:
        typeof row.category?.name === "string" && row.category.name.length > 0
          ? row.category.name
          : "Uncategorized",
      amountCents: numberValue(row.amountCents),
      commissionCents: numberValue(row.commissionCents),
      sellerShareCents: numberValue(row.sellerShareCents),
    };
  });
}

/** Bounded product performance rows for admin products CSV. */
export async function listAdminExportProducts(
  range: AnalyticsDateRange,
  limit = MAX_EXPORT_ROWS,
): Promise<AdminProductPerformanceDto[]> {
  const facet = await aggregateAdminProductAnalytics(range, {
    skip: 0,
    limit,
    categoryLimit: 1,
  });
  return (facet.items ?? []).map(mapAdminProductRow);
}

/** Bounded category performance rows for admin categories CSV. */
export async function listAdminExportCategories(
  range: AnalyticsDateRange,
  limit = MAX_EXPORT_ROWS,
): Promise<AdminCategoryPerformanceDto[]> {
  const facet = await aggregateAdminProductAnalytics(range, {
    skip: 0,
    limit: 1,
    categoryLimit: limit,
  });
  return (facet.categories ?? []).map(mapAdminCategoryRow);
}
