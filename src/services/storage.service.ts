import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { env } from "../config/env.js";
import { AppError } from "../errors/app-error.js";
import type { FilePurpose } from "../types/product.js";

export const MAX_ASSET_BYTES = 25 * 1024 * 1024;
export const MAX_PREVIEW_BYTES = 5 * 1024 * 1024;

const ASSET_ALLOWLIST: Record<string, string[]> = {
  ".zip": ["application/zip", "application/x-zip-compressed", "application/octet-stream"],
  ".pdf": ["application/pdf"],
  ".json": ["application/json", "text/plain"],
  ".md": ["text/markdown", "text/plain"],
  ".txt": ["text/plain"],
  ".png": ["image/png"],
  ".jpg": ["image/jpeg"],
  ".jpeg": ["image/jpeg"],
  ".webp": ["image/webp"],
  ".svg": ["image/svg+xml"],
  ".woff2": ["font/woff2", "application/font-woff2", "application/octet-stream"],
  ".ttf": ["font/ttf", "application/x-font-ttf", "application/octet-stream"],
  ".otf": ["font/otf", "application/x-font-opentype", "application/octet-stream"],
  ".fig": ["application/octet-stream"],
  ".sketch": ["application/octet-stream"],
};

const PREVIEW_ALLOWLIST: Record<string, string[]> = {
  ".png": ["image/png"],
  ".jpg": ["image/jpeg"],
  ".jpeg": ["image/jpeg"],
  ".webp": ["image/webp"],
};

const CANONICAL_MIME: Record<string, string> = {
  ".zip": "application/zip",
  ".pdf": "application/pdf",
  ".json": "application/json",
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".fig": "application/octet-stream",
  ".sketch": "application/octet-stream",
};

function sanitizeOriginalName(rawName: string): string {
  const base = path.basename(rawName).trim();
  const cleaned = base.replace(/[^A-Za-z0-9._ -]/g, "_").replace(/\s+/g, " ").trim();
  return (cleaned || "upload.bin").slice(0, 140);
}

function resolveSafeLocalPath(storageKey: string): string {
  if (
    !storageKey ||
    storageKey.includes("..") ||
    path.isAbsolute(storageKey) ||
    !/^(asset|preview)\/[A-Za-z0-9-]+\.[a-z0-9]+$/.test(storageKey)
  ) {
    throw new AppError(400, "INVALID_STORAGE_KEY", "Invalid storage key");
  }
  const baseDir = path.resolve(env.STORAGE_LOCAL_DIR);
  const target = path.resolve(baseDir, storageKey);
  if (!target.startsWith(`${baseDir}${path.sep}`)) {
    throw new AppError(400, "INVALID_STORAGE_KEY", "Invalid storage path");
  }
  return target;
}

export function validateUploadedFile(input: {
  purpose: FilePurpose;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
}): { safeName: string; ext: string; normalizedMime: string } {
  const maxBytes = input.purpose === "preview" ? MAX_PREVIEW_BYTES : MAX_ASSET_BYTES;
  if (input.sizeBytes <= 0) {
    throw new AppError(400, "EMPTY_FILE", "Uploaded file cannot be empty");
  }
  if (input.sizeBytes > maxBytes) {
    throw new AppError(
      400,
      "FILE_TOO_LARGE",
      `File exceeds maximum size of ${Math.round(maxBytes / (1024 * 1024))} MB`,
    );
  }

  const safeName = sanitizeOriginalName(input.originalName);
  const ext = path.extname(safeName).toLowerCase();
  const allowlist = input.purpose === "preview" ? PREVIEW_ALLOWLIST : ASSET_ALLOWLIST;
  const allowedMimes = allowlist[ext];
  if (!allowedMimes) {
    throw new AppError(
      400,
      "UNSUPPORTED_FILE_TYPE",
      input.purpose === "preview"
        ? "Preview image must be PNG, JPEG, or WebP"
        : `Unsupported file extension "${ext || "unknown"}"`,
    );
  }

  const incomingMime = input.mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (incomingMime && !allowedMimes.includes(incomingMime)) {
    throw new AppError(
      400,
      "UNSUPPORTED_MIME_TYPE",
      `MIME type "${incomingMime}" does not match allowed types for ${ext}`,
    );
  }

  return {
    safeName,
    ext,
    normalizedMime: CANONICAL_MIME[ext] ?? allowedMimes[0] ?? "application/octet-stream",
  };
}

export async function savePrivateFile(input: {
  purpose: FilePurpose;
  originalName: string;
  mimeType: string;
  bytes: Buffer;
}): Promise<{
  storageProvider: "local" | "s3";
  storageKey: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  checksumSha256: string;
}> {
  if (env.STORAGE_PROVIDER === "s3") {
    throw new AppError(
      503,
      "STORAGE_NOT_IMPLEMENTED",
      "Durable S3/R2 storage provider is not implemented in this build",
    );
  }

  const { safeName, ext, normalizedMime } = validateUploadedFile({
    purpose: input.purpose,
    originalName: input.originalName,
    mimeType: input.mimeType,
    sizeBytes: input.bytes.byteLength,
  });

  const storageKey = `${input.purpose}/${randomUUID()}${ext}`;
  const targetPath = resolveSafeLocalPath(storageKey);

  await mkdir(path.dirname(targetPath), { recursive: true });
  await writeFile(targetPath, input.bytes, { flag: "wx" });

  const checksumSha256 = createHash("sha256").update(input.bytes).digest("hex");

  return {
    storageProvider: "local",
    storageKey,
    originalName: safeName,
    mimeType: normalizedMime,
    sizeBytes: input.bytes.byteLength,
    checksumSha256,
  };
}

export async function readPrivateFile(storageProvider: "local" | "s3", storageKey: string): Promise<Buffer> {
  if (storageProvider === "s3") {
    throw new AppError(
      503,
      "STORAGE_NOT_IMPLEMENTED",
      "Durable S3/R2 storage provider is not implemented in this build",
    );
  }
  const targetPath = resolveSafeLocalPath(storageKey);
  try {
    return await readFile(targetPath);
  } catch {
    throw new AppError(404, "FILE_NOT_FOUND", "Stored file could not be located");
  }
}
