import type { Request, Response } from "express";

import { getDb, idFilter, idString } from "../config/db.js";
import { AppError } from "../errors/app-error.js";
import { assertOwner } from "../middleware/ownership.js";
import { readPrivateFile, savePrivateFile } from "../services/storage.service.js";
import type { FileDoc, FilePurpose, ProductDoc } from "../types/product.js";

function toFileDto(doc: FileDoc) {
  return {
    id: idString(doc._id),
    purpose: doc.purpose,
    originalName: doc.originalName,
    mimeType: doc.mimeType,
    sizeBytes: doc.sizeBytes,
    checksumSha256: doc.checksumSha256,
    createdAt: doc.createdAt,
  };
}

/** POST /api/seller/files — upload a private digital asset or preview image. */
export async function uploadSellerFile(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }

  const contentType = req.headers["content-type"];
  if (!contentType || !contentType.toLowerCase().includes("multipart/form-data")) {
    throw new AppError(400, "INVALID_CONTENT_TYPE", "Expected multipart/form-data upload");
  }
  if (!Buffer.isBuffer(req.body)) {
    throw new AppError(400, "INVALID_UPLOAD_BODY", "Expected raw multipart body");
  }

  let form: FormData;
  try {
    form = await new Response(new Uint8Array(req.body), {
      headers: { "content-type": contentType },
    }).formData();
  } catch {
    throw new AppError(400, "INVALID_MULTIPART", "Could not parse multipart upload");
  }

  const rawPurpose = form.get("purpose");
  const purpose: FilePurpose = rawPurpose === "preview" ? "preview" : "asset";
  if (rawPurpose !== null && rawPurpose !== "asset" && rawPurpose !== "preview") {
    throw new AppError(400, "INVALID_FILE_PURPOSE", "purpose must be 'asset' or 'preview'");
  }

  const uploaded = form.get("file");
  if (!(uploaded instanceof File)) {
    throw new AppError(400, "FILE_REQUIRED", "Multipart field 'file' is required");
  }

  const bytes = Buffer.from(await uploaded.arrayBuffer());
  const stored = await savePrivateFile({
    purpose,
    originalName: uploaded.name,
    mimeType: uploaded.type,
    bytes,
  });

  const now = new Date();
  const db = getDb();
  const doc: Omit<FileDoc, "_id"> = {
    ownerId: idFilter(req.user.id),
    purpose,
    storageProvider: stored.storageProvider,
    storageKey: stored.storageKey,
    originalName: stored.originalName,
    mimeType: stored.mimeType,
    sizeBytes: stored.sizeBytes,
    checksumSha256: stored.checksumSha256,
    createdAt: now,
  };

  const result = await db.collection<FileDoc>("files").insertOne(doc);

  res.status(201).json({
    file: toFileDto({ ...doc, _id: result.insertedId }),
  });
}

/** GET /api/seller/files/:id/preview — owner-gated preview image for unpublished drafts. */
export async function getSellerFilePreview(req: Request, res: Response): Promise<void> {
  if (!req.user) {
    throw new AppError(401, "UNAUTHORIZED", "Authentication required");
  }

  const { id } = req.params as { id: string };
  const fileDoc = await getDb().collection<FileDoc>("files").findOne({ _id: idFilter(id) });
  if (!fileDoc || fileDoc.purpose !== "preview") {
    throw new AppError(404, "PREVIEW_NOT_FOUND", "Preview image not found");
  }

  if (req.user.role !== "admin") {
    assertOwner(req.user.id, idString(fileDoc.ownerId));
  }

  const buffer = await readPrivateFile(fileDoc.storageProvider, fileDoc.storageKey);
  res.setHeader("Content-Type", fileDoc.mimeType);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "private, max-age=300");
  // Allow the separate frontend origin to embed owner/admin-gated preview images.
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  res.status(200).send(buffer);
}

/** GET /api/products/:id/preview - public preview image ONLY for approved products. */
export async function getPublicProductPreview(req: Request, res: Response): Promise<void> {
  const { id } = req.params as { id: string };
  const db = getDb();

  const product = await db
    .collection<ProductDoc>("products")
    .findOne({ _id: idFilter(id), status: "approved" });

  if (!product || !product.previewFileId) {
    throw new AppError(404, "PREVIEW_NOT_FOUND", "Product preview not found");
  }

  const fileDoc = await db
    .collection<FileDoc>("files")
    .findOne({ _id: idFilter(idString(product.previewFileId)), purpose: "preview" });

  if (!fileDoc) {
    throw new AppError(404, "PREVIEW_NOT_FOUND", "Product preview not found");
  }

  const buffer = await readPrivateFile(fileDoc.storageProvider, fileDoc.storageKey);
  res.setHeader("Content-Type", fileDoc.mimeType);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "public, max-age=300");
  // Allow the frontend origin to render approved public product previews.
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  res.status(200).send(buffer);
}
