import pg from "pg";

const { Pool } = pg;
const ssl = process.env.PGSSLMODE === "disable" ? false : { rejectUnauthorized: false };

function makePool(connectionString, label, max = 10) {
  if (!connectionString) throw new Error(`Missing database connection for ${label}`);
  const pool = new Pool({ connectionString, max, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000, ssl });
  pool.on("error", (error) => console.error(`[${label}] idle client error:`, error.message));
  return pool;
}

export const codesDb = makePool(process.env.DATABASE_URL, "codes-db", 8);
export const filesDb = makePool(process.env.STORAGE_DATABASE_URL, "files-db", 12);

export async function initializeDatabases() {
  await codesDb.query(`
    CREATE TABLE IF NOT EXISTS download_codes (
      id BIGSERIAL PRIMARY KEY, code CHAR(8) NOT NULL UNIQUE, file_id UUID NOT NULL,
      password_hash TEXT, active BOOLEAN NOT NULL DEFAULT TRUE, expires_at TIMESTAMPTZ,
      max_downloads BIGINT, download_count BIGINT NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS download_codes_active_code_idx ON download_codes (code) WHERE active = TRUE;
    CREATE INDEX IF NOT EXISTS download_codes_file_id_idx ON download_codes (file_id);
    CREATE TABLE IF NOT EXISTS download_bundles (
      id BIGSERIAL PRIMARY KEY, code CHAR(8) NOT NULL UNIQUE, file_ids UUID[] NOT NULL,
      password_hash TEXT, active BOOLEAN NOT NULL DEFAULT TRUE, expires_at TIMESTAMPTZ,
      max_downloads BIGINT, download_count BIGINT NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS download_bundles_active_code_idx ON download_bundles (code) WHERE active = TRUE;
  `);

  await filesDb.query(`
    CREATE TABLE IF NOT EXISTS files (
      id UUID PRIMARY KEY, owner_telegram_id BIGINT NOT NULL, original_name TEXT NOT NULL,
      mime_type TEXT, size_bytes BIGINT NOT NULL, telegram_file_id TEXT, telegram_file_unique_id TEXT, telegram_file_type TEXT,
      disk_path TEXT, storage_status TEXT NOT NULL DEFAULT 'pending', deleted_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS files_owner_created_idx ON files (owner_telegram_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS upload_sessions (
      token_hash TEXT PRIMARY KEY, owner_telegram_id BIGINT NOT NULL, expires_at TIMESTAMPTZ NOT NULL,
      consumed_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS admins (telegram_id BIGINT PRIMARY KEY, role TEXT NOT NULL DEFAULT 'owner', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
    CREATE UNIQUE INDEX IF NOT EXISTS admins_single_owner_idx ON admins (role) WHERE role = 'owner';
    CREATE TABLE IF NOT EXISTS user_subscriptions (
      telegram_id BIGINT PRIMARY KEY, plan TEXT NOT NULL DEFAULT 'premium', expires_at TIMESTAMPTZ NOT NULL,
      granted_by BIGINT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS app_settings (
      setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS download_events (
      id BIGSERIAL PRIMARY KEY, file_id UUID NOT NULL, code CHAR(8) NOT NULL, downloaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS download_events_time_idx ON download_events (downloaded_at DESC);
    CREATE TABLE IF NOT EXISTS storage_backends (
      id TEXT PRIMARY KEY, provider TEXT NOT NULL DEFAULT 's3', endpoint TEXT NOT NULL, bucket TEXT NOT NULL,
      region TEXT NOT NULL DEFAULT 'auto', capacity_bytes BIGINT, priority INTEGER NOT NULL DEFAULT 100,
      enabled BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await filesDb.query("ALTER TABLE files ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ");
  await filesDb.query("ALTER TABLE files ADD COLUMN IF NOT EXISTS telegram_file_type TEXT");
  await filesDb.query("ALTER TABLE files ADD COLUMN IF NOT EXISTS storage_id TEXT");
  await filesDb.query("ALTER TABLE files ADD COLUMN IF NOT EXISTS object_key TEXT");
  await filesDb.query("ALTER TABLE files ADD COLUMN IF NOT EXISTS sha256 CHAR(64)");
  await filesDb.query("CREATE INDEX IF NOT EXISTS files_storage_object_idx ON files (storage_id, object_key) WHERE deleted_at IS NULL");
  await filesDb.query("CREATE INDEX IF NOT EXISTS files_sha256_idx ON files (sha256) WHERE deleted_at IS NULL");
  await codesDb.query("ALTER TABLE download_codes ALTER COLUMN password_hash DROP NOT NULL");
}

export async function closeDatabases() {
  await Promise.allSettled([codesDb.end(), filesDb.end()]);
}
