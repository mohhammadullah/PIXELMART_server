import { z } from "zod";

export const orderCreateSchema = z.object({
  buyerId: z.string().regex(/^[0-9a-fA-F]{24}$/, "Invalid buyer id"),
  sellerId: z.string().regex(/^[0-9a-fA-F]{24}$/, "Invalid seller id"),
  productId: z.string().regex(/^[0-9a-fA-F]{24}$/, "Invalid product id"),
  amountCents: z.number().int().positive("Amount must be a positive number of cents"),
});

export type OrderCreateInput = z.infer<typeof orderCreateSchema>;

export const orderStatusSchema = z.enum(["pending", "paid", "failed", "cancelled", "expired"]);

export type OrderStatus = z.infer<typeof orderStatusSchema>;

export type OrderDoc = {
  _id?: string;
  buyerId: string;
  sellerId: string;
  productId: string;
  amountCents: number;
  commissionCents: number;
  sellerShareCents: number;
  status: OrderStatus;
  stripeCheckoutSessionId?: string;
  stripePaymentIntentId?: string;
  createdAt: Date;
  updatedAt: Date;
};