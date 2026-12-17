import { Router } from "express";
import { z } from "zod";

import { me, updateMe } from "../controllers/auth.controller.js";
import { verifyAdmin, verifyBuyer, verifyNotBlocked, verifySeller } from "../middleware/verify-role.js";
import { verifyToken } from "../middleware/verify-token.js";
import { validate } from "../middleware/validate.js";
export const protectedRouter = Router();

protectedRouter.use(verifyToken);
protectedRouter.use(verifyNotBlocked);

protectedRouter.get("/me", me);

/** Only `name` is accepted. Role and status cannot be changed by the account owner. */
protectedRouter.patch(
  "/me",
  validate(z.object({ name: z.string().min(1).max(80) }).strict()),
  updateMe,
);

protectedRouter.get("/buyer/ping", verifyBuyer, (_req, res) => {
  res.status(200).json({ ok: true, role: "buyer" });
});

protectedRouter.get("/seller/ping", verifySeller, (_req, res) => {
  res.status(200).json({ ok: true, role: "seller" });
});

protectedRouter.get("/admin/ping", verifyAdmin, (_req, res) => {
  res.status(200).json({ ok: true, role: "admin" });
});
