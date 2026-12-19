import { Router } from "express";
import { z } from "zod";

import { createCheckoutSession, listBuyerOrders, getBuyerOrder, stripeWebhook } from "../controllers/order.controller.js";
import { verifyToken } from "../middleware/verify-token.js";
import { verifyBuyerOnly } from "../middleware/verify-role.js";
import { verifyNotBlocked } from "../middleware/verify-role.js";
import { rawBodyGuard } from "../middleware/security.js";
import { asyncHandler } from "../utils/async-handler.js";

import { orderCreateSchema } from "../schemas/order.js";

const orderRouter = Router();

/**
 * Buyer workspace order & payment routes.
 * All routes require an authenticated, non-blocked buyer user.
 */

orderRouter.use(verifyToken);
orderRouter.use(verifyNotBlocked);
orderRouter.use(verifyBuyerOnly);

/** POST /api/buyer/checkout/create-session — create Stripe Checkout session */
orderRouter.post(
  "/checkout/create-session",
  verifyBuyerOnly,
  verifyNotBlocked,
  asyncHandler(createCheckoutSession),
);

/** GET /api/buyer/orders — list buyer's orders */
orderRouter.get(
  "/orders",
  asyncHandler(listBuyerOrders),
);

/** GET /api/buyer/orders/:id — get a specific order */
orderRouter.get(
  "/orders/:id",
  asyncHandler(getBuyerOrder),
);

/** POST /api/buyer/webhook/stripe — Stripe webhook endpoint */
orderRouter.post(
  "/webhook/stripe",
  rawBodyGuard,
  asyncHandler(stripeWebhook),
);

export { orderRouter };