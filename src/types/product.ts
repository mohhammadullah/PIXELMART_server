import type { ObjectId } from "mongodb";

export type ProductStatus = "draft" | "pending" | "approved" | "rejected";
export type FilePurpose = "asset" | "preview";

export interface CategoryDoc {
  _id?: ObjectId | string;
  name: string;
  slug: string;
  description: string;
  sortOrder: number;
  createdAt: Date | string;
  updatedAt: Date | string;
}

export interface FileDoc {
  _id?: ObjectId | string;
  ownerId: ObjectId | string;
  purpose: FilePurpose;
  storageProvider: "local" | "s3" | "vercel-blob";
  storageKey: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  checksumSha256: string;
  createdAt: Date | string;
}

export interface ProductDoc {
  _id?: ObjectId | string;
  sellerId: ObjectId | string;
  title: string;
  slug: string;
  summary: string;
  description: string;
  whatsIncluded: string[];
  categoryId: ObjectId | string;
  tags: string[];
  priceCents: number;
  currency: "usd";
  fileId: ObjectId | string;
  previewFileId: ObjectId | string | null;
  status: ProductStatus;
  moderationReason: string | null;
  moderatedBy: string | null;
  moderatedAt: Date | null;
  ratingAvg: number;
  ratingCount: number;
  salesCount: number;
  publishedAt: Date | null;
  createdAt: Date | string;
  updatedAt: Date | string;
}
