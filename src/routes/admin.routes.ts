import { Router } from "express";
import { z } from "zod";

import {
  listUsers,
  updateUserRole,
  updateUserStatus,
} from "../controllers/users.controller.js";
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
