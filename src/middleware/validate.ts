import type { NextFunction, Request, Response } from "express";
import { ZodError, type ZodTypeAny, z } from "zod";

type Source = "body" | "query" | "params";

/** Request-validation foundation. Business routes adopt this from Phase 2. */
export function validate(schema: ZodTypeAny, source: Source = "body") {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const result = schema.safeParse(req[source]);
    if (!result.success) {
      next(result.error);
      return;
    }
    // Express 5 exposes req.query and req.params as getter-only properties,
    // so store validated data on req.validatedQuery/req.validatedParams for query/params.
    if (source === "body") {
      req.body = result.data;
    } else if (source === "query") {
      req.validatedQuery = result.data;
    } else if (source === "params") {
      req.validatedParams = result.data;
    }
    next();
  };
}

export const commonSchemas = {
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "Invalid identifier"),
  pagination: z.object({
    page: z.coerce.number().int().positive().default(1),
    limit: z.coerce.number().int().positive().max(100).default(20),
  }),
};

export { ZodError };
