import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { S3Client, HeadBucketCommand, HeadObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { filesDb } from "./db.js";

const clients = new Map();
const configs = new Map();

function readBackendConfig() {
  const raw = process.env.OBJECT_STORAGE_BACKENDS;
  if (!raw) return [];
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new Error("OBJECT_STORAGE_BACKENDS must be valid JSON"); }
  if (!Array.isArray(parsed)) throw new Error("OBJECT_STORAGE_BACKENDS must be a JSON array");
  const ids = new Set();
  for (const item of parsed) {
    if (!item?.id || !item.endpoint || !item.bucket || !item.accessKeyId || !item.secretAccessKey) {
      throw new Error("Each object storage backend requires id, endpoint, bucket, accessKeyId and secretAccessKey");
    }
    if (ids.has(String(item.id))) throw new Error(`Duplicate object storage id: ${item.id}`);
    ids.add(String(item.id));
  }
  return parsed;
}

export async function initializeObjectStorage() {
  const configured = readBackendConfig();
  if (process.env.OBJECT_STORAGE_REQUIRED === "true" && configured.length === 0) {
    throw new Error("OBJECT_STORAGE_BACKENDS is required but no object storage backend is configured");
  }
  for (const item of configured) {
    const config = {
      id: String(item.id),
      endpoint: item.endpoint,
      bucket: item.bucket,
      region: item.region || "auto",
      capacityBytes: item.capacityBytes == null ? null : String(item.capacityBytes),
      priority: Number(item.priority ?? 100)
    };
    const client = new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      forcePathStyle: item.forcePathStyle ?? true,
      credentials: { accessKeyId: item.accessKeyId, secretAccessKey: item.secretAccessKey },
      maxAttempts: Number(item.maxAttempts ?? 4)
    });
    clients.set(config.id, client);
    configs.set(config.id, config);
    await filesDb.query(
      `INSERT INTO storage_backends (id, provider, endpoint, bucket, region, capacity_bytes, priority, enabled)
       VALUES ($1,'s3',$2,$3,$4,$5,$6,TRUE)
       ON CONFLICT (id) DO UPDATE SET provider='s3', endpoint=EXCLUDED.endpoint, bucket=EXCLUDED.bucket,
       region=EXCLUDED.region, capacity_bytes=EXCLUDED.capacity_bytes, priority=EXCLUDED.priority, enabled=TRUE`,
      [config.id, config.endpoint, config.bucket, config.region, config.capacityBytes, config.priority]
    );
  }
  console.log(`[storage] configured ${configured.length} S3-compatible backend(s)`);
}

export function isObjectStorageConfigured() {
  return clients.size > 0;
}

async function hashFile(filePath) {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
    sizeBytes += chunk.length;
  }
  return { sha256: hash.digest("hex"), sizeBytes };
}

async function selectBackends(sizeBytes) {
  const result = await filesDb.query(
    `SELECT b.id, b.bucket, b.capacity_bytes, b.priority,
            COALESCE(usage.used_bytes, 0)::bigint AS used_bytes
     FROM storage_backends b
     LEFT JOIN (
       SELECT storage_id, SUM(size_bytes)::bigint AS used_bytes
       FROM files WHERE deleted_at IS NULL AND storage_id IS NOT NULL GROUP BY storage_id
     ) usage ON usage.storage_id = b.id
     WHERE b.enabled = TRUE
     ORDER BY b.priority ASC, b.created_at ASC`
  );
  return result.rows
    .filter((row) => clients.has(row.id))
    .filter((row) => row.capacity_bytes === null || BigInt(row.used_bytes) + BigInt(sizeBytes) <= BigInt(row.capacity_bytes))
    .map((row) => ({ id: row.id, bucket: row.bucket, client: clients.get(row.id) }));
}

export async function storeFileFromPath(filePath, { mimeType = null } = {}) {
  const { sha256, sizeBytes } = await hashFile(filePath);
  if (!isObjectStorageConfigured()) return { storageId: null, objectKey: null, sha256, sizeBytes };
  const backends = await selectBackends(sizeBytes);
  if (!backends.length) throw new Error("No active object storage backend has enough configured capacity");
  const key = `objects/${sha256.slice(0, 2)}/${sha256}`;
  const failures = [];
  for (const backend of backends) {
    try {
      let exists = false;
      try {
        const head = await backend.client.send(new HeadObjectCommand({ Bucket: backend.bucket, Key: key }));
        if (Number(head.ContentLength) !== sizeBytes || head.Metadata?.sha256 !== sha256) {
          throw new Error("Existing object failed size or SHA-256 verification");
        }
        exists = true;
      } catch (error) {
        if (error?.$metadata?.httpStatusCode !== 404 && error?.name !== "NotFound" && error?.Code !== "NotFound") {
          if (error?.$metadata?.httpStatusCode) throw error;
          if (!["NoSuchKey", "NotFound"].includes(error?.name)) throw error;
        }
      }
      if (!exists) {
        const upload = new Upload({
          client: backend.client,
          params: {
            Bucket: backend.bucket,
            Key: key,
            Body: createReadStream(filePath),
            ContentType: mimeType || "application/octet-stream",
            Metadata: { sha256 }
          },
          partSize: 16 * 1024 * 1024,
          queueSize: 4,
          leavePartsOnError: false
        });
        await upload.done();
      }
      const verified = await backend.client.send(new HeadObjectCommand({ Bucket: backend.bucket, Key: key }));
      if (Number(verified.ContentLength) !== sizeBytes || verified.Metadata?.sha256 !== sha256) {
        throw new Error("Object storage verification failed after upload");
      }
      return { storageId: backend.id, objectKey: key, sha256, sizeBytes };
    } catch (error) {
      failures.push(`${backend.id}: ${error.message}`);
      console.error(`[storage] backend ${backend.id} failed; trying next backend:`, error.message);
    }
  }
  throw new Error(`All object storage backends failed: ${failures.join(" | ")}`);
}

export async function getObjectReadStream(storageId, objectKey) {
  const client = clients.get(String(storageId));
  const config = configs.get(String(storageId));
  if (!client || !config) throw new Error("The file's storage backend is not configured or is disabled");
  const result = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: objectKey }));
  if (!result.Body) throw new Error("Object storage returned an empty file body");
  return result.Body;
}

export async function checkObjectStorageHealth() {
  const results = [];
  for (const [id, config] of configs) {
    try {
      await clients.get(id).send(new HeadBucketCommand({ Bucket: config.bucket }));
      results.push({ id, ok: true });
    } catch (error) {
      results.push({ id, ok: false, error: error.message });
    }
  }
  return results;
}
