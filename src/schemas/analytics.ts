import { z } from "zod";

/**
 * Phase 11 analytics query validation.
 *
 * All date filters are calendar dates in UTC (YYYY-MM-DD). `from` is inclusive
 * from 00:00:00.000Z and `to` is inclusive through 23:59:59.999Z. Ranges are
 * bounded to keep aggregation buckets and CSV exports within predictable limits.
 */
export const ANALYTICS_DATE_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
export const MAX_ANALYTICS_RANGE_DAYS = 1095;

export function isValidAnalyticsDateKey(value: string): boolean {
  if (!ANALYTICS_DATE_KEY_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return false;
  return parsed.toISOString().slice(0, 10) === value;
}

function dateKeyToDayNumber(value: string): number {
  return Math.floor(Date.parse(`${value}T00:00:00.000Z`) / 86_400_000);
}

function refineDateRange(
  data: { from?: string | undefined; to?: string | undefined },
  ctx: z.RefinementCtx,
): void {
  const fromValid = data.from === undefined || isValidAnalyticsDateKey(data.from);
  const toValid = data.to === undefined || isValidAnalyticsDateKey(data.to);

  if (data.from !== undefined && !fromValid) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["from"],
      message: "from must be a real calendar date in YYYY-MM-DD format",
    });
  }
  if (data.to !== undefined && !toValid) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["to"],
      message: "to must be a real calendar date in YYYY-MM-DD format",
    });
  }
  if (!fromValid || !toValid || data.from === undefined || data.to === undefined) return;

  const fromDay = dateKeyToDayNumber(data.from);
  const toDay = dateKeyToDayNumber(data.to);
  if (fromDay > toDay) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["to"],
      message: "from must be on or before to",
    });
    return;
  }
  if (toDay - fromDay + 1 > MAX_ANALYTICS_RANGE_DAYS) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["to"],
      message: `Date range must not exceed ${MAX_ANALYTICS_RANGE_DAYS} days`,
    });
  }
}

const dateKeyField = z
  .string()
  .trim()
  .regex(ANALYTICS_DATE_KEY_PATTERN, "Use YYYY-MM-DD")
  .optional();

const dateRangeShape = {
  from: dateKeyField,
  to: dateKeyField,
};

const intervalField = z.enum(["day", "week", "month"]);
const pageField = z.coerce.number().int().positive().default(1);
const limitField = z.coerce.number().int().positive().max(50).default(20);

export const analyticsRangeQuerySchema = z
  .object({ ...dateRangeShape })
  .superRefine(refineDateRange);

export const analyticsSalesQuerySchema = z
  .object({
    ...dateRangeShape,
    interval: intervalField.default("day"),
    page: pageField,
    limit: limitField,
  })
  .superRefine(refineDateRange);

export const analyticsProductsQuerySchema = z
  .object({
    ...dateRangeShape,
    page: pageField,
    limit: limitField,
  })
  .superRefine(refineDateRange);

export const buyerAnalyticsQuerySchema = z
  .object({
    ...dateRangeShape,
    interval: intervalField.default("month"),
  })
  .superRefine(refineDateRange);

export const adminAnalyticsExportQuerySchema = z
  .object({
    ...dateRangeShape,
    interval: intervalField.default("day"),
    dataset: z.enum(["sales", "orders", "products", "categories"]).default("sales"),
  })
  .superRefine(refineDateRange);

export const sellerAnalyticsExportQuerySchema = z
  .object({
    ...dateRangeShape,
    interval: intervalField.default("day"),
    dataset: z.enum(["sales", "orders", "products"]).default("sales"),
  })
  .superRefine(refineDateRange);

export const buyerAnalyticsExportQuerySchema = z
  .object({
    ...dateRangeShape,
    interval: intervalField.default("month"),
    dataset: z.enum(["orders", "spending"]).default("orders"),
  })
  .superRefine(refineDateRange);

export type AnalyticsRangeQuery = z.infer<typeof analyticsRangeQuerySchema>;
export type AnalyticsSalesQuery = z.infer<typeof analyticsSalesQuerySchema>;
export type AnalyticsProductsQuery = z.infer<typeof analyticsProductsQuerySchema>;
export type BuyerAnalyticsQuery = z.infer<typeof buyerAnalyticsQuerySchema>;
export type AdminAnalyticsExportQuery = z.infer<typeof adminAnalyticsExportQuerySchema>;
export type SellerAnalyticsExportQuery = z.infer<typeof sellerAnalyticsExportQuerySchema>;
export type BuyerAnalyticsExportQuery = z.infer<typeof buyerAnalyticsExportQuerySchema>;
