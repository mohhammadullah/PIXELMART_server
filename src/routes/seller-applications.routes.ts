import { Router } from "express";
import { z } from "zod";

import {
  createSellerApplication,
  getMySellerApplication,
  updateMySellerApplication,
  listSellerApplications,
  getSellerApplication,
  decideSellerApplication,
} from "../controllers/sellers.controller.js";
import { verifyAdmin, verifyBuyer, verifyNotBlocked } from "../middleware/verify-role.js";
import { verifyToken } from "../middleware/verify-token.js";
import { validate, commonSchemas } from "../middleware/validate.js";

/**
 * Routes mounted under /api (after protectedRouter's verifyToken + verifyNotBlocked).
 * Only buyers can apply; buyers and sellers can view/update their own application.
 */
export const sellerApplicationsRouter = Router();

sellerApplicationsRouter.post(
  "/seller-applications",
  verifyBuyer,
  validate(
    z.object({
      businessName: z.string().min(2).max(100),
      businessDescription: z.string().min(10).max(1000),
    }).strict(),
    "body",
  ),
  createSellerApplication,
);

sellerApplicationsRouter.get("/seller-applications/me", getMySellerApplication);

sellerApplicationsRouter.patch(
  "/seller-applications/me",
  validate(
    z
      .object({
        businessName: z.string().min(2).max(100).optional(),
        businessDescription: z.string().min(10).max(1000).optional(),
      })
      .strict()
      .refine(
        (data) => data.businessName !== undefined || data.businessDescription !== undefined,
        { message: "At least one field is required" },
      ),
    "body",
  ),
  updateMySellerApplication,
);

/**
 * Routes mounted under /api/admin. Self-protected (defense in depth).
 */
export const adminSellerApplicationsRouter = Router();

adminSellerApplicationsRouter.use(verifyToken);
adminSellerApplicationsRouter.use(verifyNotBlocked);
adminSellerApplicationsRouter.use(verifyAdmin);

adminSellerApplicationsRouter.get(
  "/seller-applications",
  validate(
    z.object({
      page: z.coerce.number().int().positive().default(1),
      limit: z.coerce.number().int().positive().max(100).default(20),
      status: z.enum(["pending", "approved", "rejected"]).optional(),
    }),
    "query",
  ),
  listSellerApplications,
);

adminSellerApplicationsRouter.get(
  "/seller-applications/:id",
  validate(z.object({ id: commonSchemas.id }), "params"),
  getSellerApplication,
);

adminSellerApplicationsRouter.patch(
  "/seller-applications/:id/decision",
  validate(z.object({ id: commonSchemas.id }), "params"),
  validate(
    z.object({
      decision: z.enum(["approve", "reject"]),
      reason: z.string().max(500).optional().default(""),
    }).strict(),
    "body",
  ),
  decideSellerApplication,
);
