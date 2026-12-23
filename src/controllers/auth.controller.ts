import type { Request, Response } from "express";

import { getAuth } from "../config/auth.js";
import { type UserDoc, getDb, idFilter } from "../config/db.js";
import { AppError } from "../errors/app-error.js";
import { issueAccessToken } from "../utils/jwt.js";

function toHeaders(source: Request["headers"]): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

/** Verifies the Better Auth session server-side, then issues our own JWT. */
export async function sessionToken(req: Request, res: Response): Promise<void> {
  const session = await getAuth().api.getSession({ headers: toHeaders(req.headers) });
  if (!session) {
    throw new AppError(401, "UNAUTHORIZED", "No active session");
  }

  const user = session.user as unknown as {
    id: string;
    name: string;
    email: string;
    role?: string;
    status?: string;
    image?: string | null;
  };

  const token = await issueAccessToken(user.id, session.session.id);
  res.status(200).json({
    token,
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role ?? "buyer",
      status: user.status ?? "active",
      image: user.image ?? null,
    },
  });
}

type AuthenticatedRequest = Request & {
  user: { id: string; name: string; email: string; role: string; status: string };
};

export function me(req: Request, res: Response): void {
  res.status(200).json({ user: (req as AuthenticatedRequest).user });
}

export async function updateMe(req: Request, res: Response): Promise<void> {
  const { name } = req.body as { name: string };
  const user = (req as AuthenticatedRequest).user;

  await getDb()
    .collection<UserDoc>("user")
    .updateOne({ _id: idFilter(user.id) }, { $set: { name, updatedAt: new Date() } });

  res.status(200).json({ user: { ...user, name } });
}
