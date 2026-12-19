import type { NextFunction, Request, Response } from "express";

import { AppError } from "../errors/app-error.js";
import type { Role } from "../types/auth.js";

/** Deny by default. Roles always come from the database-backed req.user. */
export function requireRoles(...allowed: Role[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(new AppError(401, "UNAUTHORIZED", "Authentication required"));
      return;
    }
    if (!allowed.includes(req.user.role)) {
      next(new AppError(403, "FORBIDDEN", "Insufficient role"));
      return;
    }
    next();
  };
}

export const verifyBuyer = requireRoles("buyer", "seller", "admin");
export const verifyBuyerOnly = requireRoles("buyer");
export const verifySeller = requireRoles("seller", "admin");
export const verifyAdmin = requireRoles("admin");

export function verifyNotBlocked(req: Request, _res: Response, next: NextFunction): void {
  if (req.user?.status === "blocked") {
    next(new AppError(403, "ACCOUNT_BLOCKED", "Account is blocked"));
    return;
  }
  next();
}
