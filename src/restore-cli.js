import "dotenv/config";
import { restoreLatestBackup } from "./backup.js";

const required = ["DATABASE_URL", "STORAGE_DATABASE_URL"];
const missing = required.filter((key) => !process.env[key]);
if (missing.length) {
  console.error(`Missing required environment variables: ${missing.join(", ")}`);
  process.exit(1);
}

try {
  const folder = await restoreLatestBackup();
  console.log(`Restore completed from ${folder}`);
} catch (error) {
  console.error("Restore failed:", error);
  process.exitCode = 1;
}
