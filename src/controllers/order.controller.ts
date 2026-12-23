import type { Request, Response } from "express";
import { ObjectId, type Collection, type Filter } from "mongodb";
import Stripe from "stripe";

import { getDb, idString, idFilter } from "../config/db.js";
import { AppError } from "../errors/app-error.js";
import type { OrderDoc, OrderStatus } from "../schemas/order.js";
import type { FileDoc, ProductDoc } from "../types/product.js";
import { readPrivateFile } from "../services/storage.service.js";

/** Order document as persisted in MongoDB (ObjectId references). */
interface StoredOrderDoc {
  _id?: ObjectId;
  buyerId: string;
  sellerId: string;
  productId: ObjectId;
  amountCents: number;
  commissionCents: number;
  sellerShareCents: number;
  status: string;
  stripeCheckoutSessionId?: string | undefined;
  stripePaymentIntentId?: string | undefined;
  createdAt: Date;
  updatedAt: Date;
}

function getOrdersCollection(): Collection<StoredOrderDoc> {
  return getDb().collection<StoredOrderDoc>("orders");
}

function toObjectId(value: string): ObjectId | null {
  return ObjectId.isValid(value) ? new ObjectId(value) : null;
}

function isDuplicateKeyError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { code?: unknown; codeName?: unknown };
  return candidate.code === 11000 || candidate.codeName === "DuplicateKey";
}

function getStripe(): Stripe {
  const secretKey = process.env.STRIPE_SECRET_KEY;
  if (!secretKey) {
    throw new AppError(503, "PAYMENTS_UNAVAILABLE", "Stripe is not configured");
  }
  return new Stripe(secretKey);
}

async function ensureOrderIndexes(): Promise<void> {
  const col = getOrdersCollection();
  await col.createIndex({ stripeCheckoutSessionId: 1 }, { unique: true, sparse: true });
  await col.createIndex({ stripePaymentIntentId: 1 }, { unique: true, sparse: true });
  await col.createIndex({ buyerId: 1, sellerId: 1, productId: 1 }, { unique: true, sparse: true });
  await col.createIndex({ status: 1 });
  await col.createIndex({ createdAt: -1 });
}

function splitCommission(amountCents: number): {
  commissionCents: number;
  sellerShareCents: number;
} {
  // Calculate commission: 10% platform, 90% seller.
  // Rounding: Math.round for commission; seller gets the remainder.
  let commissionCents = Math.round(amountCents * 0.1);
  let sellerShareCents = amountCents - commissionCents;

  // Ensure seller gets at least 1 cent if amount > 0.
  if (amountCents > 0 && sellerShareCents === 0) {
    commissionCents -= 1;
    sellerShareCents = 1;
  }

  return { commissionCents, sellerShareCents };
}

function parseOrderRequest(body: unknown): { productId: string; quantity: number } {
  if (typeof body !== "object" || body === null) {
    throw new AppError(400, "INVALID_ORDER", "Invalid order data");
  }
  const { productId, quantity } = body as { productId?: unknown; quantity?: unknown };
  if (typeof productId !== "string" || !ObjectId.isValid(productId)) {
    throw new AppError(400, "INVALID_ORDER", "Invalid order data");
  }
  if (
    quantity !== undefined &&
    (typeof quantity !== "number" || !Number.isInteger(quantity) || quantity <= 0 || quantity > 100)
  ) {
    throw new AppError(400, "INVALID_ORDER", "Invalid order data");
  }
  return { productId, quantity: quantity ?? 1 };
}

async function loadApprovedProduct(productId: string): Promise<ProductDoc> {
  const product = await getDb()
    .collection<ProductDoc>("products")
    .findOne({ _id: idFilter(productId), status: "approved" });
  if (!product) {
    throw new AppError(404, "PRODUCT_NOT_FOUND", "Product not found or not approved");
  }
  return product;
}

/** POST /api/buyer/orders — create an order (buyer only) */
export async function createOrder(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }

  const buyerId = idString(req.user.id);
  const { productId, quantity } = parseOrderRequest(req.body);

  // Product price is authoritative from the approved product record; any
  // client-supplied price field is ignored so totals cannot be tampered with.
  const product = await loadApprovedProduct(productId);
  if (typeof product.priceCents !== "number" || !Number.isInteger(product.priceCents) || product.priceCents <= 0) {
    throw new AppError(400, "INVALID_ORDER", "Product price is invalid");
  }

  const amountCents = product.priceCents * quantity;
  const { commissionCents, sellerShareCents } = splitCommission(amountCents);
  const sellerId = idString(product.sellerId);
  const productObjectId = new ObjectId(idString(product._id));

  await ensureOrderIndexes();
  const col = getOrdersCollection();
  const existing = await col.findOne({
    buyerId,
    sellerId,
    productId: productObjectId,
  });
  if (existing) {
    throw new AppError(409, "DUPLICATE_ORDER", "This order has already been created");
  }

  const now = new Date();
  let insertedId: ObjectId;
  try {
    const result = await col.insertOne({
      buyerId,
      sellerId,
      productId: productObjectId,
      amountCents,
      commissionCents,
      sellerShareCents,
      status: "pending" satisfies OrderStatus,
      createdAt: now,
      updatedAt: now,
    });
    insertedId = result.insertedId;
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      throw new AppError(409, "DUPLICATE_ORDER", "This order has already been created");
    }
    throw error;
  }

  const order: OrderDoc = {
    _id: idString(insertedId),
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

  res.status(201).json({ order });
}

/** POST /api/buyer/checkout/create-session — create a Stripe Checkout session */
export async function createCheckoutSession(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }

  const buyerId = idString(req.user.id);
  const { productId, quantity } = parseOrderRequest(req.body);

  const product = await loadApprovedProduct(productId);
  if (typeof product.priceCents !== "number" || !Number.isInteger(product.priceCents) || product.priceCents <= 0) {
    throw new AppError(400, "INVALID_ORDER", "Product price is invalid");
  }

  // Validate seller exists and product belongs to seller.
  const sellerObjectId = toObjectId(idString(product.sellerId));
  const seller = sellerObjectId
    ? await getDb().collection("user").findOne({ _id: sellerObjectId })
    : null;
  if (!seller) {
    throw new AppError(404, "SELLER_NOT_FOUND", "Seller not found");
  }

  const sellerId = idString(seller._id);
  const productObjectId = new ObjectId(idString(product._id));
  const amountCents = product.priceCents * quantity;
  const { commissionCents, sellerShareCents } = splitCommission(amountCents);

  // Persist order record (or reuse an existing pending order for retry/return-to-checkout).
  await ensureOrderIndexes();
  const col = getOrdersCollection();
  const existing = await col.findOne({
    buyerId,
    sellerId,
    productId: productObjectId,
  });

  let insertedId: ObjectId;
  let orderAmountCents = amountCents;
  let orderCommissionCents = commissionCents;
  let orderSellerShareCents = sellerShareCents;
  const now = new Date();

  if (existing) {
    if (existing.status !== "pending") {
      throw new AppError(409, "DUPLICATE_ORDER", "This order has already been created");
    }
    insertedId = existing._id as ObjectId;
    orderAmountCents = typeof existing.amountCents === "number" ? existing.amountCents : amountCents;
    orderCommissionCents = typeof existing.commissionCents === "number" ? existing.commissionCents : commissionCents;
    orderSellerShareCents = typeof existing.sellerShareCents === "number" ? existing.sellerShareCents : sellerShareCents;
  } else {
    try {
      const result = await col.insertOne({
        buyerId,
        sellerId,
        productId: productObjectId,
        amountCents,
        commissionCents,
        sellerShareCents,
        status: "pending",
        createdAt: now,
        updatedAt: now,
      });
      insertedId = result.insertedId;
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        const raced = await col.findOne({ buyerId, sellerId, productId: productObjectId });
        if (raced && raced.status === "pending") {
          insertedId = raced._id as ObjectId;
          orderAmountCents = typeof raced.amountCents === "number" ? raced.amountCents : amountCents;
          orderCommissionCents = typeof raced.commissionCents === "number" ? raced.commissionCents : commissionCents;
          orderSellerShareCents = typeof raced.sellerShareCents === "number" ? raced.sellerShareCents : sellerShareCents;
        } else {
          throw new AppError(409, "DUPLICATE_ORDER", "This order has already been created");
        }
      } else {
        throw error;
      }
    }
  }

  const orderId = idString(insertedId);

  // Create Stripe Checkout session.
  const stripe = getStripe();
  const session = await stripe.checkout.sessions.create({
    line_items: [
      {
        price_data: {
          currency: "usd",
          product_data: {
            name: product.title,
            description: product.summary,
          },
          unit_amount: orderAmountCents,
        },
        quantity: 1,
      },
    ],
    mode: "payment",
    success_url: `${process.env.CLIENT_URL ?? "http://localhost:3000"}/checkout?session_id={CHECKOUT_SESSION_ID}&status=payment_success`,
    cancel_url: `${process.env.CLIENT_URL ?? "http://localhost:3000"}/checkout?session_id={CHECKOUT_SESSION_ID}&status=cancelled`,
    client_reference_id: buyerId,
    metadata: {
      buyerId,
      sellerId,
      productId,
      orderId,
    },
  });

  // Update order with Stripe session ID.
  await col.updateOne(
    { _id: insertedId },
    { $set: { stripeCheckoutSessionId: session.id, status: "pending", updatedAt: new Date() } },
  );

  const order: OrderDoc = {
    _id: orderId,
    buyerId,
    sellerId,
    productId: idString(product._id),
    amountCents: orderAmountCents,
    commissionCents: orderCommissionCents,
    sellerShareCents: orderSellerShareCents,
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

type OrderItemSummary = { productId: string; productTitle: string; priceCents: number };

async function toBuyerOrderResponse(order: StoredOrderDoc) {
  const db = getDb();
  const productId = idString(order.productId);
  const product = await db.collection<ProductDoc>("products").findOne(
    { _id: idFilter(productId) } as never,
    { projection: { title: 1, priceCents: 1 } },
  );
  const productTitle = typeof (product as { title?: unknown } | null)?.title === "string"
    ? ((product as { title: string }).title)
    : "Product";
  const items: OrderItemSummary[] = product
    ? [{ productId, productTitle, priceCents: order.amountCents }]
    : [];
  return {
    id: idString(order._id),
    buyerId: idString(order.buyerId),
    sellerId: idString(order.sellerId),
    productId,
    amountCents: order.amountCents,
    totalCents: order.amountCents,
    commissionCents: order.commissionCents,
    sellerShareCents: order.sellerShareCents,
    status: order.status,
    stripeCheckoutSessionId: order.stripeCheckoutSessionId,
    stripePaymentIntentId: order.stripePaymentIntentId,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    items,
    product: product ? { id: productId, title: productTitle } : null,
  };
}

/** GET /api/buyer/orders - list buyer's orders */
export async function listBuyerOrders(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }

  const buyerId = idString(req.user.id);
  const orders = await getOrdersCollection()
    .find({ buyerId })
    .sort({ createdAt: -1 })
    .toArray();

  res.status(200).json({ orders: await Promise.all(orders.map(toBuyerOrderResponse)) });
}

/** GET /api/buyer/orders/:id - get a specific order */
export async function getBuyerOrder(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }

  const { id } = req.params as { id: string };
  const orderObjectId = toObjectId(id);
  if (!orderObjectId) {
    throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
  }
  const order = await getOrdersCollection().findOne({ _id: orderObjectId });

  if (!order) {
    throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
  }

  // Only the buyer or seller associated with the order may view it.
  if (idString(order.buyerId) !== idString(req.user.id) && idString(order.sellerId) !== idString(req.user.id)) {
    throw new AppError(403, "ACCESS_DENIED", "You do not have access to this order");
  }

  res.status(200).json({ order: await toBuyerOrderResponse(order) });
}

/** GET /api/seller/orders — list orders containing seller's products */
export async function listSellerOrders(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }

  // Only sellers and admins can access this.
  if (req.user.role !== "seller" && req.user.role !== "admin") {
    throw new AppError(403, "FORBIDDEN", "Only sellers and admins can access seller orders");
  }

  const db = getDb();
  const sellerId = idString(req.user.id);

  const filter: Filter<StoredOrderDoc> = {};

  // Seller can only see orders for their own products; admin sees all.
  if (req.user.role !== "admin") {
    const products = await db
      .collection<ProductDoc>("products")
      .find({ sellerId: idFilter(sellerId) })
      .project<{ _id: ObjectId }>({ _id: 1 })
      .toArray();
    filter.productId = { $in: products.map((p) => p._id) };
  }

  const orders = await getOrdersCollection()
    .find(filter)
    .sort({ createdAt: -1 })
    .toArray();

  const productIds = [...new Set(orders.map((o) => idString(o.productId)).filter(Boolean))];
  const buyerIds = [...new Set(orders.map((o) => idString(o.buyerId)).filter(Boolean))];
  const productObjectIds = productIds.map((id) => toObjectId(id)).filter((v): v is ObjectId => Boolean(v));
  const buyerObjectIds = buyerIds.map((id) => toObjectId(id)).filter((v): v is ObjectId => Boolean(v));

  const [products, buyers] = await Promise.all([
    productObjectIds.length > 0
      ? db.collection("products").find({ _id: { $in: productObjectIds } } as Filter<Record<string, unknown>>).project({ title: 1, slug: 1 }).toArray()
      : Promise.resolve([]),
    buyerObjectIds.length > 0
      ? db.collection("user").find({ _id: { $in: buyerObjectIds } } as unknown as Filter<Record<string, unknown>>).project({ name: 1, email: 1 }).toArray()
      : Promise.resolve([]),
  ]);

  const productMap = new Map(products.map((p) => [idString(p._id), { title: typeof (p as {title?:unknown}).title === "string" ? (p as {title:string}).title : "Product", slug: typeof (p as {slug?:unknown}).slug === "string" ? (p as {slug:string}).slug : "" }]));
  const buyerMap = new Map(buyers.map((b) => [idString((b as {_id?:unknown})._id), { name: typeof (b as {name?:unknown}).name === "string" ? (b as {name:string}).name : "Buyer", email: typeof (b as {email?:unknown}).email === "string" ? (b as {email:string}).email : "" }]));

  const enriched = orders.map((o) => ({
    ...o,
    product: productMap.get(idString(o.productId)) ?? undefined,
    buyer: buyerMap.get(idString(o.buyerId)) ?? undefined,
  }));

  res.status(200).json({ orders: enriched, total: enriched.length, page: 1, lastPage: 1 });
}

/** GET /api/seller/orders/:id — get a specific order (seller can view order if it contains their product) */
export async function getSellerOrder(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }

  // Only sellers and admins can access this.
  if (req.user.role !== "seller" && req.user.role !== "admin") {
    throw new AppError(403, "FORBIDDEN", "Only sellers and admins can access seller orders");
  }

  const { id } = req.params as { id: string };
  const orderObjectId = toObjectId(id);
  if (!orderObjectId) {
    throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
  }
  const order = await getOrdersCollection().findOne({ _id: orderObjectId });

  if (!order) {
    throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
  }

  // Seller can only view orders containing their product; admin can view any.
  if (req.user.role !== "admin" && idString(order.sellerId) !== idString(req.user.id)) {
    throw new AppError(403, "ACCESS_DENIED", "This order does not contain your product");
  }

  const db = getDb();
  const [product, buyer] = await Promise.all([
    toObjectId(idString(order.productId))
      ? db.collection("products").findOne({ _id: toObjectId(idString(order.productId)) } as unknown as Filter<Record<string, unknown>>, { projection: { title: 1, slug: 1 } })
      : Promise.resolve(null),
    toObjectId(idString(order.buyerId))
      ? db.collection("user").findOne({ _id: toObjectId(idString(order.buyerId)) } as unknown as Filter<Record<string, unknown>>, { projection: { name: 1, email: 1 } })
      : Promise.resolve(null),
  ]);

  const p = product as Record<string, unknown> | null;
  const b = buyer as Record<string, unknown> | null;
  const enriched = {
    ...order,
    product: p ? { title: typeof p.title === "string" ? p.title : "Product", slug: typeof p.slug === "string" ? p.slug : "" } : undefined,
    buyer: b ? { name: typeof b.name === "string" ? b.name : "Buyer", email: typeof b.email === "string" ? b.email : "" } : undefined,
  };

  res.status(200).json({ order: enriched });
}

/** PATCH /api/seller/orders/:id/status — update order fulfillment status (seller/admin only) */
export async function updateOrderStatus(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }

  // Only sellers and admins can update order status.
  if (req.user.role !== "seller" && req.user.role !== "admin") {
    throw new AppError(403, "FORBIDDEN", "Only sellers and admins can update order status");
  }

  const { id } = req.params as { id: string };
  const body = req.body as { status?: unknown };
  const status = typeof body.status === "string" ? body.status : "";
  const orderObjectId = toObjectId(id);
  if (!orderObjectId) {
    throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
  }

  // Seller/admin can update fulfillment status, but NOT payment status.
  const validStatuses = ["pending", "shipped", "out_for_delivery", "delivered", "cancelled"];
  const paymentOnlyStatuses = ["pending", "paid", "failed", "cancelled", "expired"];

  if (!validStatuses.includes(status)) {
    throw new AppError(400, "INVALID_STATUS", `Invalid status. Valid fulfillment statuses: ${validStatuses.join(", ")}`);
  }

  // Critical: sellers cannot change payment status.
  if (paymentOnlyStatuses.includes(status) && req.user.role === "seller") {
    throw new AppError(403, "FORBIDDEN", "Sellers cannot change payment status directly; payment status is set by webhook only");
  }

  const col = getOrdersCollection();
  const order = await col.findOne({ _id: orderObjectId });
  if (!order) {
    throw new AppError(404, "ORDER_NOT_FOUND", "Order not found or not accessible");
  }
  if (req.user.role !== "admin" && idString(order.sellerId) !== idString(req.user.id)) {
    throw new AppError(403, "ACCESS_DENIED", "This order does not contain your product");
  }

  const updatedOrder = await col.findOneAndUpdate(
    { _id: orderObjectId },
    { $set: { status, updatedAt: new Date() } },
    { returnDocument: "after" },
  );
  if (!updatedOrder) {
    throw new AppError(404, "ORDER_NOT_FOUND", "Order not found or not accessible");
  }

  res.status(200).json({ order: updatedOrder, status });
}

function getEventOrderId(event: Stripe.Event): string | undefined {
  const metadata = (event as unknown as { metadata?: Record<string, string> | null }).metadata;
  return typeof metadata?.orderId === "string" ? metadata.orderId : undefined;
}

function paymentIntentIdOf(value: string | Stripe.PaymentIntent | null): string | undefined {
  if (typeof value === "string") return value;
  return value ? value.id : undefined;
}

async function markOrderStatus(
  orderId: string,
  status: OrderStatus,
  paymentIntentId?: string,
): Promise<boolean> {
  const orderObjectId = toObjectId(orderId);
  if (!orderObjectId) return false;
  const update: Partial<StoredOrderDoc> = { status, updatedAt: new Date() };
  if (paymentIntentId) update.stripePaymentIntentId = paymentIntentId;
  const result = await getOrdersCollection().updateOne(
    { _id: orderObjectId },
    { $set: update },
  );
  return result.matchedCount > 0;
}

/** POST /api/buyer/webhook/stripe — Stripe webhook endpoint */

function safeDownloadName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._ -]/g, "_").replace(/s+/g, " ").trim();
  return (cleaned || "download").slice(0, 120);
}

/** GET /api/buyer/orders/:id/download - download purchased digital product (buyer only). */
export async function downloadBuyerOrder(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }

  const { id } = req.params as { id: string };
  const orderObjectId = toObjectId(id);
  if (!orderObjectId) {
    throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
  }

  const order = await getOrdersCollection().findOne({ _id: orderObjectId });
  if (!order) {
    throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
  }

  if (idString(order.buyerId) !== idString(req.user.id)) {
    throw new AppError(403, "ACCESS_DENIED", "You do not have access to this order");
  }

  if (order.status !== "paid" && order.status !== "delivered") {
    throw new AppError(403, "ORDER_NOT_PAID", "Download is available only for paid orders");
  }

  const product = await getDb().collection<ProductDoc>("products").findOne({ _id: idFilter(idString(order.productId)) } as never);
  if (!product) {
    throw new AppError(404, "PRODUCT_NOT_FOUND", "Product not found");
  }

  // Enforce the order-product linkage (single-product order model).
  if (idString(product._id) !== idString(order.productId)) {
    throw new AppError(403, "ACCESS_DENIED", "Order does not include this product");
  }

  if (!product.fileId) {
    throw new AppError(404, "FILE_NOT_FOUND", "This product has no downloadable file");
  }

  const fileDoc = await getDb().collection<FileDoc>("files").findOne({
    _id: idFilter(idString(product.fileId)),
    purpose: "asset",
  } as never);
  if (!fileDoc) {
    throw new AppError(404, "FILE_NOT_FOUND", "Download file not found");
  }

  const buffer = await readPrivateFile(fileDoc.storageProvider, fileDoc.storageKey);
  const filename = safeDownloadName(fileDoc.originalName || product.title || "download");
  res.setHeader("Content-Type", fileDoc.mimeType || "application/octet-stream");
  res.setHeader("Content-Disposition", `attachment; filename="${filename.replace(/"/g, "")}"`);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "private, no-store");
  res.status(200).send(buffer);
}
export async function stripeWebhook(req: Request, res: Response): Promise<void> {
  const stripe = getStripe();
  const signature = req.headers["stripe-signature"];
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (typeof signature !== "string" || signature.length === 0 || !webhookSecret) {
    throw new AppError(400, "INVALID_SIGNATURE", "Missing Stripe signature or webhook secret");
  }

  const rawBody = typeof req.body === "string" ? Buffer.from(req.body) : (req.body as Buffer);

  let event: Stripe.Event;
  try {
    // Use raw body for webhook signature verification.
    event = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error(`Webhook signature verification failed: ${message}`);
    throw new AppError(400, "INVALID_SIGNATURE", `Webhook signature verification failed: ${message}`);
  }

  // Handle idempotency: skip if the order was already processed.
  const eventOrderId = getEventOrderId(event);
  if (eventOrderId) {
    const orderObjectId = toObjectId(eventOrderId);
    const existingOrder = orderObjectId
      ? await getOrdersCollection().findOne({ _id: orderObjectId })
      : null;
    if (existingOrder && existingOrder.status !== "pending") {
      // Already processed — return 200 to acknowledge receipt.
      res.json({ received: true, status: existingOrder.status });
      return;
    }
  }

  // Process the event.
  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object;
      const orderId = session.metadata?.orderId;
      if (orderId) {
        const updated = await markOrderStatus(
          orderId,
          "paid",
          paymentIntentIdOf(session.payment_intent),
        );
        if (!updated) {
          throw new AppError(404, "ORDER_NOT_FOUND", "Order not found for webhook event");
        }
      }
      break;
    }

    case "payment_intent.succeeded": {
      const paymentIntent = event.data.object;
      const orderId = paymentIntent.metadata?.orderId;
      if (orderId) {
        const updated = await markOrderStatus(orderId, "paid", paymentIntent.id);
        if (!updated) {
          throw new AppError(404, "ORDER_NOT_FOUND", "Order not found for webhook event");
        }
      }
      break;
    }

    case "checkout.session.expired": {
      const session = event.data.object;
      const orderId = session.metadata?.orderId;
      if (orderId) {
        await markOrderStatus(orderId, "expired");
      }
      break;
    }

    case "payment_intent.payment_failed": {
      const paymentIntent = event.data.object;
      const orderId = paymentIntent.metadata?.orderId;
      if (orderId) {
        await markOrderStatus(orderId, "failed");
      }
      break;
    }

    default:
      console.log(`Unhandled event type: ${event.type}`);
  }

  res.json({ received: true });
}
