import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const STORAGE_DIR = path.resolve(process.env.STORAGE_DIR || "/app/storage");
const BACKUP_DIR = path.resolve(process.env.BACKUP_DIR || path.join(STORAGE_DIR, "backups"));
let backupRunning = false;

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
  if (backupRunning) throw new Error("A backup operation is already running");
  backupRunning = true;
  try {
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
  } finally {
    backupRunning = false;
  }
}

export async function restoreLatestBackup() {
  const entries = (await fs.readdir(BACKUP_DIR, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => b.name.localeCompare(a.name));
  if (!entries.length) throw new Error("No backup is available");
  const folder = path.join(BACKUP_DIR, entries[0].name);
  const codesDump = path.join(folder, "codes.dump");
  const filesDump = path.join(folder, "files.dump");
  const uploadsArchive = path.join(folder, "uploads.tar.gz");
  await Promise.all([fs.access(codesDump), fs.access(filesDump), fs.access(uploadsArchive)]);

  const temp = path.join(STORAGE_DIR, `restore-${Date.now()}`);
  await fs.mkdir(temp, { recursive: true });
  try {
    await execFileAsync("tar", ["-xzf", uploadsArchive, "-C", temp], { maxBuffer: 10 * 1024 * 1024 });
    const restoreDb = async (connectionString, dumpPath) => {
      const db = connectionParts(connectionString);
      await execFileAsync("pg_restore", [
        "--clean", "--if-exists", "--no-owner", "--no-privileges", "--exit-on-error",
        "--host", db.host, "--port", db.port, "--username", db.user,
        "--dbname", db.database, dumpPath
      ], {
        env: { ...process.env, PGPASSWORD: db.password, PGSSLMODE: process.env.PGSSLMODE || "require" },
        maxBuffer: 10 * 1024 * 1024
      });
    };
    await restoreDb(process.env.DATABASE_URL, codesDump);
    await restoreDb(process.env.STORAGE_DATABASE_URL, filesDump);
    const restoredUploads = path.join(temp, "uploads");
    await fs.rm(path.join(STORAGE_DIR, "uploads"), { recursive: true, force: true });
    await fs.rename(restoredUploads, path.join(STORAGE_DIR, "uploads"));
    console.warn(`[restore] restored backup: ${folder}`);
    return folder;
  } finally {
    await fs.rm(temp, { recursive: true, force: true }).catch(() => {});
  }
}
