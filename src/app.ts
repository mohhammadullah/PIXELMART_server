import express, { type Express } from "express";

import { logger } from "./config/logger.js";
import { errorHandler, notFoundHandler } from "./middleware/error-handler.js";
import { requestContext } from "./middleware/request-context.js";
import { requestLogger } from "./middleware/request-logger.js";
import { apiRateLimit, corsPolicy, securityHeaders } from "./middleware/security.js";
import { healthRouter } from "./routes/health.routes.js";

export function createApp(): Express {
  const app = express();

  app.disable("x-powered-by");
  app.set("trust proxy", 1);

  app.use(requestContext);
  app.use(securityHeaders);
  app.use(corsPolicy);
  app.use(express.json({ limit: "1mb" }));
  app.use(apiRateLimit);
  app.use(requestLogger);

  app.get("/", (_req, res) => {
    res.status(200).json({
      service: "pixelmart-api",
      phase: 1,
      documentation: "/health",
    });
  });

  app.use("/health", healthRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  logger.debug("express app created");
  return app;
}
