import { Router } from "express";

import {
  exportAdminAnalytics,
  exportBuyerAnalytics,
  exportSellerAnalytics,
  getAdminAnalyticsOverview,
  getAdminAnalyticsProducts,
  getAdminAnalyticsSales,
  getBuyerAnalyticsOverview,
  getSellerAnalyticsOverview,
  getSellerAnalyticsProducts,
  getSellerAnalyticsSales,
} from "../controllers/analytics.controller.js";
import { verifyAdmin, verifyBuyerOnly, verifyNotBlocked, verifySeller } from "../middleware/verify-role.js";
import { verifyToken } from "../middleware/verify-token.js";
import { validate } from "../middleware/validate.js";
import {
  adminAnalyticsExportQuerySchema,
  analyticsProductsQuerySchema,
  analyticsRangeQuerySchema,
  analyticsSalesQuerySchema,
  buyerAnalyticsExportQuerySchema,
  buyerAnalyticsQuerySchema,
  sellerAnalyticsExportQuerySchema,
} from "../schemas/analytics.js";
import { asyncHandler } from "../utils/async-handler.js";

/**
 * Phase 11 analytics routers.
 *
 * Each router applies its own authentication, block, and role gates so it is
 * safe to mount under /api/admin, /api/seller, and /api/buyer independently.
 * All scoping uses req.user.id from the verified session — never a client id.
 */

export const adminAnalyticsRouter = Router();

adminAnalyticsRouter.use(verifyToken);
adminAnalyticsRouter.use(verifyNotBlocked);
adminAnalyticsRouter.use(verifyAdmin);

adminAnalyticsRouter.get(
  "/analytics/overview",
  validate(analyticsRangeQuerySchema, "query"),
  asyncHandler(getAdminAnalyticsOverview),
);
adminAnalyticsRouter.get(
  "/analytics/sales",
  validate(analyticsSalesQuerySchema, "query"),
  asyncHandler(getAdminAnalyticsSales),
);
adminAnalyticsRouter.get(
  "/analytics/products",
  validate(analyticsProductsQuerySchema, "query"),
  asyncHandler(getAdminAnalyticsProducts),
);
adminAnalyticsRouter.get(
  "/analytics/export",
  validate(adminAnalyticsExportQuerySchema, "query"),
  asyncHandler(exportAdminAnalytics),
);

export const sellerAnalyticsRouter = Router();

sellerAnalyticsRouter.use(verifyToken);
sellerAnalyticsRouter.use(verifyNotBlocked);
sellerAnalyticsRouter.use(verifySeller);

sellerAnalyticsRouter.get(
  "/analytics/overview",
  validate(analyticsRangeQuerySchema, "query"),
  asyncHandler(getSellerAnalyticsOverview),
);
sellerAnalyticsRouter.get(
  "/analytics/sales",
  validate(analyticsSalesQuerySchema, "query"),
  asyncHandler(getSellerAnalyticsSales),
);
sellerAnalyticsRouter.get(
  "/analytics/products",
  validate(analyticsProductsQuerySchema, "query"),
  asyncHandler(getSellerAnalyticsProducts),
);
sellerAnalyticsRouter.get(
  "/analytics/export",
  validate(sellerAnalyticsExportQuerySchema, "query"),
  asyncHandler(exportSellerAnalytics),
);

export const buyerAnalyticsRouter = Router();

buyerAnalyticsRouter.use(verifyToken);
buyerAnalyticsRouter.use(verifyNotBlocked);
buyerAnalyticsRouter.use(verifyBuyerOnly);

buyerAnalyticsRouter.get(
  "/analytics/overview",
  validate(buyerAnalyticsQuerySchema, "query"),
  asyncHandler(getBuyerAnalyticsOverview),
);
buyerAnalyticsRouter.get(
  "/analytics/export",
  validate(buyerAnalyticsExportQuerySchema, "query"),
  asyncHandler(exportBuyerAnalytics),
);
