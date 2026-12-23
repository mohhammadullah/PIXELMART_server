import { Router } from "express";

import { createCheckoutSession, listBuyerOrders, getBuyerOrder, downloadBuyerOrder, listSellerOrders, getSellerOrder, updateOrderStatus, createOrder } from "../controllers/order.controller.js";
import { verifyToken } from "../middleware/verify-token.js";
import { verifyBuyerOnly, verifyNotBlocked } from "../middleware/verify-role.js";
import { asyncHandler } from "../utils/async-handler.js";

const orderRouter = Router();

/**
 * Buyer workspace order & payment routes.
 * All routes require an authenticated, non-blocked buyer user.
 * Seller and admin routes are defined separately below.
 */

orderRouter.use(verifyToken);
orderRouter.use(verifyNotBlocked);

/** GET /api/buyer/orders — list buyer's orders (buyer only) */
orderRouter.get(
  "/orders",
  verifyBuyerOnly,
  asyncHandler(listBuyerOrders),
);

/** GET /api/buyer/orders/:id — get a specific order (buyer only) */
orderRouter.get(
  "/orders/:id",
  verifyBuyerOnly,
  asyncHandler(getBuyerOrder),
);

/** GET /api/buyer/orders/:id/download - download purchased digital product (buyer only) */
orderRouter.get(
  "/orders/:id/download",
  verifyBuyerOnly,
  asyncHandler(downloadBuyerOrder),
);

/** GET /api/seller/orders — list orders containing seller's products (seller or admin) */
orderRouter.get(
  "/seller/orders",
  asyncHandler(listSellerOrders),
);

/** GET /api/seller/orders/:id — get a specific order (seller can view if it contains their product, admin any) */
orderRouter.get(
  "/seller/orders/:id",
  asyncHandler(getSellerOrder),
);

/** PATCH /api/seller/orders/:id/status — update order fulfillment status (seller or admin) */
orderRouter.patch(
  "/seller/orders/:id/status",
  asyncHandler(updateOrderStatus),
);

/** POST /api/buyer/orders — create an order (buyer only) */
orderRouter.post(
  "/orders",
  verifyBuyerOnly,
  asyncHandler(createOrder),
);

/** POST /api/buyer/checkout/create-session — create Stripe Checkout session (buyer only) */
orderRouter.post(
  "/checkout/create-session",
  verifyBuyerOnly,
  verifyNotBlocked,
  asyncHandler(createCheckoutSession),
);

// The Stripe webhook is mounted separately in app.ts: it must stay outside
// this router's authentication middleware and receive an unparsed raw body.

export { orderRouter };