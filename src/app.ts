import express, { type Express } from "express";
import { toNodeHandler } from "better-auth/node";

import { getAuth } from "./config/auth.js";
import { logger } from "./config/logger.js";
import { sessionToken } from "./controllers/auth.controller.js";
import { stripeWebhook } from "./controllers/order.controller.js";
import { errorHandler, notFoundHandler } from "./middleware/error-handler.js";
import { requestContext } from "./middleware/request-context.js";
import { requestLogger } from "./middleware/request-logger.js";
import { apiRateLimit, corsPolicy, securityHeaders } from "./middleware/security.js";
import { adminRouter } from "./routes/admin.routes.js";
import { adminProductsRouter } from "./routes/admin-products.routes.js";
import { buyerRouter } from "./routes/buyer.routes.js";
import { healthRouter } from "./routes/health.routes.js";
import { protectedRouter } from "./routes/protected.routes.js";
import { publicCatalogRouter } from "./routes/public-catalog.routes.js";
import { sellerApplicationsRouter, adminSellerApplicationsRouter } from "./routes/seller-applications.routes.js";
import { sellerProductsRouter } from "./routes/seller-products.routes.js";
import { orderRouter } from "./routes/order.routes.js";
import { recommendationRouter } from "./routes/recommendation.routes.js";
import { assistantRouter } from "./routes/assistant.routes.js";
import { reviewRouter } from "./routes/review.routes.js";
import {
  adminAnalyticsRouter,
  buyerAnalyticsRouter,
  sellerAnalyticsRouter,
} from "./routes/analytics.routes.js";
import { asyncHandler } from "./utils/async-handler.js";

export function createApp(): Express {
  const app = express();

  app.disable("x-powered-by");
  app.set("trust proxy", 1);

  app.use(requestContext);
  app.use(securityHeaders);
  app.use(corsPolicy);

  // Stripe calls this endpoint without a PixelMart session, and signature
  // verification needs the exact raw bytes. Mount it before express.json()
  // and before the authenticated order router.
  app.post(
    "/api/buyer/webhook/stripe",
    express.raw({ type: "application/json" }),
    asyncHandler(stripeWebhook),
  );

  // Mounted before the Better Auth catch-all and before express.json().
  app.get("/api/auth/session-token", asyncHandler(sessionToken));
  app.all("/api/auth/*path", toNodeHandler(getAuth()));

  app.use(express.json({ limit: "1mb" }));
  app.use(apiRateLimit);
  app.use(requestLogger);

  app.get("/", (_req, res) => {
    res.status(200).json({
      service: "pixelmart-api",
      phase: 5,
      documentation: "/health",
    });
  });

  app.use("/health", healthRouter);
  app.use("/api", publicCatalogRouter);
  app.use("/api/recommendations", recommendationRouter);
  app.use("/api/assistant", assistantRouter);
  app.use("/api", protectedRouter);
  app.use("/api", sellerApplicationsRouter);
  app.use("/api/buyer", buyerRouter);
  app.use("/api/seller", sellerProductsRouter);
  app.use("/api/buyer", orderRouter);
  app.use("/api/buyer", reviewRouter);
  app.use("/api/admin", adminRouter);
  app.use("/api/admin", adminSellerApplicationsRouter);
  app.use("/api/admin", adminProductsRouter);
  app.use("/api/admin", adminAnalyticsRouter);
  app.use("/api/seller", sellerAnalyticsRouter);
  app.use("/api/buyer", buyerAnalyticsRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  logger.debug("express app created");
  return app;
}
