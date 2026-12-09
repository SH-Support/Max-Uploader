import "dotenv/config";
import cron from "node-cron";
import fs from "node:fs/promises";
import path from "node:path";
import { createBot } from "./bot.js";
import { initializeDatabases, closeDatabases } from "./db.js";
import { createDownloadServer } from "./server.js";
import { runBackup } from "./backup.js";
import { initializeObjectStorage } from "./storage.js";

const required = ["BOT_TOKEN", "DATABASE_URL", "STORAGE_DATABASE_URL", "APP_SECRET"];
const missing = required.filter((key) => !process.env[key]);
if (missing.length) throw new Error(`Missing required environment variables: ${missing.join(", ")}`);

const storageDir = path.resolve(process.env.STORAGE_DIR || "/app/storage");
await fs.mkdir(path.join(storageDir, "uploads"), { recursive: true });
await fs.mkdir(path.join(storageDir, "backups"), { recursive: true });
await initializeDatabases();
await initializeObjectStorage();

const bot = createBot(process.env.BOT_TOKEN);
const app = createDownloadServer(bot);
const port = Number(process.env.PORT || 3000);
const server = app.listen(port, "0.0.0.0", () => console.log(`[http] listening on ${port}`));
void bot.start({ onStart: (info) => console.log(`[telegram] @${info.username} started`) })
  .catch((error) => console.error("[telegram] polling failed:", error));

cron.schedule("20 3 * * *", () => {
  runBackup().catch((error) => console.error("[backup] daily backup failed:", error));
}, { timezone: "Etc/UTC" });

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[system] ${signal} received; shutting down`);
  bot.stop();
  await new Promise((resolve) => server.close(resolve));
  await closeDatabases();
  process.exit(0);
}
process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
