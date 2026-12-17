import { randomUUID } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";

import { env } from "../config/env.js";

const secret = new TextEncoder().encode(env.JWT_SECRET);

export type AccessTokenPayload = {
  sub: string;
  sid: string;
  jti: string;
  iss: string;
  aud: string;
};

/** Short-lived bearer token derived from a server-verified Better Auth session. */
export async function issueAccessToken(userId: string, sessionId: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);

  return new SignJWT({ sid: sessionId, jti: randomUUID() })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setSubject(userId)
    .setIssuer(env.JWT_ISSUER)
    .setAudience(env.JWT_AUDIENCE)
    .setIssuedAt(now)
    .setExpirationTime(now + env.JWT_TTL_SECONDS)
    .sign(secret);
}

export async function verifyAccessToken(token: string): Promise<AccessTokenPayload> {
  const { payload } = await jwtVerify(token, secret, {
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE,
    algorithms: ["HS256"],
  });

  if (typeof payload.sub !== "string" || typeof payload.sid !== "string") {
    throw new Error("Missing subject or session id");
  }

  return {
    sub: payload.sub,
    sid: payload.sid,
    jti: typeof payload.jti === "string" ? payload.jti : "",
    iss: typeof payload.iss === "string" ? payload.iss : "",
    aud: Array.isArray(payload.aud) ? payload.aud.join(",") : String(payload.aud ?? ""),
  };
}
