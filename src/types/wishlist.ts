import type { ObjectId } from "mongodb";

export interface WishlistItemDoc {
  _id?: ObjectId | string;
  userId: ObjectId | string;
  productId: ObjectId | string;
  createdAt: Date | string;
}

export interface WishlistItemWithProduct {
  productId: string;
  addedAt: string;
  product: {
    id: string;
    title: string;
    slug: string;
    summary: string;
    category: { id: string; name: string; slug: string } | null;
    priceCents: number;
    currency: "usd";
    seller: { id: string; name: string; storeName: string } | null;
    fileInfo: { mimeType: string; sizeBytes: number } | null;
    hasPreviewImage: boolean;
    previewUrl: string | null;
    status: "draft" | "pending" | "approved" | "rejected";
    ratingAvg: number;
    ratingCount: number;
  };
}