import "dotenv/config";
import fs from "node:fs/promises";
import { initializeDatabases, filesDb, closeDatabases } from "./db.js";
import { initializeObjectStorage, storeFileFromPath } from "./storage.js";

const PAGE_SIZE = 100;
let migrated = 0;
let skipped = 0;
let cursor = "00000000-0000-0000-0000-000000000000";

try {
  await initializeDatabases();
  await initializeObjectStorage();
  const first = await filesDb.query("SELECT COUNT(*)::bigint AS count FROM files WHERE disk_path IS NOT NULL AND storage_id IS NULL AND deleted_at IS NULL");
  const total = Number(first.rows[0].count);
  if (!total) {
    console.log("[migration] no legacy files need migration");
  } else {
    console.log(`[migration] ${total} legacy file(s) queued; migration is resumable`);
    while (true) {
      const page = await filesDb.query(
        `SELECT id, disk_path, size_bytes, mime_type FROM files
         WHERE disk_path IS NOT NULL AND storage_id IS NULL AND deleted_at IS NULL AND id > $1::uuid
         ORDER BY id ASC LIMIT $2`,
        [cursor, PAGE_SIZE]
      );
      if (!page.rowCount) break;
      for (const file of page.rows) {
        cursor = file.id;
        try {
          await fs.access(file.disk_path);
          const stored = await storeFileFromPath(file.disk_path, { mimeType: file.mime_type });
          if (!stored?.storageId) throw new Error("No object storage backend is configured");
          if (BigInt(stored.sizeBytes) !== BigInt(file.size_bytes)) throw new Error("File size verification failed");
          const updated = await filesDb.query(
            `UPDATE files SET storage_id=$2, object_key=$3, sha256=$4, disk_path=NULL, storage_status='stored'
             WHERE id=$1 AND storage_id IS NULL AND disk_path=$5 AND deleted_at IS NULL`,
            [file.id, stored.storageId, stored.objectKey, stored.sha256, file.disk_path]
          );
          if (updated.rowCount) {
            await fs.unlink(file.disk_path);
            migrated += 1;
          } else {
            skipped += 1;
            console.warn(`[migration] record changed during migration; left original file untouched: ${file.id}`);
          }
        } catch (error) {
          skipped += 1;
          console.error(`[migration] file not migrated; original retained: ${file.id}: ${error.message}`);
        }
      }
      console.log(`[migration] progress: ${migrated} migrated, ${skipped} skipped`);
    }
  }
  console.log(`[migration] finished: ${migrated} migrated, ${skipped} skipped`);
  if (skipped) process.exitCode = 2;
} catch (error) {
  console.error("[migration] stopped safely:", error);
  process.exitCode = 1;
} finally {
  await closeDatabases();
}
