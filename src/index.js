import "dotenv/config";
import { createBot } from "./bot.js";
import { initializeDatabases, closeDatabases } from "./db.js";
import { createDownloadServer } from "./server.js";

const required = ["BOT_TOKEN", "DATABASE_URL", "STORAGE_DATABASE_URL", "APP_SECRET"];
const missing = required.filter((key) => !process.env[key]);
if (missing.length) throw new Error(`Missing required environment variables: ${missing.join(", ")}`);

await initializeDatabases();

const app = createDownloadServer();
const port = Number(process.env.PORT ?? 3000);
const server = app.listen(port, "0.0.0.0", () => console.log(`[http] listening on ${port}`));

const bot = createBot(process.env.BOT_TOKEN);
bot.start({ onStart: (info) => console.log(`[telegram] @${info.username} started`) });

async function shutdown(signal) {
  console.log(`[system] ${signal} received; shutting down`);
  bot.stop();
  server.close();
  await closeDatabases();
  process.exit(0);
}
process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
