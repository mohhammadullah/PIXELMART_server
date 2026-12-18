import type { ClientSession } from "mongodb";
import type { Request, Response } from "express";

import { env } from "../config/env.js";
import { type UserDoc, getDb, getMongoClient, idFilter, idString } from "../config/db.js";
import { AppError } from "../errors/app-error.js";
import {
  type SellerApplicationCreate,
  type SellerApplicationUpdate,
  type SellerApplicationDecision,
} from "../schemas/seller-application.js";

type ApplicationStatus = "pending" | "approved" | "rejected";

export interface SellerApplicationDoc {
  _id?: { toHexString: () => string } | string;
  userId: { toHexString: () => string } | string;
  businessName: string;
  businessDescription: string;
  status: ApplicationStatus;
  decidedAt: Date | null;
  decidedBy: string | null;
  reason: string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
}

/** Run an operation either inside a MongoDB transaction or plain, depending on env. */
async function transactional(
  client: ReturnType<typeof getMongoClient>,
  op: (session: ClientSession | null) => Promise<void>,
): Promise<void> {
  if (!env.MONGO_TRANSACTIONS) {
    await op(null);
    return;
  }
  const session = client.startSession();
  try {
    await session.withTransaction(async () => {
      await op(session);
    });
  } finally {
    await session.endSession();
  }
}

/** POST /api/seller-applications — buyer applies to become a seller. */
export async function createSellerApplication(
  req: Request,
  res: Response,
): Promise<void> {
  const db = getDb();
  const userId = (req as Request & { user?: { id: string } }).user?.id;
  if (!userId) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }

  const body = req.body as SellerApplicationCreate;

  const actorUser = await db
    .collection<UserDoc>("user")
    .findOne({ _id: idFilter(userId) });
  if (!actorUser) {
    throw new AppError(404, "USER_NOT_FOUND", "User not found");
  }
  if (actorUser.role === "seller") {
    throw new AppError(400, "ALREADY_SELLER", "You are already a seller");
  }
  // Admins review applications; they must never become applicants themselves,
  // otherwise an admin could hold an application and self-approve it.
  if (actorUser.role === "admin") {
    throw new AppError(403, "ADMIN_CANNOT_APPLY", "Administrator accounts cannot apply to become sellers");
  }
  if (actorUser.status === "blocked") {
    throw new AppError(403, "ACCOUNT_BLOCKED", "Account is blocked");
  }

  // Only one pending application per user.
  const existing = await db
    .collection<SellerApplicationDoc>("seller_applications")
    .findOne({ userId: idFilter(userId), status: "pending" });
  if (existing) {
    throw new AppError(409, "APPLICATION_PENDING", "You already have a pending seller application");
  }

  // A previously approved application means the user is already a seller role-wise;
  // treat as already-seller. A rejected application can be re-applied.
  const approved = await db
    .collection<SellerApplicationDoc>("seller_applications")
    .findOne({ userId: idFilter(userId), status: "approved" });
  if (approved) {
    throw new AppError(400, "APPLICATION_ALREADY_APPROVED", "Your seller application was already approved");
  }

  const now = new Date();
  let result;
  try {
    result = await db
      .collection<SellerApplicationDoc>("seller_applications")
      .insertOne({
        userId: idFilter(userId),
        businessName: body.businessName,
        businessDescription: body.businessDescription,
        status: "pending",
        decidedAt: null,
        decidedBy: null,
        reason: null,
        createdAt: now,
        updatedAt: now,
      });
  } catch (error) {
    // The unique partial index (one pending application per applicant) closes the
    // findOne-then-insert race: a concurrent duplicate insert fails atomically.
    if ((error as { code?: number }).code === 11000) {
      throw new AppError(409, "APPLICATION_PENDING", "You already have a pending seller application");
    }
    throw error;
  }

  const doc: SellerApplicationDoc = {
    _id: result.insertedId,
    userId,
    businessName: body.businessName,
    businessDescription: body.businessDescription,
    status: "pending",
    decidedAt: null,
    decidedBy: null,
    reason: null,
    createdAt: now,
    updatedAt: now,
  };

  res.status(201).json({
    application: {
      id: idString(doc._id),
      userId: idString(doc.userId),
      businessName: doc.businessName,
      businessDescription: doc.businessDescription,
      status: doc.status,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
    },
  });
}

/** GET /api/seller-applications/me — get the signed-in user's application. */
export async function getMySellerApplication(
  req: Request,
  res: Response,
): Promise<void> {
  const db = getDb();
  const userId = (req as Request & { user?: { id: string } }).user?.id;
  if (!userId) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }

  const doc = await db
    .collection<SellerApplicationDoc>("seller_applications")
    .findOne({ userId: idFilter(userId) }, { sort: { createdAt: -1 } });

  if (!doc) {
    res.status(200).json({ application: null });
    return;
  }

  res.status(200).json({
    application: {
      id: idString(doc._id),
      userId: idString(doc.userId),
      businessName: doc.businessName,
      businessDescription: doc.businessDescription,
      status: doc.status,
      decidedAt: doc.decidedAt,
      decidedBy: doc.decidedBy,
      reason: doc.reason,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
    },
  });
}

/** PATCH /api/seller-applications/me — update your own pending application. */
export async function updateMySellerApplication(
  req: Request,
  res: Response,
): Promise<void> {
  const db = getDb();
  const client = getMongoClient();
  const userId = (req as Request & { user?: { id: string } }).user?.id;
  if (!userId) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }

  const body = req.body as SellerApplicationUpdate;

  // First check for a pending application - this is the source of truth
  const doc = await db
    .collection<SellerApplicationDoc>("seller_applications")
    .findOne({ userId: idFilter(userId), status: "pending" });
  if (!doc) {
    throw new AppError(404, "APPLICATION_NOT_FOUND", "No pending seller application found");
  }

  const actorUser = await db
    .collection<UserDoc>("user")
    .findOne({ _id: idFilter(userId) });
  if (!actorUser) {
    throw new AppError(404, "USER_NOT_FOUND", "User not found");
  }
  if (actorUser.role === "seller") {
    throw new AppError(400, "ALREADY_SELLER", "You are already a seller");
  }

  const doWork = async (_session: ClientSession | null): Promise<void> => {
    const so = _session ? { session: _session } : {};
    const result = await db
      .collection<SellerApplicationDoc>("seller_applications")
      .updateOne(
        // Guard on status so a decision landing mid-flight cannot be overwritten.
        { _id: idFilter(idString(doc._id)), status: "pending" },
        {
          $set: {
            ...(body.businessName !== undefined && { businessName: body.businessName }),
            ...(body.businessDescription !== undefined && { businessDescription: body.businessDescription }),
            updatedAt: new Date(),
          },
        },
        so,
      );
    if (result.matchedCount === 0) {
      throw new AppError(404, "APPLICATION_NOT_FOUND", "No pending seller application found");
    }
  };

  await transactional(client, doWork);

  const updated = await db
    .collection<SellerApplicationDoc>("seller_applications")
    .findOne({ _id: idFilter(idString(doc._id)) });

  res.status(200).json({
    application: {
      id: idString(updated?._id ?? doc._id),
      userId: idString(updated?.userId ?? doc.userId),
      businessName: updated?.businessName ?? doc.businessName,
      businessDescription: updated?.businessDescription ?? doc.businessDescription,
      status: updated?.status ?? doc.status,
      updatedAt: updated?.updatedAt ?? doc.updatedAt,
    },
  });
}

/** Map applicant user ids to their name/email for admin-facing views. */
async function loadApplicants(
  db: ReturnType<typeof getDb>,
  userIds: string[],
): Promise<Map<string, { name: string; email: string }>> {
  const unique = [...new Set(userIds)];
  if (unique.length === 0) return new Map();
  const users = await db
    .collection<UserDoc>("user")
    .find({ _id: { $in: unique.map(idFilter) } })
    .toArray();
  return new Map(
    users.map((user) => [idString(user._id), { name: user.name, email: user.email }]),
  );
}

/** GET /api/admin/seller-applications — admin list with pagination, filters, search. */
export async function listSellerApplications(
  req: Request,
  res: Response,
): Promise<void> {
  const db = getDb();
  const { page, limit, status } = req.query as {
    page?: number;
    limit?: number;
    status?: ApplicationStatus | undefined;
  };

  const p = Math.max(1, Number(page ?? 1));
  const l = Math.min(100, Math.max(1, Number(limit ?? 20)));
  const skip = (p - 1) * l;

  const filter: Record<string, unknown> = {};
  if (status) filter.status = { $eq: status };

  const [applications, total] = await Promise.all([
    db
      .collection<SellerApplicationDoc>("seller_applications")
      .find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(l)
      .toArray(),
    db.collection<SellerApplicationDoc>("seller_applications").countDocuments(filter),
  ]);

  const applicants = await loadApplicants(
    db,
    applications.map((doc) => idString(doc.userId)),
  );

  res.status(200).json({
    applications: applications.map((doc) => {
      const applicant = applicants.get(idString(doc.userId));
      return {
        id: idString(doc._id),
        userId: idString(doc.userId),
        applicantName: applicant?.name ?? null,
        applicantEmail: applicant?.email ?? null,
        businessName: doc.businessName,
        businessDescription: doc.businessDescription,
        status: doc.status,
        decidedAt: doc.decidedAt,
        decidedBy: doc.decidedBy,
        reason: doc.reason,
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
      };
    }),
    total,
    page: p,
    limit: l,
  });
}

/** GET /api/admin/seller-applications/:id — admin get one application. */
export async function getSellerApplication(
  req: Request,
  res: Response,
): Promise<void> {
  const db = getDb();
  const { id } = req.params as { id: string };

  const doc = await db
    .collection<SellerApplicationDoc>("seller_applications")
    .findOne({ _id: idFilter(id) });
  if (!doc) {
    throw new AppError(404, "APPLICATION_NOT_FOUND", "Seller application not found");
  }

  const applicants = await loadApplicants(db, [idString(doc.userId)]);
  const applicant = applicants.get(idString(doc.userId));

  res.status(200).json({
    application: {
      id: idString(doc._id),
      userId: idString(doc.userId),
      applicantName: applicant?.name ?? null,
      applicantEmail: applicant?.email ?? null,
      businessName: doc.businessName,
      businessDescription: doc.businessDescription,
      status: doc.status,
      decidedAt: doc.decidedAt,
      decidedBy: doc.decidedBy,
      reason: doc.reason,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
    },
  });
}

/** PATCH /api/admin/seller-applications/:id/decision — admin approve or reject. */
export async function decideSellerApplication(
  req: Request,
  res: Response,
): Promise<void> {
  const db = getDb();
  const client = getMongoClient();
  const { id } = req.params as { id: string };
  const actorId = (req as Request & { user?: { id: string } }).user?.id;
  const body = req.body as SellerApplicationDecision;

  const doWork = async (session: ClientSession | null): Promise<void> => {
    const so = session ? { session } : {};
    const doc = await db
      .collection<SellerApplicationDoc>("seller_applications")
      .findOne({ _id: idFilter(id) }, so);
    if (!doc) {
      throw new AppError(404, "APPLICATION_NOT_FOUND", "Seller application not found");
    }
    // Roadmap Phase 8 security: an applicant can never decide their own application.
    if (idString(doc.userId) === actorId) {
      throw new AppError(403, "SELF_APPROVAL_FORBIDDEN", "You cannot decide your own seller application");
    }
    if (doc.status !== "pending") {
      throw new AppError(400, "APPLICATION_ALREADY_DECIDED", "This application has already been decided");
    }

    const targetUser = await db
      .collection<UserDoc>("user")
      .findOne({ _id: idFilter(idString(doc.userId)) }, so);
    if (!targetUser) {
      throw new AppError(404, "USER_NOT_FOUND", "Applicant user not found");
    }

    const now = new Date();
    const nextStatus: ApplicationStatus = body.decision === "approve" ? "approved" : "rejected";

    // Atomic decision: only a still-pending application can transition, so under
    // concurrent approve/reject exactly one request wins and the loser observes
    // APPLICATION_ALREADY_DECIDED instead of overwriting the first decision.
    const decisionResult = await db
      .collection<SellerApplicationDoc>("seller_applications")
      .updateOne(
        { _id: idFilter(id), status: "pending" },
        {
          $set: {
            status: nextStatus,
            decidedAt: now,
            decidedBy: actorId ?? null,
            reason: body.reason ?? null,
            updatedAt: now,
          },
        },
        so,
      );
    if (decisionResult.matchedCount === 0) {
      throw new AppError(400, "APPLICATION_ALREADY_DECIDED", "This application has already been decided");
    }

    if (body.decision === "approve") {
      // Promote exactly once: only an applicant who is still a buyer flips to
      // seller. Existing sellers stay idempotent and an admin is never demoted.
      await db
        .collection<UserDoc>("user")
        .updateOne(
          { _id: idFilter(idString(doc.userId)), role: "buyer" },
          { $set: { role: "seller", updatedAt: now } },
          so,
        );
    }
    // Rejection never touches the user document: the buyer role is preserved.
  };

  await transactional(client, doWork);

  res.status(200).json({
    application: {
      id,
      decision: body.decision,
    },
  });
}
