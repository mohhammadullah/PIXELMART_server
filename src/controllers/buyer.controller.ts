import type { Request, Response } from "express";

import { getDb, idFilter } from "../config/db.js";
import { AppError } from "../errors/app-error.js";

export async function getDashboardStats(req: Request, res: Response): Promise<void> {
  if (!req.user) throw new AppError(401, "UNAUTHORIZED", "Authentication required");

  const db = getDb();
  const userId = idFilter(req.user.id);

  // Get wishlist count
  const wishlistCount = await db.collection("wishlist").countDocuments({ userId });

  // Get purchase count (orders where user is buyer and order is completed/paid)
  // Since orders collection might not exist yet, we'll return 0 for now
  const purchaseCount = 0;

  // Get review count (reviews written by this user)
  // Since reviews collection might not exist yet, we'll return 0 for now
  const reviewCount = 0;

  res.status(200).json({
    wishlistCount,
    purchaseCount,
    reviewCount,
  });
}