import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const STORAGE_DIR = path.resolve(process.env.STORAGE_DIR || "/app/storage");
const BACKUP_DIR = path.resolve(process.env.BACKUP_DIR || path.join(STORAGE_DIR, "backups"));

function connectionParts(connectionString) {
  const url = new URL(connectionString);
  return {
    host: url.hostname,
    port: url.port || "5432",
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.replace(/^\//, ""))
  };
}

async function dumpDatabase(connectionString, outputPath) {
  const db = connectionParts(connectionString);
  await execFileAsync("pg_dump", [
    "--no-password", "--format=custom", "--host", db.host,
    "--port", db.port, "--username", db.user,
    "--dbname", db.database, "--file", outputPath
  ], {
    env: { ...process.env, PGPASSWORD: db.password, PGSSLMODE: process.env.PGSSLMODE || "require" },
    maxBuffer: 10 * 1024 * 1024
  });
}

export async function runBackup() {
  await fs.mkdir(path.join(STORAGE_DIR, "uploads"), { recursive: true });
  await fs.mkdir(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const folder = path.join(BACKUP_DIR, stamp);
  await fs.mkdir(folder, { recursive: true });

  try {
    await Promise.all([
      dumpDatabase(process.env.DATABASE_URL, path.join(folder, "codes.dump")),
      dumpDatabase(process.env.STORAGE_DATABASE_URL, path.join(folder, "files.dump"))
    ]);
    await execFileAsync("tar", ["-czf", path.join(folder, "uploads.tar.gz"), "-C", STORAGE_DIR, "uploads"], { maxBuffer: 10 * 1024 * 1024 });

    const entries = (await fs.readdir(BACKUP_DIR, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .sort((a, b) => b.name.localeCompare(a.name));
    for (const old of entries.slice(7)) {
      await fs.rm(path.join(BACKUP_DIR, old.name), { recursive: true, force: true });
    }
    console.log(`[backup] completed: ${folder}`);
    return folder;
  } catch (error) {
    await fs.rm(folder, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
