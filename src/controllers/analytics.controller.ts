import type { Request, Response } from "express";

import { AppError } from "../errors/app-error.js";
import type {
  AdminAnalyticsExportQuery,
  AnalyticsProductsQuery,
  AnalyticsRangeQuery,
  AnalyticsSalesQuery,
  BuyerAnalyticsExportQuery,
  BuyerAnalyticsQuery,
  SellerAnalyticsExportQuery,
} from "../schemas/analytics.js";
import {
  getAdminOverview,
  getAdminProducts,
  getAdminSales,
  getAdminSalesSeries,
  listAdminExportCategories,
  listAdminExportOrders,
  listAdminExportProducts,
} from "../services/analytics/admin.service.js";
import {
  getBuyerOverview,
  getBuyerSpendingSeries,
  listBuyerExportOrders,
} from "../services/analytics/buyer.service.js";
import { analyticsCache, analyticsCacheKey } from "../services/analytics/cache.js";
import {
  buildExportFilename,
  centsToCsvAmount,
  sendCsv,
  toCsv,
} from "../services/analytics/csv.js";
import {
  getSellerOverview,
  getSellerProducts,
  getSellerSales,
  getSellerSalesSeries,
  listSellerExportOrders,
  listSellerExportProducts,
} from "../services/analytics/seller.service.js";
import {
  MAX_EXPORT_ROWS,
  parseAnalyticsRange,
  type AnalyticsInterval,
} from "../services/analytics/shared.js";

function requireUser(req: Request) {
  if (!req.user) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }
  return req.user;
}

async function cached<T>(key: string, compute: () => Promise<T>): Promise<T> {
  const hit = analyticsCache.get<T>(key);
  if (hit !== null) return hit;
  const value = await compute();
  analyticsCache.set(key, value);
  return value;
}

function sendJson(res: Response, payload: unknown): void {
  res.setHeader("Cache-Control", "no-store");
  res.status(200).json(payload);
}

function rangeKey(fromKey: string | null, toKey: string | null): { from: string; to: string } {
  return { from: fromKey ?? "", to: toKey ?? "" };
}

function salesExportTable(series: Array<{
  bucket: string;
  grossSalesCents: number;
  platformCommissionCents: number;
  sellerEarningsCents: number;
  paidOrders: number;
}>): { headers: string[]; rows: unknown[][] } {
  return {
    headers: [
      "Bucket (UTC)",
      "Gross Sales (USD)",
      "Platform Commission (USD)",
      "Seller Earnings (USD)",
      "Paid Orders",
    ],
    rows: series.map((point) => [
      point.bucket,
      centsToCsvAmount(point.grossSalesCents),
      centsToCsvAmount(point.platformCommissionCents),
      centsToCsvAmount(point.sellerEarningsCents),
      point.paidOrders,
    ]),
  };
}

/* -------------------------------------------------------------------------- */
/* Admin analytics                                                            */
/* -------------------------------------------------------------------------- */

/** GET /api/admin/analytics/overview */
export async function getAdminAnalyticsOverview(req: Request, res: Response): Promise<void> {
  requireUser(req);
  const query = req.validatedQuery as unknown as AnalyticsRangeQuery;
  const range = parseAnalyticsRange(query);
  const data = await cached(
    analyticsCacheKey("admin", "global", "overview", rangeKey(range.fromKey, range.toKey)),
    () => getAdminOverview(range),
  );
  sendJson(res, data);
}

/** GET /api/admin/analytics/sales */
export async function getAdminAnalyticsSales(req: Request, res: Response): Promise<void> {
  requireUser(req);
  const query = req.validatedQuery as unknown as AnalyticsSalesQuery;
  const range = parseAnalyticsRange(query);
  const data = await cached(
    analyticsCacheKey("admin", "global", "sales", {
      ...rangeKey(range.fromKey, range.toKey),
      interval: query.interval,
      page: query.page,
      limit: query.limit,
    }),
    () =>
      getAdminSales({
        range,
        interval: query.interval,
        page: query.page,
        limit: query.limit,
      }),
  );
  sendJson(res, data);
}

/** GET /api/admin/analytics/products */
export async function getAdminAnalyticsProducts(req: Request, res: Response): Promise<void> {
  requireUser(req);
  const query = req.validatedQuery as unknown as AnalyticsProductsQuery;
  const range = parseAnalyticsRange(query);
  const data = await cached(
    analyticsCacheKey("admin", "global", "products", {
      ...rangeKey(range.fromKey, range.toKey),
      page: query.page,
      limit: query.limit,
    }),
    () =>
      getAdminProducts({
        range,
        page: query.page,
        limit: query.limit,
      }),
  );
  sendJson(res, data);
}

/** GET /api/admin/analytics/export?dataset=sales|orders|products|categories */
export async function exportAdminAnalytics(req: Request, res: Response): Promise<void> {
  requireUser(req);
  const query = req.validatedQuery as unknown as AdminAnalyticsExportQuery;
  const range = parseAnalyticsRange(query);

  let filenamePrefix: string;
  let headers: string[];
  let rows: unknown[][];

  if (query.dataset === "sales") {
    filenamePrefix = "admin-sales";
    const table = salesExportTable(await getAdminSalesSeries(range, query.interval));
    headers = table.headers;
    rows = table.rows;
  } else if (query.dataset === "orders") {
    filenamePrefix = "admin-orders";
    headers = [
      "Order ID",
      "Created At (UTC)",
      "Status",
      "Product",
      "Category",
      "Amount (USD)",
      "Platform Commission (USD)",
      "Seller Earnings (USD)",
    ];
    rows = (await listAdminExportOrders(range)).map((order) => [
      order.id,
      order.createdAt,
      order.status,
      order.productTitle,
      order.categoryName,
      centsToCsvAmount(order.amountCents),
      centsToCsvAmount(order.commissionCents),
      centsToCsvAmount(order.sellerShareCents),
    ]);
  } else if (query.dataset === "products") {
    filenamePrefix = "admin-products";
    headers = [
      "Product ID",
      "Title",
      "Slug",
      "Status",
      "Category",
      "Paid Orders",
      "Gross Sales (USD)",
      "Platform Commission (USD)",
      "Seller Earnings (USD)",
    ];
    rows = (await listAdminExportProducts(range)).map((product) => [
      product.productId,
      product.title,
      product.slug ?? "",
      product.status ?? "",
      product.category?.name ?? "Uncategorized",
      product.paidOrders,
      centsToCsvAmount(product.grossSalesCents),
      centsToCsvAmount(product.platformCommissionCents),
      centsToCsvAmount(product.sellerEarningsCents),
    ]);
  } else {
    filenamePrefix = "admin-categories";
    headers = [
      "Category ID",
      "Category",
      "Slug",
      "Paid Orders",
      "Gross Sales (USD)",
      "Platform Commission (USD)",
      "Seller Earnings (USD)",
    ];
    rows = (await listAdminExportCategories(range)).map((category) => [
      category.categoryId ?? "",
      category.name,
      category.slug ?? "",
      category.paidOrders,
      centsToCsvAmount(category.grossSalesCents),
      centsToCsvAmount(category.platformCommissionCents),
      centsToCsvAmount(category.sellerEarningsCents),
    ]);
  }

  sendCsv(res, {
    filename: buildExportFilename(filenamePrefix, range),
    csv: toCsv(headers, rows),
    rowCount: rows.length,
    rowLimit: MAX_EXPORT_ROWS,
  });
}

/* -------------------------------------------------------------------------- */
/* Seller analytics (strictly scoped to the authenticated seller's own id)     */
/* -------------------------------------------------------------------------- */

/** GET /api/seller/analytics/overview */
export async function getSellerAnalyticsOverview(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const sellerId = user.id;
  const query = req.validatedQuery as unknown as AnalyticsRangeQuery;
  const range = parseAnalyticsRange(query);
  const data = await cached(
    analyticsCacheKey("seller", sellerId, "overview", rangeKey(range.fromKey, range.toKey)),
    () => getSellerOverview(sellerId, range),
  );
  sendJson(res, data);
}

/** GET /api/seller/analytics/sales */
export async function getSellerAnalyticsSales(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const sellerId = user.id;
  const query = req.validatedQuery as unknown as AnalyticsSalesQuery;
  const range = parseAnalyticsRange(query);
  const data = await cached(
    analyticsCacheKey("seller", sellerId, "sales", {
      ...rangeKey(range.fromKey, range.toKey),
      interval: query.interval,
      page: query.page,
      limit: query.limit,
    }),
    () =>
      getSellerSales({
        sellerId,
        range,
        interval: query.interval,
        page: query.page,
        limit: query.limit,
      }),
  );
  sendJson(res, data);
}

/** GET /api/seller/analytics/products */
export async function getSellerAnalyticsProducts(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const sellerId = user.id;
  const query = req.validatedQuery as unknown as AnalyticsProductsQuery;
  const range = parseAnalyticsRange(query);
  const data = await cached(
    analyticsCacheKey("seller", sellerId, "products", {
      ...rangeKey(range.fromKey, range.toKey),
      page: query.page,
      limit: query.limit,
    }),
    () =>
      getSellerProducts({
        sellerId,
        range,
        page: query.page,
        limit: query.limit,
      }),
  );
  sendJson(res, data);
}

/** GET /api/seller/analytics/export?dataset=sales|orders|products */
export async function exportSellerAnalytics(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const sellerId = user.id;
  const query = req.validatedQuery as unknown as SellerAnalyticsExportQuery;
  const range = parseAnalyticsRange(query);

  let filenamePrefix: string;
  let headers: string[];
  let rows: unknown[][];

  if (query.dataset === "sales") {
    filenamePrefix = "seller-sales";
    const table = salesExportTable(await getSellerSalesSeries(sellerId, range, query.interval));
    headers = table.headers;
    rows = table.rows;
  } else if (query.dataset === "orders") {
    filenamePrefix = "seller-orders";
    headers = [
      "Order ID",
      "Created At (UTC)",
      "Status",
      "Product",
      "Order Amount (USD)",
      "Platform Commission (USD)",
      "Seller Earnings (USD)",
    ];
    rows = (await listSellerExportOrders(sellerId, range)).map((order) => [
      order.id,
      order.createdAt,
      order.status,
      order.productTitle,
      centsToCsvAmount(order.amountCents),
      centsToCsvAmount(order.commissionCents),
      centsToCsvAmount(order.sellerShareCents),
    ]);
  } else {
    filenamePrefix = "seller-products";
    headers = [
      "Product ID",
      "Title",
      "Slug",
      "Status",
      "Price (USD)",
      "Category",
      "Paid Orders",
      "Gross Sales (USD)",
      "Platform Commission (USD)",
      "Seller Earnings (USD)",
    ];
    rows = (await listSellerExportProducts(sellerId, range)).map((product) => [
      product.productId,
      product.title,
      product.slug ?? "",
      product.status ?? "",
      centsToCsvAmount(product.priceCents),
      product.category?.name ?? "Uncategorized",
      product.paidOrders,
      centsToCsvAmount(product.grossSalesCents),
      centsToCsvAmount(product.platformCommissionCents),
      centsToCsvAmount(product.sellerEarningsCents),
    ]);
  }

  sendCsv(res, {
    filename: buildExportFilename(filenamePrefix, range),
    csv: toCsv(headers, rows),
    rowCount: rows.length,
    rowLimit: MAX_EXPORT_ROWS,
  });
}

/* -------------------------------------------------------------------------- */
/* Buyer insights (strictly scoped to the authenticated buyer's own id)        */
/* -------------------------------------------------------------------------- */

/** GET /api/buyer/analytics/overview */
export async function getBuyerAnalyticsOverview(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const buyerId = user.id;
  const query = req.validatedQuery as unknown as BuyerAnalyticsQuery;
  const range = parseAnalyticsRange(query);
  const interval: AnalyticsInterval = query.interval;
  const data = await cached(
    analyticsCacheKey("buyer", buyerId, "overview", {
      ...rangeKey(range.fromKey, range.toKey),
      interval,
    }),
    () => getBuyerOverview({ buyerId, range, interval }),
  );
  sendJson(res, data);
}

/** GET /api/buyer/analytics/export?dataset=orders|spending */
export async function exportBuyerAnalytics(req: Request, res: Response): Promise<void> {
  const user = requireUser(req);
  const buyerId = user.id;
  const query = req.validatedQuery as unknown as BuyerAnalyticsExportQuery;
  const range = parseAnalyticsRange(query);

  let filenamePrefix: string;
  let headers: string[];
  let rows: unknown[][];

  if (query.dataset === "spending") {
    filenamePrefix = "buyer-spending";
    headers = ["Bucket (UTC)", "Spending (USD)", "Paid Purchases"];
    rows = (await getBuyerSpendingSeries(buyerId, range, query.interval)).map((point) => [
      point.bucket,
      centsToCsvAmount(point.spendingCents),
      point.paidOrders,
    ]);
  } else {
    filenamePrefix = "buyer-orders";
    headers = [
      "Order ID",
      "Created At (UTC)",
      "Status",
      "Product",
      "Amount (USD)",
      "Counted As Spending",
    ];
    rows = (await listBuyerExportOrders(buyerId, range)).map((order) => [
      order.id,
      order.createdAt,
      order.status,
      order.productTitle,
      centsToCsvAmount(order.amountCents),
      order.countsAsSpending ? "yes" : "no",
    ]);
  }

  sendCsv(res, {
    filename: buildExportFilename(filenamePrefix, range),
    csv: toCsv(headers, rows),
    rowCount: rows.length,
    rowLimit: MAX_EXPORT_ROWS,
  });
}
