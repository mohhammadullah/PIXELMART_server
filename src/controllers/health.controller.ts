import type { Request, Response } from "express";

/** Truthful liveness data only — no placeholders, no invented metrics. */
export function health(_req: Request, res: Response): void {
  res.status(200).json({
    status: "ok",
    uptimeSeconds: Math.round(process.uptime()),
    nodeVersion: process.version,
    timestamp: new Date().toISOString(),
    requestId: _req.requestId,
  });
}
