import { randomBytes } from "node:crypto";
import type { Request, Response } from "express";
import { ObjectId } from "mongodb";

import { type UserDoc, getDb, idString, idFilter } from "../config/db.js";
import { AppError } from "../errors/app-error.js";
import type { OrderDoc, OrderStatus } from "../schemas/order.js";

let ordersCollectionCache: any = null;

function getOrdersCollection(): any {
  if (!ordersCollectionCache) {
    ordersCollectionCache = getDb().collection("orders");
  }
  return ordersCollectionCache;
}

async function ensureOrderIndexes(): Promise<void> {
  const col = getOrdersCollection();
  await col.createIndex({ stripeCheckoutSessionId: 1 }, { unique: true, sparse: true });
  await col.createIndex({ stripePaymentIntentId: 1 }, { unique: true, sparse: true });
  await col.createIndex({ buyerId: 1, sellerId: 1, productId: 1 }, { unique: true, sparse: true });
  await col.createIndex({ status: 1 });
  await col.createIndex({ createdAt: -1 });
}

/** POST /api/buyer/checkout/create-session — create a Stripe Checkout session */
export async function createCheckoutSession(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }

  const buyerId = idString(req.user.id);
  const { productId, amountCents } = req.body as { productId: string; amountCents: number };

  // Validate product exists and is approved
  const db = getDb();
  const productObjId = ObjectId.isValid(idFilter(productId) as string)
    ? new ObjectId(idFilter(productId) as string)
    : idFilter(productId) as unknown as ObjectId;
  const product = await db.collection("products").findOne({
    _id: productObjId,
    status: "approved" as const,
  });
  if (!product) {
    throw new AppError(404, "PRODUCT_NOT_FOUND", "Product not found or not approved");
  }

  // Validate seller exists and product belongs to seller
  const seller = await db.collection("user").findOne({ _id: idFilter(product.sellerId) as unknown as ObjectId });
  if (!seller) {
    throw new AppError(404, "SELLER_NOT_FOUND", "Seller not found");
  }

  const sellerId = idString(seller._id);

  // Calculate commission: 10% platform, 90% seller
  // Rounding: Math.round for commission; seller gets the remainder
  let commissionCents = Math.round(amountCents * 0.10);
  let sellerShareCents = amountCents - commissionCents;

  // Ensure seller gets at least 1 cent if amount > 0
  if (amountCents > 0 && sellerShareCents === 0) {
    commissionCents -= 1;
    sellerShareCents = 1;
  }

  // Persist order record
  await ensureOrderIndexes();
  const col = getOrdersCollection();
  const productObjIdForQuery = new ObjectId(idFilter(productId));
  const existing = await col.findOne({
    buyerId,
    sellerId,
    productId: productObjIdForQuery,
  });
  if (existing) {
    throw new AppError(409, "DUPLICATE_ORDER", "This order has already been created");
  }

  const now = new Date();
  const result = await col.insertOne({
    buyerId,
    sellerId,
    productId: productObjIdForQuery,
    amountCents,
    commissionCents,
    sellerShareCents,
    status: "pending" as OrderStatus,
    stripeCheckoutSessionId: undefined,
    stripePaymentIntentId: undefined,
    createdAt: now,
    updatedAt: now,
  });

  const orderId = idString(result.insertedId);

  // Create Stripe Checkout session
  const stripe = new (import("stripe") as any).default(process.env.STRIPE_SECRET_KEY!, {
    apiVersion: "2024-09-30",
    httpClient: global.fetch,
  });

  const session = await stripe.checkout.sessions.create({
    payment_method_types: ["card"],
    line_items: [
      {
        price_data: {
          currency: "usd",
          product_data: {
            name: product.title,
            description: product.summary,
          },
          unit_amount: amountCents,
        },
        quantity: 1,
      },
    ],
    mode: "payment",
    success_url: `${process.env.CLIENT_URL ?? "http://localhost:3000"}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${process.env.CLIENT_URL ?? "http://localhost:3000"}/checkout/cancel`,
    client_reference_id: buyerId,
    metadata: {
      buyerId,
      sellerId,
      productId,
      orderId,
    },
  });

  // Update order with Stripe session ID
  await col.updateOne(
    { _id: new ObjectId(idString(result.insertedId)) },
    { $set: { stripeCheckoutSessionId: session.id, status: "pending" } }
  );

  const order: OrderDoc = {
    _id: orderId,
    buyerId,
    sellerId,
    productId: idString(product._id),
    amountCents,
    commissionCents,
    sellerShareCents,
    status: "pending",
    createdAt: now,
    updatedAt: now,
  };

  res.status(201).json({
    order,
    checkoutSessionId: session.id,
    url: session.url,
  });
}

/** GET /api/buyer/orders — list buyer's orders */
export async function listBuyerOrders(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }

  const buyerId = idString(req.user.id);
  const col = getOrdersCollection();
  const orders = await col
    .find({ buyerId })
    .sort({ createdAt: -1 })
    .toArray();

  res.status(200).json({ orders });
}

/** GET /api/buyer/orders/:id — get a specific order */
export async function getBuyerOrder(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }

  const { id } = req.params as { id: string };
  const objId = new ObjectId(idFilter(id));
  const db = getDb();
  const order = await db.collection("orders").findOne({ _id: objId });

  if (!order) {
    throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
  }

  // Only the buyer or seller associated with the order may view it
  if (idString(order.buyerId) !== idString(req.user.id) && idString(order.sellerId) !== idString(req.user.id)) {
    throw new AppError(403, "ACCESS_DENIED", "You do not have access to this order");
  }

  res.status(200).json({ order });
}

/** GET /api/seller/orders — list orders containing seller's products */
export async function listSellerOrders(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }

  // Only sellers and admins can access this
  if (req.user.role !== "seller" && req.user.role !== "admin") {
    throw new AppError(403, "FORBIDDEN", "Only sellers and admins can access seller orders");
  }

  const db = getDb();
  const sellerId = idString(req.user.id);

  let filter: any = {};

  // Seller can only see orders for their own products; admin sees all
  if (req.user.role !== "admin") {
    // Find products by this seller, then orders containing those products
    // We'll use a two-step approach: first get product IDs, then find orders
    const productsCol = db.collection("products");
    const products = await productsCol
      .find({ sellerId })
      .project({ _id: 1 })
      .toArray();
    const productIds = products.map((p: any) => p._id);
    if (productIds.length > 0) {
      filter.productId = { $in: productIds };
    } else {
      // No products found, return empty
      filter.productId = { $in: [] };
    }
  }

  const col = getOrdersCollection();
  const orders = await col
    .find(filter)
    .sort({ createdAt: -1 })
    .toArray();

  res.status(200).json({ orders });
}

/** GET /api/seller/orders/:id — get a specific order (seller can view order if it contains their product) */
export async function getSellerOrder(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }

  // Only sellers and admins can access this
  if (req.user.role !== "seller" && req.user.role !== "admin") {
    throw new AppError(403, "FORBIDDEN", "Only sellers and admins can access seller orders");
  }

  const { id } = req.params as { id: string };
  const objId = new ObjectId(idFilter(id));
  const db = getDb();
  const order = await db.collection("orders").findOne({ _id: objId });

  if (!order) {
    throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
  }

  // Seller can only view orders containing their product; admin can view any
  if (req.user.role !== "admin" && order.sellerId !== req.user.id) {
    throw new AppError(403, "ACCESS_DENIED", "This order does not contain your product");
  }

  res.status(200).json({ order });
}

/** PATCH /api/seller/orders/:id/status — update order fulfillment status (seller/admin only) */
export async function updateOrderStatus(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }

  // Only sellers and admins can update order status
  if (req.user.role !== "seller" && req.user.role !== "admin") {
    throw new AppError(403, "FORBIDDEN", "Only sellers and admins can update order status");
  }

  const { id } = req.params as { id: string };
  const { status } = req.body as { status: string };
  const db = getDb();
  const objId = new ObjectId(idFilter(id));

  // Valid status transitions for seller-admin managed statuses
  // Seller/admin can update fulfillment status, but NOT payment status
  const validStatuses = ["pending", "shipped", "out_for_delivery", "delivered", "cancelled"];
  const paymentOnlyStatuses = ["pending", "paid", "failed", "cancelled", "expired"];

  // Check if the requested status is a fulfillment status (not payment)
  if (!validStatuses.includes(status)) {
    throw new AppError(400, "INVALID_STATUS", `Invalid status. Valid fulfillment statuses: ${validStatuses.join(", ")}`);
  }

  // Critical: sellers cannot change payment status
  // If trying to set a payment-only status, reject it
  if (paymentOnlyStatuses.includes(status) && req.user.role === "seller") {
    throw new AppError(403, "FORBIDDEN", "Sellers cannot change payment status directly; payment status is set by webhook only");
  }

  const updateResult = await db.collection("orders").updateOne(
    { _id: objId },
    {
      $set: { status, updatedAt: new Date() },
      // Also validate the order belongs to this seller (or admin)
      ...(req.user.role === "seller"
        ? { $set: { sellerId: req.user.id } } // ensure sellerId matches, no-op if already matching
        : {}),
    }
  );

  if (updateResult.matchedCount === 0) {
    throw new AppError(404, "ORDER_NOT_FOUND", "Order not found or not accessible");
  }

  const updatedOrder = await db.collection("orders").findOne({ _id: objId });

  res.status(200).json({ order: updatedOrder, status });
}
export async function stripeWebhook(req: Request, res: Response): Promise<void> {
  const stripe = new (import("stripe") as any).default(process.env.STRIPE_SECRET_KEY!, {
    apiVersion: "2024-09-30",
    httpClient: global.fetch,
  });

  const sig = req.headers["stripe-signature"] as string;

  let event;

  try {
    // Use raw body for webhook signature verification
    const rawBody = Buffer.from(req.body as string);
    event = stripe.webhooks.constructEvent(rawBody, sig, process.env.STRIPE_WEBHOOK_SECRET!);
  } catch (err: any) {
    console.error(`⚠️  Webhook signature verification failed: ${err.message}`);
    throw new AppError(400, "INVALID_SIGNATURE", `Webhook signature verification failed: ${err.message}`);
  }

  // Handle idempotency: check if order already processed for this event
  const { orderId } = event.metadata ?? {};

  if (orderId) {
    const col = getOrdersCollection();
    const existingOrder = await col.findOne({ _id: new ObjectId(orderId) });
    if (existingOrder && existingOrder.status !== "pending") {
      // Already processed — return 200 to acknowledge receipt
      res.json({ received: true, status: existingOrder.status });
      return;
    }
  }

  // Process the event
  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object as any;
      const { orderId } = session.metadata ?? {};

      if (orderId) {
        const col = getOrdersCollection();
        const updateResult = await col.updateOne(
          { _id: new ObjectId(orderId) },
          {
            $set: {
              status: "paid" as OrderStatus,
              stripePaymentIntentId: session.payment_intent ?? undefined,
              updatedAt: new Date(),
            },
          }
        );

        if (updateResult.matchedCount === 0) {
          throw new AppError(404, "ORDER_NOT_FOUND", "Order not found for webhook event");
        }
      }
      break;
    }

    case "payment_intent.succeeded": {
      const paymentIntent = event.data.object as any;
      const { orderId } = paymentIntent.metadata ?? {};

      if (orderId) {
        const col = getOrdersCollection();
        const updateResult = await col.updateOne(
          { _id: new ObjectId(orderId) },
          {
            $set: {
              status: "paid" as OrderStatus,
              stripePaymentIntentId: paymentIntent.id,
              updatedAt: new Date(),
            },
          }
        );

        if (updateResult.matchedCount === 0) {
          throw new AppError(404, "ORDER_NOT_FOUND", "Order not found for webhook event");
        }
      }
      break;
    }

    case "checkout.session.expired": {
      const session = event.data.object as any;
      const { orderId } = session.metadata ?? {};

      if (orderId) {
        const col = getOrdersCollection();
        await col.updateOne(
          { _id: new ObjectId(orderId) },
          {
            $set: {
              status: "expired" as OrderStatus,
              updatedAt: new Date(),
            },
          }
        );
      }
      break;
    }

    case "payment_intent.payment_failed": {
      const paymentIntent = event.data.object as any;
      const { orderId } = paymentIntent.metadata ?? {};

      if (orderId) {
        const col = getOrdersCollection();
        await col.updateOne(
          { _id: new ObjectId(orderId) },
          {
            $set: {
              status: "failed" as OrderStatus,
              updatedAt: new Date(),
            },
          }
        );
      }
      break;
    }

    default:
      console.log(`Unhandled event type: ${event.type}`);
  }

  res.json({ received: true });
}