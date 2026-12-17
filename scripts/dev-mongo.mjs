/** Local development MongoDB (standalone, in-memory, ephemeral). Not for production. */
import { MongoMemoryServer } from "mongodb-memory-server";

const mongo = await MongoMemoryServer.create({
  instance: { port: Number(process.env.DEV_MONGO_PORT ?? 27017), dbName: "pixelmart" },
});

console.log("DEV_MONGO_READY", mongo.getUri());

async function stop() {
  await mongo.stop();
  process.exit(0);
}

process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
setInterval(() => undefined, 60_000);
