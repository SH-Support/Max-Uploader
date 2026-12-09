import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { storeFileFromPath } from "./storage.js";
import { codesDb, filesDb } from "./db.js";
import { generateEightDigitCode, hashPassword, verifyPassword, makeToken, tokenDigest, safeEqual } from "./security.js";

export async function registerFile({ ownerTelegramId, originalName, mimeType = null, sizeBytes, telegramFileId = null, telegramFileUniqueId = null, telegramFileType = "document", diskPath = null, password }) {
  if (!telegramFileId && !diskPath) throw new Error("A Telegram file ID or a temporary file is required");
  const stored = diskPath ? await storeFileFromPath(diskPath, { mimeType }) : { storageId: null, objectKey: null, sha256: null, sizeBytes: Number(sizeBytes || 0) };
  if (Number(stored.sizeBytes) !== Number(sizeBytes || 0)) throw new Error("Uploaded file size does not match the Telegram metadata");
  const id = randomUUID();
  const legacyDiskPath = stored.storageId ? null : diskPath;
  await filesDb.query(
    `INSERT INTO files
     (id, owner_telegram_id, original_name, mime_type, size_bytes, telegram_file_id, telegram_file_unique_id, telegram_file_type,
      disk_path, storage_id, object_key, sha256, storage_status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'stored')`,
    [id, ownerTelegramId, originalName, mimeType, sizeBytes, telegramFileId, telegramFileUniqueId, telegramFileType,
      legacyDiskPath, stored.storageId, stored.objectKey, stored.sha256]
  );

  try {
    const passwordHash = password ? await hashPassword(password) : null;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const code = generateEightDigitCode();
      try {
        await codesDb.query(
          "INSERT INTO download_codes (code, file_id, password_hash) VALUES ($1,$2,$3)",
          [code, id, passwordHash]
        );
        if (stored.storageId) await fs.unlink(diskPath).catch(() => {});
        return { id, code };
      } catch (error) {
        if (error.code !== "23505") throw error;
      }
    }
    throw new Error("Unable to allocate a unique 8-digit code");
  } catch (error) {
    await filesDb.query("DELETE FROM files WHERE id = $1", [id]);
    throw error;
  }
}

export async function createUploadSession(ownerTelegramId) {
  const token = makeToken();
  await filesDb.query(
    "INSERT INTO upload_sessions (token_hash, owner_telegram_id, expires_at) VALUES ($1,$2,NOW() + INTERVAL '30 minutes')",
    [tokenDigest(token), ownerTelegramId]
  );
  return token;
}

export async function isUploadSessionValid(token) {
  const result = await filesDb.query(
    "SELECT 1 FROM upload_sessions WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > NOW()",
    [tokenDigest(token)]
  );
  return Boolean(result.rowCount);
}

export async function consumeUploadSession(token) {
  const result = await filesDb.query(
    `UPDATE upload_sessions SET consumed_at = NOW()
     WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > NOW()
     RETURNING owner_telegram_id`,
    [tokenDigest(token)]
  );
  return result.rows[0]?.owner_telegram_id ?? null;
}

export async function registerDownloadBundle(fileCodes, password = null) {
  if (!Array.isArray(fileCodes) || fileCodes.length < 1) throw new Error("A bundle must contain at least one file");
  const records = await codesDb.query(
    "SELECT code, file_id FROM download_codes WHERE code = ANY($1::char(8)[]) AND active = TRUE",
    [fileCodes.map(String)]
  );
  if (records.rowCount !== fileCodes.length) throw new Error("One or more files are not registered");
  const fileIdByCode = new Map(records.rows.map((row) => [String(row.code).trim(), row.file_id]));
  const fileIds = fileCodes.map((code) => fileIdByCode.get(String(code).trim()));
  const passwordHash = password ? await hashPassword(password) : null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const code = generateEightDigitCode();
    try {
      await codesDb.query(
        "INSERT INTO download_bundles (code, file_ids, password_hash) VALUES ($1,$2,$3)",
        [code, fileIds, passwordHash]
      );
      return { code };
    } catch (error) {
      if (error.code !== "23505") throw error;
    }
  }
  throw new Error("Unable to allocate a unique 8-digit bundle code");
}

export async function getDownloadBundleRecord(code, password = null) {
  const result = await codesDb.query(
    "SELECT id, file_ids, password_hash, expires_at, max_downloads, download_count FROM download_bundles WHERE code = $1 AND active = TRUE",
    [String(code)]
  );
  const bundle = result.rows[0];
  if (!bundle) return null;
  if (bundle.expires_at && new Date(bundle.expires_at) <= new Date()) return null;
  if (bundle.max_downloads !== null && Number(bundle.download_count) >= Number(bundle.max_downloads)) return null;
  if (bundle.password_hash && !(await verifyPassword(password, bundle.password_hash))) return null;
  const increment = await codesDb.query(
    "UPDATE download_bundles SET download_count = download_count + 1 WHERE id = $1 AND active = TRUE AND (max_downloads IS NULL OR download_count < max_downloads) RETURNING code",
    [bundle.id]
  );
  if (!increment.rowCount) return null;
  const files = await filesDb.query(
    "SELECT id, owner_telegram_id, original_name, mime_type, size_bytes, telegram_file_id, telegram_file_type, disk_path, storage_id, object_key, sha256 FROM files WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL",
    [bundle.file_ids]
  );
  if (files.rowCount !== bundle.file_ids.length) return null;
  for (const file of files.rows) {
    await filesDb.query("INSERT INTO download_events (file_id, code) VALUES ($1,$2)", [file.id, increment.rows[0].code]);
  }
  const byId = new Map(files.rows.map((file) => [file.id, file]));
  return bundle.file_ids.map((id) => byId.get(id));
}

export async function getDownloadCodeInfo(code) {
  const bundle = await codesDb.query(
    "SELECT password_hash, expires_at, max_downloads, download_count FROM download_bundles WHERE code = $1 AND active = TRUE",
    [String(code)]
  );
  const bundleRecord = bundle.rows[0];
  if (bundleRecord) {
    if (bundleRecord.expires_at && new Date(bundleRecord.expires_at) <= new Date()) return null;
    if (bundleRecord.max_downloads !== null && Number(bundleRecord.download_count) >= Number(bundleRecord.max_downloads)) return null;
    return { requiresPassword: Boolean(bundleRecord.password_hash), isBundle: true };
  }
  const result = await codesDb.query(
    "SELECT password_hash, expires_at, max_downloads, download_count FROM download_codes WHERE code = $1 AND active = TRUE",
    [String(code)]
  );
  const record = result.rows[0];
  if (!record) return null;
  if (record.expires_at && new Date(record.expires_at) <= new Date()) return null;
  if (record.max_downloads !== null && Number(record.download_count) >= Number(record.max_downloads)) return null;
  return { requiresPassword: Boolean(record.password_hash) };
}

export async function getDownloadRecord(code, password) {
  const result = await codesDb.query(
    "SELECT id, file_id, password_hash, expires_at, max_downloads, download_count FROM download_codes WHERE code = $1 AND active = TRUE",
    [String(code)]
  );
  const record = result.rows[0];
  if (!record) return null;
  if (record.expires_at && new Date(record.expires_at) <= new Date()) return null;
  if (record.max_downloads !== null && Number(record.download_count) >= Number(record.max_downloads)) return null;
  if (record.password_hash && !(await verifyPassword(password, record.password_hash))) return null;

  const fileResult = await filesDb.query(
    "SELECT id, owner_telegram_id, original_name, mime_type, size_bytes, telegram_file_id, telegram_file_type, disk_path, storage_id, object_key, sha256 FROM files WHERE id = $1 AND deleted_at IS NULL",
    [record.file_id]
  );
  const file = fileResult.rows[0];
  if (!file) return null;

  const increment = await codesDb.query(
    "UPDATE download_codes SET download_count = download_count + 1 WHERE id = $1 AND active = TRUE AND (max_downloads IS NULL OR download_count < max_downloads) RETURNING code",
    [record.id]
  );
  if (!increment.rowCount) return null;
  await filesDb.query("INSERT INTO download_events (file_id, code) VALUES ($1,$2)", [file.id, increment.rows[0].code]);
  return file;
}

export async function listUserFiles(ownerTelegramId, limit = 10) {
  const result = await filesDb.query(
    "SELECT id, original_name, size_bytes, created_at FROM files WHERE owner_telegram_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT $2",
    [ownerTelegramId, limit]
  );
  if (!result.rows.length) return [];
  const ids = result.rows.map((row) => row.id);
  const codes = await codesDb.query(
    "SELECT DISTINCT ON (file_id) file_id, code, active, download_count FROM download_codes WHERE file_id = ANY($1::uuid[]) ORDER BY file_id, created_at DESC",
    [ids]
  );
  const byFile = new Map(codes.rows.map((row) => [row.file_id, row]));
  return result.rows.map((row) => ({ ...row, ...(byFile.get(row.id) || {}) }));
}

export async function getOwnedFile(ownerTelegramId, fileId) {
  const result = await filesDb.query(
    "SELECT id, original_name, mime_type, size_bytes, telegram_file_id, telegram_file_type, disk_path, storage_id, object_key, sha256 FROM files WHERE id = $1 AND owner_telegram_id = $2 AND deleted_at IS NULL",
    [String(fileId), ownerTelegramId]
  );
  return result.rows[0] || null;
}

export async function deleteUserFile(ownerTelegramId, code) {
  const codeResult = await codesDb.query("SELECT file_id FROM download_codes WHERE code = $1 AND active = TRUE", [String(code)]);
  const fileId = codeResult.rows[0]?.file_id;
  if (!fileId) return false;
  const owned = await filesDb.query(
    "UPDATE files SET deleted_at = NOW() WHERE id = $1 AND owner_telegram_id = $2 AND deleted_at IS NULL RETURNING disk_path",
    [fileId, ownerTelegramId]
  );
  if (!owned.rowCount) return false;
  await codesDb.query("UPDATE download_codes SET active = FALSE WHERE file_id = $1", [fileId]);
  return { diskPath: owned.rows[0].disk_path };
}

export async function isAdmin(telegramId) {
  const result = await filesDb.query("SELECT 1 FROM admins WHERE telegram_id = $1", [telegramId]);
  return Boolean(result.rowCount);
}

export async function claimFirstAdmin(telegramId, suppliedSecret) {
  const expected = tokenDigest(process.env.APP_SECRET);
  const actual = tokenDigest(suppliedSecret);
  if (!safeEqual(expected, actual)) return false;
  const result = await filesDb.query(
    `INSERT INTO admins (telegram_id, role)
     SELECT $1, 'owner' WHERE NOT EXISTS (SELECT 1 FROM admins)
     ON CONFLICT DO NOTHING RETURNING telegram_id`,
    [telegramId]
  );
  return Boolean(result.rowCount) || await isAdmin(telegramId);
}

export async function getAdminStats() {
  const [files, users, downloads, storage] = await Promise.all([
    filesDb.query("SELECT COUNT(*)::bigint AS count FROM files WHERE deleted_at IS NULL"),
    filesDb.query("SELECT COUNT(DISTINCT owner_telegram_id)::bigint AS count FROM files WHERE deleted_at IS NULL"),
    filesDb.query("SELECT COUNT(*)::bigint AS count FROM download_events"),
    filesDb.query("SELECT COALESCE(SUM(size_bytes),0)::bigint AS bytes FROM files WHERE deleted_at IS NULL")
  ]);
  return { files: files.rows[0].count, users: users.rows[0].count, downloads: downloads.rows[0].count, bytes: storage.rows[0].bytes };
}

export async function getPublicBaseUrl() {
  const result = await filesDb.query("SELECT setting_value FROM app_settings WHERE setting_key = 'public_base_url'");
  const configured = result.rows[0]?.setting_value;
  const railway = process.env.RAILWAY_PUBLIC_DOMAIN;
  return (configured || (railway ? `https://${railway}` : "")).replace(/\/$/, "");
}

export async function setPublicBaseUrl(url) {
  await filesDb.query(
    `INSERT INTO app_settings (setting_key, setting_value) VALUES ('public_base_url',$1)
     ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = NOW()`,
    [url.replace(/\/$/, "")]
  );
}

export async function getUserStats(telegramId) {
  const [files, downloads] = await Promise.all([
    filesDb.query(
      "SELECT COUNT(*)::bigint AS count, COALESCE(SUM(size_bytes),0)::bigint AS bytes FROM files WHERE owner_telegram_id = $1 AND deleted_at IS NULL",
      [telegramId]
    ),
    filesDb.query(
      "SELECT COUNT(*)::bigint AS count FROM download_events e JOIN files f ON f.id = e.file_id WHERE f.owner_telegram_id = $1",
      [telegramId]
    )
  ]);
  return { files: files.rows[0].count, bytes: files.rows[0].bytes, downloads: downloads.rows[0].count };
}

export async function revokeDownloadCode(code) {
  const result = await codesDb.query(
    "UPDATE download_codes SET active = FALSE WHERE code = $1 AND active = TRUE RETURNING file_id",
    [String(code)]
  );
  return Boolean(result.rowCount);
}

export async function isPremiumUser(telegramId) {
  const result = await filesDb.query(
    "SELECT 1 FROM user_subscriptions WHERE telegram_id = $1 AND expires_at > NOW()",
    [telegramId]
  );
  return Boolean(result.rowCount);
}

export async function setPremiumUser(telegramId, days, grantedBy) {
  const result = await filesDb.query(
    `INSERT INTO user_subscriptions (telegram_id, plan, expires_at, granted_by)
     VALUES ($1, 'premium', NOW() + ($2::text || ' days')::interval, $3)
     ON CONFLICT (telegram_id) DO UPDATE
     SET plan = 'premium', expires_at = GREATEST(user_subscriptions.expires_at, NOW()) + ($2::text || ' days')::interval,
         granted_by = EXCLUDED.granted_by
     RETURNING expires_at`,
    [telegramId, days, grantedBy]
  );
  return result.rows[0].expires_at;
}

export async function removePremiumUser(telegramId) {
  const result = await filesDb.query("DELETE FROM user_subscriptions WHERE telegram_id = $1 RETURNING telegram_id", [telegramId]);
  return Boolean(result.rowCount);
}

export async function setOwnedFileLimits(ownerTelegramId, code, days, maxDownloads) {
  const file = await codesDb.query(
    "SELECT file_id FROM download_codes WHERE code = $1 AND active = TRUE",
    [String(code)]
  );
  const fileId = file.rows[0]?.file_id;
  if (!fileId) return false;
  const owned = await filesDb.query(
    "SELECT 1 FROM files WHERE id = $1 AND owner_telegram_id = $2 AND deleted_at IS NULL",
    [fileId, ownerTelegramId]
  );
  if (!owned.rowCount) return false;
  await codesDb.query(
    `UPDATE download_codes
     SET expires_at = NOW() + ($2::text || ' days')::interval,
         max_downloads = $3,
         download_count = 0
     WHERE code = $1 AND active = TRUE`,
    [String(code), days, maxDownloads]
  );
  return true;
}

export async function getAutoDeleteSeconds() {
  const result = await filesDb.query("SELECT setting_value FROM app_settings WHERE setting_key = 'auto_delete_seconds'");
  const seconds = Number(result.rows[0]?.setting_value || 0);
  return [0, 5, 10, 30, 60, 120].includes(seconds) ? seconds : 0;
}

export async function setAutoDeleteSeconds(seconds) {
  const value = Number(seconds);
  if (![0, 5, 10, 30, 60, 120].includes(value)) throw new Error("Invalid auto-delete interval");
  if (value === 0) {
    await filesDb.query("DELETE FROM app_settings WHERE setting_key = 'auto_delete_seconds'");
    return;
  }
  await filesDb.query(
    `INSERT INTO app_settings (setting_key, setting_value) VALUES ('auto_delete_seconds',$1)
     ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = NOW()`,
    [String(value)]
  );
}

export async function getJoinSettings() {
  const result = await filesDb.query("SELECT setting_value FROM app_settings WHERE setting_key = 'required_channel'");
  return { channel: result.rows[0]?.setting_value || null };
}

export async function setJoinChannel(channel) {
  const value = String(channel || "").trim();
  if (!value) {
    await filesDb.query("DELETE FROM app_settings WHERE setting_key = 'required_channel'");
    return;
  }
  await filesDb.query(
    `INSERT INTO app_settings (setting_key, setting_value) VALUES ('required_channel',$1)
     ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = NOW()`,
    [value]
  );
}
