import type { AuthUser } from "./auth.js";

declare global {
  namespace Express {
    interface Request {
      requestId: string;
      user?: AuthUser;
      sessionId?: string;
      validatedQuery?: Record<string, unknown>;
      validatedParams?: Record<string, unknown>;
    }
  }
}

export {};
