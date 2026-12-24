import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { del as blobDel, get as blobGet, list as blobList, put as blobPut } from "@vercel/blob";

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

function validateStorageKey(storageKey: string): void {
  if (
    !storageKey ||
    storageKey.includes("..") ||
    path.isAbsolute(storageKey) ||
    !/^(asset|preview)\/[A-Za-z0-9-]+\.[a-z0-9]+$/.test(storageKey)
  ) {
    throw new AppError(400, "INVALID_STORAGE_KEY", "Invalid storage key");
  }
}

function getS3Config(): { bucket: string; region: string; endpoint?: string; accessKeyId: string; secretAccessKey: string; forcePathStyle: boolean } {
  const cfg = env as unknown as Record<string, unknown>;
  const pick = (k: string) => {
    const v = process.env[k];
    if (typeof v === "string" && v.length > 0) return v;
    const c = cfg[k];
    return typeof c === "string" ? c : "";
  };
  const bucket = pick("STORAGE_S3_BUCKET");
  const region = pick("STORAGE_S3_REGION");
  const endpointRaw = pick("STORAGE_S3_ENDPOINT");
  const accessKeyId = pick("AWS_ACCESS_KEY_ID");
  const secretAccessKey = pick("AWS_SECRET_ACCESS_KEY");
  const forcePathStyle = process.env.STORAGE_S3_FORCE_PATH_STYLE === "true" || cfg.STORAGE_S3_FORCE_PATH_STYLE === true;
  if (!bucket || !region || !accessKeyId || !secretAccessKey) {
    throw new AppError(503, "STORAGE_NOT_CONFIGURED", "Durable object storage is not configured");
  }
  return endpointRaw
    ? { bucket, region, endpoint: endpointRaw, accessKeyId, secretAccessKey, forcePathStyle }
    : { bucket, region, accessKeyId, secretAccessKey, forcePathStyle };
}

type S3Sender = { send: (cmd: unknown) => Promise<unknown> };
let s3Client: S3Sender | null = null;
function getS3Client(): { client: S3Sender; bucket: string } {
  const cfg = getS3Config();
  if (!s3Client) {
    s3Client = new S3Client({
      region: cfg.region,
      ...(cfg.endpoint ? { endpoint: cfg.endpoint } : {}),
      forcePathStyle: cfg.forcePathStyle,
      credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
    }) as unknown as S3Sender;
  }
  return { client: s3Client, bucket: cfg.bucket };
}

export function _resetS3ClientForTests(): void {
  s3Client = null;
}
export function _setS3ClientForTests(client: S3Sender | null): void {
  s3Client = client;
}

// ---------------------------------------------------------------------------
// Vercel Blob Hobby private storage (no payment method, no overage charges;
// exceeding the free Hobby allowance blocks Blob access for 30 days instead of
// billing). A server-side quota keeps uploads safely below that hard cap.
// ---------------------------------------------------------------------------

type VercelBlobSender = {
  put: (
    pathname: string,
    body: Buffer,
    options: {
      access: "private";
      addRandomSuffix: false;
      allowOverwrite: false;
      contentType: string;
      token: string;
    },
  ) => Promise<unknown>;
  get: (
    pathname: string,
    options: { access: "private"; token: string },
  ) => Promise<{ stream?: ReadableStream<Uint8Array> | null } | null>;
  del: (pathname: string, options: { token: string }) => Promise<void>;
  list: (options: { token: string }) => Promise<{
    blobs: Array<{ pathname: string; size: number }>;
    hasMore?: boolean;
    cursor?: string;
  }>;
};

let vercelBlobClient: VercelBlobSender | null = null;

export function _resetVercelBlobClientForTests(): void {
  vercelBlobClient = null;
}
export function _setVercelBlobClientForTests(client: VercelBlobSender | null): void {
  vercelBlobClient = client;
}

function getVercelBlobClient(): { client: VercelBlobSender; token: string } {
  const token = process.env.BLOB_READ_WRITE_TOKEN ?? env.BLOB_READ_WRITE_TOKEN;
  if (!token) {
    throw new AppError(503, "STORAGE_NOT_CONFIGURED", "Durable object storage is not configured");
  }
  return {
    token,
    client: vercelBlobClient ?? {
      put: (pathname, body, options) => blobPut(pathname, body, options),
      get: (pathname, options) => blobGet(pathname, options),
      del: (pathname, options) => blobDel(pathname, options),
      list: (options) => blobList(options),
    },
  };
}

function getVercelBlobQuotaBytes(): number {
  const raw = process.env.STORAGE_BLOB_QUOTA_BYTES;
  const parsed = raw ? Number(raw) : env.STORAGE_BLOB_QUOTA_BYTES;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 512 * 1024 * 1024;
}

async function getVercelBlobUsedBytes(client: VercelBlobSender, token: string): Promise<number> {
  let used = 0;
  let cursor: string | undefined;
  let hasMore = true;
  while (hasMore) {
    const page = await client.list({ token, ...(cursor ? { cursor } : {}) });
    for (const blob of page.blobs) used += blob.size;
    hasMore = Boolean(page.hasMore && page.cursor);
    cursor = page.cursor;
  }
  return used;
}

async function webStreamToBuffer(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value?.length) chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c)));
}

async function bodyToBuffer(body: unknown): Promise<Buffer> {
  if (!body) throw new AppError(404, "FILE_NOT_FOUND", "Stored file could not be located");
  const b = body as { transformToByteArray?: () => Promise<Uint8Array>; on?: (ev: string, cb: (...args: unknown[]) => void) => void };
  if (typeof b.transformToByteArray === "function") {
    const arr = await b.transformToByteArray();
    return Buffer.from(arr);
  }
  // Node readable stream fallback
  if (typeof b.on === "function") {
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      (b as NodeJS.ReadableStream).on("data", (c: Buffer) => chunks.push(Buffer.from(c)));
      (b as NodeJS.ReadableStream).on("end", () => resolve());
      (b as NodeJS.ReadableStream).on("error", (e) => reject(e));
    });
    return Buffer.concat(chunks);
  }
  throw new AppError(404, "FILE_NOT_FOUND", "Stored file could not be located");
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
  storageProvider: "local" | "s3" | "vercel-blob";
  storageKey: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  checksumSha256: string;
}> {
  const { safeName, ext, normalizedMime } = validateUploadedFile({
    purpose: input.purpose,
    originalName: input.originalName,
    mimeType: input.mimeType,
    sizeBytes: input.bytes.byteLength,
  });

  const storageKey = `${input.purpose}/${randomUUID()}${ext}`;
  const checksumSha256 = createHash("sha256").update(input.bytes).digest("hex");

  const rawProvider = process.env.STORAGE_PROVIDER;
  const provider: "local" | "s3" | "vercel-blob" =
    rawProvider === "s3" || rawProvider === "local" || rawProvider === "vercel-blob"
      ? rawProvider
      : env.STORAGE_PROVIDER;
  if (provider === "s3") {
    validateStorageKey(storageKey);
    const { client, bucket } = getS3Client();
    try {
      await client.send(new PutObjectCommand({
        Bucket: bucket,
        Key: storageKey,
        Body: input.bytes,
        ContentType: normalizedMime,
        ContentLength: input.bytes.byteLength,
        Metadata: { purpose: input.purpose, checksumsha256: checksumSha256 },
      }));
    } catch {
      throw new AppError(503, "STORAGE_UNAVAILABLE", "Could not store file in object storage");
    }
    return {
      storageProvider: "s3",
      storageKey,
      originalName: safeName,
      mimeType: normalizedMime,
      sizeBytes: input.bytes.byteLength,
      checksumSha256,
    };
  }

  if (provider === "vercel-blob") {
    validateStorageKey(storageKey);
    const { client, token } = getVercelBlobClient();
    let used: number;
    try {
      used = await getVercelBlobUsedBytes(client, token);
    } catch {
      throw new AppError(503, "STORAGE_UNAVAILABLE", "Could not check object storage quota");
    }
    const quota = getVercelBlobQuotaBytes();
    if (used + input.bytes.byteLength > quota) {
      throw new AppError(413, "STORAGE_QUOTA_EXCEEDED", "Storage quota exceeded; remove unused files before uploading");
    }
    try {
      await client.put(storageKey, input.bytes, {
        access: "private",
        addRandomSuffix: false,
        allowOverwrite: false,
        contentType: normalizedMime,
        token,
      });
    } catch {
      throw new AppError(503, "STORAGE_UNAVAILABLE", "Could not store file in object storage");
    }
    return {
      storageProvider: "vercel-blob",
      storageKey,
      originalName: safeName,
      mimeType: normalizedMime,
      sizeBytes: input.bytes.byteLength,
      checksumSha256,
    };
  }

  const targetPath = resolveSafeLocalPath(storageKey);
  await mkdir(path.dirname(targetPath), { recursive: true });
  await writeFile(targetPath, input.bytes, { flag: "wx" });

  return {
    storageProvider: "local",
    storageKey,
    originalName: safeName,
    mimeType: normalizedMime,
    sizeBytes: input.bytes.byteLength,
    checksumSha256,
  };
}

export async function readPrivateFile(
  storageProvider: "local" | "s3" | "vercel-blob",
  storageKey: string,
): Promise<Buffer> {
  validateStorageKey(storageKey);
  if (storageProvider === "vercel-blob") {
    const { client, token } = getVercelBlobClient();
    let result: { stream?: ReadableStream<Uint8Array> | null } | null;
    try {
      result = await client.get(storageKey, { access: "private", token });
    } catch {
      throw new AppError(503, "STORAGE_UNAVAILABLE", "Could not read file from object storage");
    }
    if (!result?.stream) {
      throw new AppError(404, "FILE_NOT_FOUND", "Stored file could not be located");
    }
    return await webStreamToBuffer(result.stream);
  }
  if (storageProvider === "s3") {
    const { client, bucket } = getS3Client();
    try {
      const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: storageKey })) as { Body?: unknown };
      return await bodyToBuffer(out.Body);
    } catch (error) {
      if (error instanceof AppError) throw error;
      const name = (error as { name?: string })?.name ?? "";
      const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
      if (name === "NoSuchKey" || name === "NotFound" || status === 404) {
        throw new AppError(404, "FILE_NOT_FOUND", "Stored file could not be located");
      }
      throw new AppError(503, "STORAGE_UNAVAILABLE", "Could not read file from object storage");
    }
  }
  const targetPath = resolveSafeLocalPath(storageKey);
  try {
    return await readFile(targetPath);
  } catch {
    throw new AppError(404, "FILE_NOT_FOUND", "Stored file could not be located");
  }
}

/** Remove a private stored object (used for safe cleanup of orphaned uploads). */
export async function deletePrivateFile(
  storageProvider: "local" | "s3" | "vercel-blob",
  storageKey: string,
): Promise<void> {
  validateStorageKey(storageKey);
  if (storageProvider === "vercel-blob") {
    const { client, token } = getVercelBlobClient();
    try {
      await client.del(storageKey, { token });
    } catch {
      throw new AppError(503, "STORAGE_UNAVAILABLE", "Could not delete file from object storage");
    }
    return;
  }
  if (storageProvider === "s3") {
    const { client, bucket } = getS3Client();
    try {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: storageKey }));
    } catch {
      throw new AppError(503, "STORAGE_UNAVAILABLE", "Could not delete file from object storage");
    }
    return;
  }
  const targetPath = resolveSafeLocalPath(storageKey);
  const { unlink } = await import("node:fs/promises");
  try {
    await unlink(targetPath);
  } catch {
    throw new AppError(404, "FILE_NOT_FOUND", "Stored file could not be located");
  }
}
