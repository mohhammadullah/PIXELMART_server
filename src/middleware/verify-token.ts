import type { NextFunction, Request, Response } from "express";

import { type SessionDoc, type UserDoc, getDb, idFilter, idString } from "../config/db.js";
import { AppError } from "../errors/app-error.js";
import { verifyAccessToken } from "../utils/jwt.js";

/**
 * Independent Express verification:
 * 1. verify our own signed, short-lived JWT
 * 2. confirm the originating session still exists and is unexpired
 * 3. load role and status from MongoDB — never from the token or the client
 */
export async function verifyToken(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    const header = req.headers.authorization;
    if (!header?.startsWith("Bearer ")) {
      throw new AppError(401, "UNAUTHORIZED", "A bearer token is required");
    }

    const token = header.slice("Bearer ".length).trim();
    const payload = await verifyAccessToken(token);

    const db = getDb();
    const userDoc = await db.collection<UserDoc>("user").findOne({ _id: idFilter(payload.sub) });
    if (!userDoc) {
      throw new AppError(401, "UNAUTHORIZED", "Account no longer exists");
    }

    const session = await db
      .collection<SessionDoc>("session")
      .findOne({ _id: idFilter(payload.sid), userId: idFilter(payload.sub) });
    if (!session || new Date(session.expiresAt).getTime() <= Date.now()) {
      throw new AppError(401, "UNAUTHORIZED", "Session expired or signed out");
    }

    if (userDoc.status === "blocked") {
      throw new AppError(403, "ACCOUNT_BLOCKED", "Account is blocked");
    }

    req.user = {
      id: idString(userDoc._id),
      name: userDoc.name,
      email: userDoc.email,
      role: userDoc.role,
      status: userDoc.status,
    };
    req.sessionId = payload.sid;
    next();
  } catch (error) {
    if (error instanceof AppError) {
      next(error);
      return;
    }
    next(new AppError(401, "UNAUTHORIZED", "Invalid or expired token"));
  }
}
