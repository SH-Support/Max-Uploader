import { randomUUID } from "node:crypto";
import { codesDb, filesDb } from "./db.js";
import { generateEightDigitCode, hashPassword, verifyPassword } from "./security.js";

export async function registerFile({ ownerTelegramId, originalName, mimeType, sizeBytes, telegramFileId, telegramFileUniqueId, diskPath = null, password }) {
  const id = randomUUID();
  await filesDb.query(
    `INSERT INTO files (id, owner_telegram_id, original_name, mime_type, size_bytes, telegram_file_id, telegram_file_unique_id, disk_path, storage_status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [id, ownerTelegramId, originalName, mimeType, sizeBytes, telegramFileId, telegramFileUniqueId, diskPath, diskPath ? "stored" : "telegram_only"]
  );

  const passwordHash = await hashPassword(password);
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const code = generateEightDigitCode();
    try {
      await codesDb.query(
        "INSERT INTO download_codes (code, file_id, password_hash) VALUES ($1,$2,$3)",
        [code, id, passwordHash]
      );
      return { id, code };
    } catch (error) {
      if (error.code !== "23505") {
        await filesDb.query("DELETE FROM files WHERE id = $1", [id]);
        throw error;
      }
    }
  }
  await filesDb.query("DELETE FROM files WHERE id = $1", [id]);
  throw new Error("Could not allocate a unique 8-digit code");
}

export async function getDownloadRecord(code, password) {
  const result = await codesDb.query(
    `SELECT id, file_id, password_hash, expires_at, max_downloads, download_count
     FROM download_codes
     WHERE code = $1 AND active = TRUE`,
    [String(code)]
  );
  const record = result.rows[0];
  if (!record) return null;
  if (record.expires_at && new Date(record.expires_at) <= new Date()) return null;
  if (record.max_downloads !== null && Number(record.download_count) >= Number(record.max_downloads)) return null;
  if (!(await verifyPassword(password, record.password_hash))) return null;

  const fileResult = await filesDb.query(
    "SELECT id, original_name, mime_type, size_bytes, telegram_file_id, disk_path, storage_status FROM files WHERE id = $1",
    [record.file_id]
  );
  if (!fileResult.rows[0]) return null;
  await codesDb.query("UPDATE download_codes SET download_count = download_count + 1 WHERE id = $1", [record.id]);
  return fileResult.rows[0];
}
