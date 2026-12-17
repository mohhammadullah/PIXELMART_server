import type { ClientSession } from "mongodb";
import type { Request, Response } from "express";

import { env } from "../config/env.js";
import { type UserDoc, getDb, getMongoClient, idFilter, idString } from "../config/db.js";
import { AppError } from "../errors/app-error.js";

type Role = "buyer" | "seller" | "admin";

const ROLE_FILTER = {
  buyer: { $eq: "buyer" },
  seller: { $eq: "seller" },
  admin: { $eq: "admin" },
} as const;

export async function listUsers(
  req: Request,
  res: Response,
): Promise<void> {
  const db = getDb();
  const page = Math.max(1, Number(req.query.page ?? 1));
  const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 20)));
  const skip = (page - 1) * limit;

  const role = req.query.role as Role | undefined;
  const status = req.query.status as "active" | "blocked" | undefined;

  const filter: Record<string, unknown> = {};
  if (role) filter.role = ROLE_FILTER[role];
  if (status) filter.status = { $eq: status };

  const [users, total] = await Promise.all([
    db
      .collection<UserDoc>("user")
      .find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .toArray(),
    db.collection<UserDoc>("user").countDocuments(filter),
  ]);

  res.status(200).json({
    users: users.map((user) => ({
      id: idString(user._id),
      name: user.name,
      email: user.email,
      role: user.role,
      status: user.status,
      createdAt: user.createdAt,
    })),
    total,
    page,
    limit,
  });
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

export async function updateUserStatus(
  req: Request,
  res: Response,
): Promise<void> {
  const db = getDb();
  const client = getMongoClient();
  const { id } = req.params as { id: string };
  const { status } = req.body as { status: "active" | "blocked" };
  const actorId = (req as Request & { user?: { id: string } }).user?.id;

  if (!id || typeof id !== "string") {
    throw new AppError(400, "VALIDATION_ERROR", "User id is required");
  }

  if (status !== "active" && status !== "blocked") {
    throw new AppError(400, "VALIDATION_ERROR", "Status must be active or blocked");
  }

  const doWork = async (session: ClientSession | null): Promise<void> => {
    const so = session ? { session } : {};
    const targetUser = await db
      .collection<UserDoc>("user")
      .findOne({ _id: idFilter(id) }, so);
    if (!targetUser) {
      throw new AppError(404, "USER_NOT_FOUND", "User not found");
    }

    // Last-active-admin protection: if the target is an admin being blocked,
    // ensure at least one other active admin remains.
    //
    // NOTE (concurrency): this is a check-then-act across documents
    // (countDocuments then updateOne). MongoDB transactions (used when
    // MONGO_TRANSACTIONS=true on a replica set) serialize same-document
    // writes, but a truly concurrent "demote/block the last two admins"
    // race cannot be fully eliminated without cross-document locking.
    // Production should run with MONGO_TRANSACTIONS=true. The check is
    // intentionally kept before the mutation so the system can never be
    // left with zero active administrators as a result of a single request.
    if (
      status === "blocked" &&
      targetUser.role === "admin" &&
      targetUser.status === "active"
    ) {
      const activeAdmins = await db
        .collection<UserDoc>("user")
        .countDocuments(
          {
            role: "admin",
            status: "active",
            _id: { $ne: targetUser._id },
          },
          so,
        );
      if (activeAdmins === 0) {
        throw new AppError(
          403,
          "CANNOT_DEMOTE_BLOCK_LAST_ADMIN",
          "Cannot block the last active administrator",
        );
      }
    }

    // Cannot block yourself.
    if (actorId && idString(targetUser._id) === actorId) {
      throw new AppError(403, "FORBIDDEN", "You cannot block your own account");
    }

    await db
      .collection<UserDoc>("user")
      .updateOne(
        { _id: idFilter(id) },
        { $set: { status, updatedAt: new Date() } },
        so,
      );
  };

  await transactional(client, doWork);

  res.status(200).json({
    user: { id, status },
  });
}

export async function updateUserRole(
  req: Request,
  res: Response,
): Promise<void> {
  const db = getDb();
  const client = getMongoClient();
  const { id } = req.params as { id: string };
  const { role } = req.body as { role: Role };
  const actorId = (req as Request & { user?: { id: string } }).user?.id;

  if (!id || typeof id !== "string") {
    throw new AppError(400, "VALIDATION_ERROR", "User id is required");
  }

  if (!["buyer", "seller", "admin"].includes(role)) {
    throw new AppError(400, "VALIDATION_ERROR", "Role must be buyer, seller or admin");
  }

  const doWork = async (session: ClientSession | null): Promise<void> => {
    const so = session ? { session } : {};
    const targetUser = await db
      .collection<UserDoc>("user")
      .findOne({ _id: idFilter(id) }, so);
    if (!targetUser) {
      throw new AppError(404, "USER_NOT_FOUND", "User not found");
    }

    // Last-active-admin protection: demoting the last active admin leaves no
    // active administrator. Checked before self-modification so that a sole
    // admin demoting itself is reported as CANNOT_DEMOTE_BLOCK_LAST_ADMIN
    // rather than a generic FORBIDDEN.
    if (
      role !== "admin" &&
      targetUser.role === "admin" &&
      targetUser.status === "active"
    ) {
      const activeAdmins = await db
        .collection<UserDoc>("user")
        .countDocuments(
          {
            role: "admin",
            status: "active",
            _id: { $ne: targetUser._id },
          },
          so,
        );
      if (activeAdmins === 0) {
        throw new AppError(
          403,
          "CANNOT_DEMOTE_BLOCK_LAST_ADMIN",
          "Cannot demote the last active administrator",
        );
      }
    }

    // Cannot change your own role.
    if (actorId && idString(targetUser._id) === actorId) {
      throw new AppError(403, "FORBIDDEN", "You cannot change your own role");
    }

    await db
      .collection<UserDoc>("user")
      .updateOne(
        { _id: idFilter(id) },
        { $set: { role, updatedAt: new Date() } },
        so,
      );
  };

  await transactional(client, doWork);

  res.status(200).json({
    user: { id, role },
  });
}
