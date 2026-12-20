import { ObjectId, type Document } from "mongodb";

/**
 * Financial definitions shared by every Phase 11 analytics surface.
 *
 * Paid-like statuses are the only statuses that represent captured revenue:
 * `paid`, `shipped`, `out_for_delivery`, and `delivered`. Pending, failed,
 * cancelled, and expired orders are never counted as revenue. Commission and
 * seller share come from the persisted order fields written at order creation
 * (10% platform / 90% seller), so totals reconcile to the stored order amounts
 * without re-computing or altering payment logic.
 */
export const PAID_ORDER_STATUSES = [
  "paid",
  "shipped",
  "out_for_delivery",
  "delivered",
] as const;

export const PAID_ORDER_STATUS_LIST: string[] = [...PAID_ORDER_STATUSES];

export const ORDER_STATUSES = [
  "pending",
  "paid",
  "failed",
  "cancelled",
  "expired",
  "shipped",
  "out_for_delivery",
  "delivered",
] as const;

export const PRODUCT_STATUSES = ["draft", "pending", "approved", "rejected"] as const;

export const ANALYTICS_INTERVALS = ["day", "week", "month"] as const;
export type AnalyticsInterval = (typeof ANALYTICS_INTERVALS)[number];

export const MAX_SERIES_POINTS = 2000;
export const MAX_EXPORT_ROWS = 1000;

export interface AnalyticsDateRange {
  from: Date | null;
  to: Date | null;
  fromKey: string | null;
  toKey: string | null;
}

export function parseAnalyticsRange(range: {
  from?: string | undefined;
  to?: string | undefined;
}): AnalyticsDateRange {
  const fromKey = range.from ?? null;
  const toKey = range.to ?? null;
  return {
    from: fromKey ? new Date(`${fromKey}T00:00:00.000Z`) : null,
    to: toKey ? new Date(`${toKey}T23:59:59.999Z`) : null,
    fromKey,
    toKey,
  };
}

export function serializeDateRange(range: AnalyticsDateRange): {
  from: string | null;
  to: string | null;
} {
  return { from: range.fromKey, to: range.toKey };
}

/** Date condition for a range, or null when neither bound is set. */
export function dateRangeCondition(range: AnalyticsDateRange): Record<string, Date> | null {
  const condition: Record<string, Date> = {};
  if (range.from) condition.$gte = range.from;
  if (range.to) condition.$lte = range.to;
  return Object.keys(condition).length > 0 ? condition : null;
}

/** Adds a bounded createdAt condition when a date range is active. */
export function withDateRange(
  match: Record<string, unknown>,
  range: AnalyticsDateRange,
  field = "createdAt",
): Record<string, unknown> {
  const condition = dateRangeCondition(range);
  return condition ? { ...match, [field]: condition } : { ...match };
}

/**
 * User ids are stored as ObjectId in some collections and as hex strings in
 * orders/reviews. Matching both representations of the SAME authenticated id
 * keeps queries consistent across legacy documents without widening scope.
 */
export function idVariants(id: string): Array<string | ObjectId> {
  const variants: Array<string | ObjectId> = [id];
  if (/^[0-9a-fA-F]{24}$/.test(id)) variants.push(new ObjectId(id));
  return variants;
}

export function ownerFieldMatch(field: string, ownerId: string): Record<string, unknown> {
  return { [field]: { $in: idVariants(ownerId) } };
}

export function paidOrderMatch(): Record<string, unknown> {
  return { status: { $in: PAID_ORDER_STATUS_LIST } };
}

export function isPaidOrderStatus(status: string): boolean {
  return (PAID_ORDER_STATUSES as readonly string[]).includes(status);
}

export function intervalDateFormat(interval: AnalyticsInterval): string {
  if (interval === "day") return "%Y-%m-%d";
  if (interval === "week") return "%G-W%V";
  return "%Y-%m";
}

export function toIsoString(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
  }
  return "";
}

export function numberValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export interface MoneySummary {
  currency: "usd";
  grossSalesCents: number;
  platformCommissionCents: number;
  sellerEarningsCents: number;
  paidOrders: number;
  averageOrderValueCents: number;
}

export function buildMoneySummary(
  row:
    | {
        grossSalesCents?: unknown;
        platformCommissionCents?: unknown;
        sellerEarningsCents?: unknown;
        paidOrders?: unknown;
      }
    | null
    | undefined,
): MoneySummary {
  const paidOrders = numberValue(row?.paidOrders);
  const grossSalesCents = numberValue(row?.grossSalesCents);
  return {
    currency: "usd",
    grossSalesCents,
    platformCommissionCents: numberValue(row?.platformCommissionCents),
    sellerEarningsCents: numberValue(row?.sellerEarningsCents),
    paidOrders,
    averageOrderValueCents: paidOrders > 0 ? Math.round(grossSalesCents / paidOrders) : 0,
  };
}

export const EMPTY_MONEY_SUMMARY: MoneySummary = buildMoneySummary(null);

export interface StatusCount {
  status: string;
  count: number;
}

export function normalizeStatusCounts(
  rows: Array<{ _id?: unknown; count?: unknown }>,
): StatusCount[] {
  return rows
    .map((row) => ({
      status: typeof row._id === "string" && row._id.length > 0 ? row._id : "unknown",
      count: numberValue(row.count),
    }))
    .filter((row) => row.count > 0)
    .sort((a, b) => a.status.localeCompare(b.status));
}

export function statusCountMap(rows: StatusCount[]): Map<string, number> {
  return new Map(rows.map((row) => [row.status, row.count]));
}

export function countPaidLike(rows: StatusCount[]): number {
  return rows
    .filter((row) => isPaidOrderStatus(row.status))
    .reduce((sum, row) => sum + row.count, 0);
}

/** Full ordered distribution including zero counts for known statuses. */
export function buildStatusDistribution(
  rows: StatusCount[],
  knownStatuses: readonly string[],
): StatusCount[] {
  const counts = statusCountMap(rows);
  const distribution: StatusCount[] = knownStatuses.map((status) => ({
    status,
    count: counts.get(status) ?? 0,
  }));
  for (const row of rows) {
    if (!knownStatuses.includes(row.status)) distribution.push({ ...row });
  }
  return distribution;
}

export function totalStatusCount(rows: StatusCount[]): number {
  return rows.reduce((sum, row) => sum + row.count, 0);
}

export function totalPagesFor(total: number, limit: number): number {
  if (total <= 0) return 1;
  return Math.ceil(total / limit);
}

export interface SalesSeriesPoint {
  bucket: string;
  grossSalesCents: number;
  platformCommissionCents: number;
  sellerEarningsCents: number;
  paidOrders: number;
}

export function buildSalesSeriesPipeline(
  match: Record<string, unknown>,
  interval: AnalyticsInterval,
  limit: number,
): Document[] {
  return [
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
        grossSalesCents: { $sum: "$amountCents" },
        platformCommissionCents: { $sum: "$commissionCents" },
        sellerEarningsCents: { $sum: "$sellerShareCents" },
        paidOrders: { $sum: 1 },
      },
    },
    { $sort: { _id: 1 } },
    { $limit: limit },
  ];
}

export function mapSalesSeries(rows: Document[]): SalesSeriesPoint[] {
  return rows
    .filter((row) => typeof row._id === "string" && row._id.length > 0)
    .map((row) => ({
      bucket: row._id as string,
      grossSalesCents: numberValue(row.grossSalesCents),
      platformCommissionCents: numberValue(row.platformCommissionCents),
      sellerEarningsCents: numberValue(row.sellerEarningsCents),
      paidOrders: numberValue(row.paidOrders),
    }));
}

export interface OrderProductSummary {
  id: string;
  title: string;
  slug: string | null;
}

export interface RawOrderProductDoc {
  _id?: ObjectId | string;
  title?: unknown;
  slug?: unknown;
}

export function mapOrderProduct(
  product: RawOrderProductDoc | null | undefined,
): OrderProductSummary | null {
  if (!product || product._id === undefined) return null;
  return {
    id: String(product._id),
    title: typeof product.title === "string" && product.title.length > 0 ? product.title : "Untitled product",
    slug: typeof product.slug === "string" && product.slug.length > 0 ? product.slug : null,
  };
}

/** Fields projected from the products collection for order hydration. */
export const ORDER_PRODUCT_LOOKUP_STAGES: Document[] = [
  {
    $lookup: {
      from: "products",
      localField: "productId",
      foreignField: "_id",
      as: "productDocs",
    },
  },
  { $addFields: { product: { $arrayElemAt: ["$productDocs", 0] } } },
  { $project: { productDocs: 0 } },
];
