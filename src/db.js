import pg from "pg";

const { Pool } = pg;

function makePool(connectionString, label) {
  if (!connectionString) throw new Error(`Missing database connection for ${label}`);
  const pool = new Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ssl: process.env.PGSSLMODE === "disable" ? false : { rejectUnauthorized: false }
  });
  pool.on("error", (error) => console.error(`[${label}] idle client error:`, error.message));
  return pool;
}

// Separate pools/databases keep short code lookups away from file metadata traffic.
export const codesDb = makePool(process.env.DATABASE_URL, "codes-db");
export const filesDb = makePool(process.env.STORAGE_DATABASE_URL, "files-db");

export async function initializeDatabases() {
  await codesDb.query(`
    CREATE TABLE IF NOT EXISTS download_codes (
      id BIGSERIAL PRIMARY KEY,
      code CHAR(8) NOT NULL UNIQUE,
      file_id UUID NOT NULL,
      password_hash TEXT NOT NULL,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      expires_at TIMESTAMPTZ,
      max_downloads BIGINT,
      download_count BIGINT NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS download_codes_active_code_idx
      ON download_codes (code) WHERE active = TRUE;
  `);

  await filesDb.query(`
    CREATE EXTENSION IF NOT EXISTS pgcrypto;
    CREATE TABLE IF NOT EXISTS files (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      owner_telegram_id BIGINT NOT NULL,
      original_name TEXT NOT NULL,
      mime_type TEXT,
      size_bytes BIGINT NOT NULL,
      telegram_file_id TEXT,
      telegram_file_unique_id TEXT,
      disk_path TEXT,
      storage_status TEXT NOT NULL DEFAULT 'pending',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS files_owner_created_idx
      ON files (owner_telegram_id, created_at DESC);
  `);
}

export async function closeDatabases() {
  await Promise.allSettled([codesDb.end(), filesDb.end()]);
}
