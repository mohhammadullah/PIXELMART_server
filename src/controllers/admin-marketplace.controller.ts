import type { Request, Response } from "express";
import { ObjectId, type Filter } from "mongodb";

import { getDb, idFilter, idString } from "../config/db.js";
import { AppError } from "../errors/app-error.js";

type OrderRow = {
  _id?: ObjectId | string;
  buyerId?: unknown;
  sellerId?: unknown;
  productId?: unknown;
  amountCents?: unknown;
  commissionCents?: unknown;
  sellerShareCents?: unknown;
  status?: unknown;
  stripeCheckoutSessionId?: unknown;
  stripePaymentIntentId?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
};

type UserRow = { _id?: unknown; name?: unknown; email?: unknown };
type ProductRow = { _id?: unknown; title?: unknown; slug?: unknown };

function asString(v: unknown): string {
  return typeof v === "string" ? v : v == null ? "" : String(v);
}
function asNumber(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}
function asDate(v: unknown): Date | string | null {
  if (v instanceof Date) return v;
  if (typeof v === "string" || typeof v === "number") {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}
function toObjectId(value: string): ObjectId | null {
  return ObjectId.isValid(value) ? new ObjectId(value) : null;
}

async function loadUsersByIds(ids: string[]): Promise<Map<string, { id: string; name: string; email: string }>> {
  const objectIds = ids.map(toObjectId).filter((v): v is ObjectId => Boolean(v));
  if (objectIds.length === 0) return new Map();
  const docs = await getDb().collection<UserRow>("user")
    .find({ _id: { $in: objectIds } } as unknown as Filter<UserRow>, { projection: { name: 1, email: 1 } })
    .toArray();
  return new Map(docs.map((d) => {
    const id = idString(d._id);
    return [id, { id, name: asString(d.name) || "Buyer", email: asString(d.email) }];
  }));
}

async function loadProductsByIds(ids: string[]): Promise<Map<string, { id: string; title: string; slug: string }>> {
  const objectIds = ids.map(toObjectId).filter((v): v is ObjectId => Boolean(v));
  if (objectIds.length === 0) return new Map();
  const docs = await getDb().collection<ProductRow>("products")
    .find({ _id: { $in: objectIds } } as unknown as Filter<ProductRow>, { projection: { title: 1, slug: 1 } })
    .toArray();
  return new Map(docs.map((d) => {
    const id = idString(d._id);
    return [id, { id, title: asString(d.title) || "Product", slug: asString(d.slug) }];
  }));
}

function mapOrder(o: OrderRow, users: Map<string, { id: string; name: string; email: string }>, products: Map<string, { id: string; title: string; slug: string }>) {
  const buyerId = asString(o.buyerId);
  const sellerId = asString(o.sellerId);
  const productId = asString(o.productId);
  const buyer = users.get(buyerId);
  const product = products.get(productId);
  const amountCents = asNumber(o.amountCents);
  const status = asString(o.status) || "pending";
  return {
    id: idString(o._id),
    orderId: idString(o._id),
    buyerId,
    buyer: buyer ? { id: buyer.id, name: buyer.name, email: buyer.email } : { id: buyerId, name: "Unknown buyer", email: "" },
    sellerId,
    productId,
    product: product ? { id: product.id, title: product.title, slug: product.slug } : { id: productId, title: "Product", slug: "" },
    products: product ? [{ id: product.id, title: product.title, slug: product.slug }] : [],
    amountCents,
    totalAmountCents: amountCents,
    commissionCents: asNumber(o.commissionCents),
    sellerShareCents: asNumber(o.sellerShareCents),
    status,
    orderStatus: status,
    createdAt: asDate(o.createdAt),
    updatedAt: asDate(o.updatedAt),
    stripeCheckoutSessionId: asString(o.stripeCheckoutSessionId) || null,
    stripePaymentIntentId: asString(o.stripePaymentIntentId) || null,
  };
}

export async function listAdminOrders(req: Request, res: Response): Promise<void> {
  const q = (req.validatedQuery ?? req.query) as { page?: number; limit?: number; status?: string; search?: string };
  const page = Math.max(1, Number(q.page ?? 1));
  const limit = Math.min(100, Math.max(1, Number(q.limit ?? 20)));
  const skip = (page - 1) * limit;
  const status = typeof q.status === "string" && q.status ? q.status : undefined;
  const search = typeof q.search === "string" ? q.search.trim() : "";

  const filter: Record<string, unknown> = {};
  if (status) filter.status = { $eq: status };

  // Search by Order ID or Buyer Email. Order ID: exact ObjectId match.
  if (search) {
    const or: Record<string, unknown>[] = [];
    if (ObjectId.isValid(search)) {
      or.push({ _id: new ObjectId(search) });
    }
    // Buyer email lookup (case-insensitive exact match). No personal data returned beyond existing admin view.
    const buyer = await getDb().collection<UserRow>("user").findOne(
      { email: { $regex: `^${search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, $options: "i" } } as unknown as Filter<UserRow>,
      { projection: { _id: 1 } },
    );
    if (buyer?._id) {
      or.push({ buyerId: idString(buyer._id) });
    }
    if (or.length === 0) {
      res.status(200).json({ orders: [], total: 0, page, limit });
      return;
    }
    filter.$or = or;
  }

  const col = getDb().collection<OrderRow>("orders");
  const [docs, total] = await Promise.all([
    col.find(filter as Filter<OrderRow>).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
    col.countDocuments(filter as Filter<OrderRow>),
  ]);

  const buyerIds = [...new Set(docs.map((d) => asString(d.buyerId)).filter(Boolean))];
  const productIds = [...new Set(docs.map((d) => asString(d.productId)).filter(Boolean))];
  const [users, products] = await Promise.all([loadUsersByIds(buyerIds), loadProductsByIds(productIds)]);
  res.status(200).json({ orders: docs.map((d) => mapOrder(d, users, products)), total, page, limit });
}

export async function getAdminOrder(req: Request, res: Response): Promise<void> {
  const params = (req.validatedParams ?? req.params) as { id?: string };
  const id = asString(params.id);
  const oid = toObjectId(id);
  if (!oid) throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
  const doc = await getDb().collection<OrderRow>("orders").findOne({ _id: oid } as Filter<OrderRow>);
  if (!doc) throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
  const [users, products] = await Promise.all([
    loadUsersByIds([asString(doc.buyerId)]),
    loadProductsByIds([asString(doc.productId)]),
  ]);
  res.status(200).json({ order: mapOrder(doc, users, products) });
}

export async function listAdminPayments(req: Request, res: Response): Promise<void> {
  const q = (req.validatedQuery ?? req.query) as { page?: number; limit?: number; status?: string; search?: string };
  const page = Math.max(1, Number(q.page ?? 1));
  const limit = Math.min(100, Math.max(1, Number(q.limit ?? 20)));
  const skip = (page - 1) * limit;
  const status = typeof q.status === "string" && q.status ? q.status : undefined;
  const search = typeof q.search === "string" ? q.search.trim() : "";

  const filter: Record<string, unknown> = {};
  if (status) filter.status = { $eq: status };
  if (search) {
    // Search by Transaction ID (stripePaymentIntentId) safely.
    filter.stripePaymentIntentId = { $regex: `^${search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, $options: "i" };
  }

  const col = getDb().collection<OrderRow>("orders");
  const [docs, total] = await Promise.all([
    col.find(filter as Filter<OrderRow>).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
    col.countDocuments(filter as Filter<OrderRow>),
  ]);

  const buyerIds = [...new Set(docs.map((d) => asString(d.buyerId)).filter(Boolean))];
  const users = await loadUsersByIds(buyerIds);

  const payments = docs.map((d) => {
    const buyer = users.get(asString(d.buyerId));
    const orderStatus = asString(d.status) || "pending";
    const txId = asString(d.stripePaymentIntentId) || null;
    const sessionId = asString(d.stripeCheckoutSessionId) || null;
    const createdAt = asDate(d.createdAt);
    const updatedAt = asDate(d.updatedAt);
    // Validation date: when backend recorded a terminal/validated payment state.
    const validationDate = ["paid", "failed", "cancelled", "expired"].includes(orderStatus) ? updatedAt : null;
    return {
      id: idString(d._id),
      transactionId: txId,
      orderId: idString(d._id),
      buyerId: asString(d.buyerId),
      buyer: buyer ? { id: buyer.id, name: buyer.name, email: buyer.email } : { id: asString(d.buyerId), name: "Unknown buyer", email: "" },
      paymentGateway: "stripe",
      amountCents: asNumber(d.amountCents),
      paymentStatus: orderStatus,
      validationDate,
      createdAt,
      updatedAt,
      // Safe gateway validation metadata (no secrets/card data)
      gatewayValidation: {
        provider: "stripe",
        hasCheckoutSession: Boolean(sessionId),
        hasPaymentIntent: Boolean(txId),
        checkoutSessionIdSuffix: sessionId ? sessionId.slice(-8) : null,
        paymentIntentIdSuffix: txId ? txId.slice(-8) : null,
        webhookStatusRecorded: orderStatus,
      },
    };
  });

  res.status(200).json({ payments, total, page, limit });
}

export async function getAdminPayment(req: Request, res: Response): Promise<void> {
  const params = (req.validatedParams ?? req.params) as { id?: string };
  const id = asString(params.id);
  const oid = toObjectId(id);
  if (!oid) throw new AppError(404, "PAYMENT_NOT_FOUND", "Payment record not found");
  const d = await getDb().collection<OrderRow>("orders").findOne({ _id: oid } as Filter<OrderRow>);
  if (!d) throw new AppError(404, "PAYMENT_NOT_FOUND", "Payment record not found");
  const users = await loadUsersByIds([asString(d.buyerId)]);
  const buyer = users.get(asString(d.buyerId));
  const orderStatus = asString(d.status) || "pending";
  const txId = asString(d.stripePaymentIntentId) || null;
  const sessionId = asString(d.stripeCheckoutSessionId) || null;
  const updatedAt = asDate(d.updatedAt);
  res.status(200).json({
    payment: {
      id: idString(d._id),
      transactionId: txId,
      orderId: idString(d._id),
      buyer: buyer ? { id: buyer.id, name: buyer.name, email: buyer.email } : { id: asString(d.buyerId), name: "Unknown buyer", email: "" },
      paymentGateway: "stripe",
      amountCents: asNumber(d.amountCents),
      paymentStatus: orderStatus,
      validationDate: ["paid", "failed", "cancelled", "expired"].includes(orderStatus) ? updatedAt : null,
      createdAt: asDate(d.createdAt),
      updatedAt,
      gatewayValidation: {
        provider: "stripe",
        hasCheckoutSession: Boolean(sessionId),
        hasPaymentIntent: Boolean(txId),
        checkoutSessionIdSuffix: sessionId ? sessionId.slice(-8) : null,
        paymentIntentIdSuffix: txId ? txId.slice(-8) : null,
        webhookStatusRecorded: orderStatus,
      },
    },
  });
}

type ReviewRow = {
  _id?: unknown;
  buyerId?: unknown;
  sellerId?: unknown;
  productId?: unknown;
  rating?: unknown;
  title?: unknown;
  content?: unknown;
  status?: unknown;
  moderationReason?: unknown;
  moderatedAt?: unknown;
  moderatedBy?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
};

export async function listAdminReviews(req: Request, res: Response): Promise<void> {
  const q = (req.validatedQuery ?? req.query) as { page?: number; limit?: number; status?: string; search?: string };
  const page = Math.max(1, Number(q.page ?? 1));
  const limit = Math.min(100, Math.max(1, Number(q.limit ?? 20)));
  const skip = (page - 1) * limit;
  const status = typeof q.status === "string" && q.status ? q.status : undefined;
  const search = typeof q.search === "string" ? q.search.trim() : "";

  const filter: Record<string, unknown> = {};
  if (status) filter.status = { $eq: status };
  if (search) {
    // Search by reviewer email or product title (resolved to ids).
    const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const [buyer, matchingProducts] = await Promise.all([
      getDb().collection<UserRow>("user").findOne(
        { email: { $regex: `^${escaped}$`, $options: "i" } } as unknown as Filter<UserRow>,
        { projection: { _id: 1 } },
      ),
      getDb().collection<ProductRow>("products").find(
        { title: { $regex: escaped, $options: "i" } } as unknown as Filter<ProductRow>,
        { projection: { _id: 1 }, limit: 50 },
      ).toArray(),
    ]);
    const or: Record<string, unknown>[] = [];
    if (buyer?._id) or.push({ buyerId: idString(buyer._id) });
    for (const p of matchingProducts) {
      const pid = idString(p._id);
      const oid = toObjectId(pid);
      if (oid) or.push({ productId: oid });
      or.push({ productId: pid });
    }
    if (or.length === 0) {
      res.status(200).json({ reviews: [], total: 0, page, limit });
      return;
    }
    filter.$or = or;
  }

  const col = getDb().collection<ReviewRow>("reviews");
  const [docs, total] = await Promise.all([
    col.find(filter as Filter<ReviewRow>).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
    col.countDocuments(filter as Filter<ReviewRow>),
  ]);

  const buyerIds = [...new Set(docs.map((d) => asString(d.buyerId)).filter(Boolean))];
  const productIds = [...new Set(docs.map((d) => asString(d.productId)).filter(Boolean))];
  const [users, products] = await Promise.all([loadUsersByIds(buyerIds), loadProductsByIds(productIds)]);

  const reviews = docs.map((d) => {
    const buyer = users.get(asString(d.buyerId));
    const product = products.get(asString(d.productId));
    return {
      id: idString(d._id),
      reviewerName: buyer?.name || "Reviewer",
      reviewerEmail: buyer?.email || "",
      buyerId: asString(d.buyerId),
      productId: asString(d.productId),
      productName: product?.title || "Product",
      product,
      rating: asNumber(d.rating),
      title: asString(d.title),
      comment: asString(d.content),
      status: asString(d.status) || "approved",
      moderationReason: asString(d.moderationReason) || null,
      moderatedAt: asDate(d.moderatedAt),
      createdAt: asDate(d.createdAt),
      updatedAt: asDate(d.updatedAt),
    };
  });

  res.status(200).json({ reviews, total, page, limit });
}

export async function moderateAdminReview(req: Request, res: Response): Promise<void> {
  const params = (req.validatedParams ?? req.params) as { id?: string };
  const body = (req.body ?? {}) as { reason?: unknown; action?: unknown };
  const id = asString(params.id);
  const oid = toObjectId(id);
  if (!oid) throw new AppError(404, "REVIEW_NOT_FOUND", "Review not found");
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (reason.length < 3) {
    throw new AppError(400, "VALIDATION_ERROR", "A moderation reason (at least 3 characters) is required");
  }
  const action = body.action === "remove" || body.action === "reject" ? "removed" : "removed";

  const col = getDb().collection<ReviewRow>("reviews");
  const existing = await col.findOne({ _id: oid } as Filter<ReviewRow>);
  if (!existing) throw new AppError(404, "REVIEW_NOT_FOUND", "Review not found");

  const adminId = asString((req as Request & { user?: { id?: string } }).user?.id);
  const now = new Date();
  await col.updateOne(
    { _id: oid } as Filter<ReviewRow>,
    { $set: { status: action, moderationReason: reason, moderatedAt: now, moderatedBy: adminId, updatedAt: now } },
  );
  const updated = await col.findOne({ _id: oid } as Filter<ReviewRow>);
  res.status(200).json({
    review: {
      id,
      status: asString(updated?.status) || action,
      moderationReason: reason,
      moderatedAt: now,
    },
  });
}
