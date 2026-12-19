import { z } from "zod";

export const reviewCreateSchema = z
  .object({
    buyerId: z.string().regex(/^[0-9a-fA-F]{24}$/, "Invalid buyer id"),
    sellerId: z.string().regex(/^[0-9a-fA-F]{24}$/, "Invalid seller id"),
    productId: z.string().regex(/^[0-9a-fA-F]{24}$/, "Invalid product id"),
    rating: z.number().int().min(1).max(5, "Rating must be between 1 and 5"),
    title: z.string().trim().min(1, "Title is required").max(200),
    content: z.string().trim().min(1, "Review content is required").max(1000),
  })
  .strict();

export type ReviewCreateInput = z.infer<typeof reviewCreateSchema>;

export const reviewStatusSchema = z.enum(["pending", "approved", "rejected"]);

export type ReviewStatus = z.infer<typeof reviewStatusSchema>;

export type ReviewDoc = {
  _id?: string;
  buyerId: string;
  sellerId: string;
  productId: string;
  rating: number;
  title: string;
  content: string;
  status: ReviewStatus;
  createdAt: Date;
  updatedAt: Date;
};