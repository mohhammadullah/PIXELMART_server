import { Router } from "express";
import { z } from "zod";

import {
  listUsers,
  updateUserRole,
  updateUserStatus,
} from "../controllers/users.controller.js";
import {
  getAdminOrder,
  getAdminPayment,
  listAdminOrders,
  listAdminPayments,
  listAdminReviews,
  moderateAdminReview,
} from "../controllers/admin-marketplace.controller.js";
import { verifyAdmin, verifyNotBlocked } from "../middleware/verify-role.js";
import { verifyToken } from "../middleware/verify-token.js";
import { validate, commonSchemas } from "../middleware/validate.js";

export const adminRouter = Router();

adminRouter.use(verifyToken);
adminRouter.use(verifyNotBlocked);
adminRouter.use(verifyAdmin);

/** List users with optional role/status filters and pagination. */
adminRouter.get(
  "/users",
  validate(
    z.object({
      page: z.coerce.number().int().positive().default(1),
      limit: z.coerce.number().int().positive().max(100).default(20),
      role: z.enum(["buyer", "seller", "admin"]).optional(),
      status: z.enum(["active", "blocked"]).optional(),
    }),
    "query",
  ),
  listUsers,
);

/** Block or unblock a user. Last-active-admin protection is enforced in the controller. */
adminRouter.patch(
  "/users/:id/status",
  validate(z.object({ id: commonSchemas.id }), "params"),
  validate(z.object({ status: z.enum(["active", "blocked"])}), "body"),
  updateUserStatus,
);

/** Change a user's role. Last-active-admin protection is enforced in the controller. */
adminRouter.patch(
  "/users/:id/role",
  validate(z.object({ id: commonSchemas.id }), "params"),
  validate(z.object({ role: z.enum(["buyer", "seller", "admin"])}), "body"),
  updateUserRole,
);
const orderStatus = z.enum([
  "pending",
  "paid",
  "failed",
  "cancelled",
  "expired",
  "shipped",
  "out_for_delivery",
  "delivered",
]);
const reviewStatus = z.enum(["pending", "approved", "rejected", "removed"]);

/** List all orders (admin). Search by orderId or buyer email; filter by status. */
adminRouter.get(
  "/orders",
  validate(
    z.object({
      page: z.coerce.number().int().positive().default(1),
      limit: z.coerce.number().int().positive().max(100).default(20),
      status: orderStatus.optional(),
      search: z.string().trim().max(200).optional(),
    }),
    "query",
  ),
  listAdminOrders,
);

adminRouter.get(
  "/orders/:id",
  validate(z.object({ id: commonSchemas.id }), "params"),
  getAdminOrder,
);

/** List payments (admin, derived from verified order/payment records). */
adminRouter.get(
  "/payments",
  validate(
    z.object({
      page: z.coerce.number().int().positive().default(1),
      limit: z.coerce.number().int().positive().max(100).default(20),
      status: orderStatus.optional(),
      search: z.string().trim().max(200).optional(),
    }),
    "query",
  ),
  listAdminPayments,
);

adminRouter.get(
  "/payments/:id",
  validate(z.object({ id: commonSchemas.id }), "params"),
  getAdminPayment,
);

/** List reviews (admin). */
adminRouter.get(
  "/reviews",
  validate(
    z.object({
      page: z.coerce.number().int().positive().default(1),
      limit: z.coerce.number().int().positive().max(100).default(20),
      status: reviewStatus.optional(),
      search: z.string().trim().max(200).optional(),
    }),
    "query",
  ),
  listAdminReviews,
);

/** Remove/moderate a review (admin). Requires moderation reason. */
adminRouter.patch(
  "/reviews/:id/moderation",
  validate(z.object({ id: commonSchemas.id }), "params"),
  validate(z.object({ action: z.enum(["remove", "reject"]).default("remove"), reason: z.string().trim().min(3).max(500) }), "body"),
  moderateAdminReview,
);
