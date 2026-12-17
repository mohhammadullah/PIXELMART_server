import { AppError } from "../errors/app-error.js";

/**
 * Ownership foundation used by product/order controllers from Phase 5 onward.
 * The resource owner id must come from the database, never from the request body.
 */
export function assertOwner(userId: string, resourceOwnerId: string): void {
  if (userId !== resourceOwnerId) {
    throw new AppError(403, "FORBIDDEN", "You do not own this resource");
  }
}
