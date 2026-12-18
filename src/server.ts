import { createServer } from "node:http";

import { createApp } from "./app.js";
import { initAuth } from "./config/auth.js";
import { ensureDefaultCategories } from "./config/categories.js";
import { closeDb, connectDb } from "./config/db.js";
import { env } from "./config/env.js";
import { ensureIndexes } from "./config/indexes.js";
import { logger } from "./config/logger.js";

let shuttingDown = false;

async function main(): Promise<void> {
  const db = await connectDb();
  await ensureIndexes(db);
  await ensureDefaultCategories(db);
  initAuth();

  const app = createApp();
  const server = createServer(app);

  server.listen(env.PORT, () => {
    logger.info("server listening", {
      port: env.PORT,
      environment: env.NODE_ENV,
    });
  });

  function shutdown(signal: string): void {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("shutting down", { signal });
    server.close(async () => {
      await closeDb();
      logger.info("server closed");
      process.exit(0);
    });
  }

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((error: unknown) => {
  logger.error("startup failed", {
    error: error instanceof Error ? error.message : String(error),
  });
  process.exit(1);
});
