#!/usr/bin/env node
/**
 * Saves one generated 2 GB file through the real code (autosaver, download, decryption, temporary
 * file, storage client) into the dev store, and prints the peak memory of this process and of the
 * store. WhatsApp is a `fetch` that makes the encrypted file as it is read. Run by hand, never in
 * the gate:
 *
 *   pnpm test:e2e:deps && node scripts/prove-large-media.mjs
 *
 * The store must have its 512 MiB ceiling (docker-compose.dev.yaml). For a store other than the
 * dev one, set PROVE_STORE_CONTAINER and PROVE_STORE_PORT. Needs about 5 GB free plus the 5 GiB
 * the autosaver keeps.
 */
import { execFile } from "node:child_process";
import { createCipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { mkdtemp, rm, statfs } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const MIB = 1024 * 1024;
const BLOCKS = 2048;
const CEILING = 512 * MIB;
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const run = promisify(execFile);
const docker = async (...args) => (await run("docker", args, { cwd: root })).stdout.trim();

const container =
  process.env.PROVE_STORE_CONTAINER ??
  (await docker(
    "compose",
    "-p",
    "whatsapp-mcp-dev",
    "-f",
    "docker-compose.dev.yaml",
    "ps",
    "-q",
    "minio",
  ));
if (!container) throw new Error("The dev store is not up: pnpm test:e2e:deps");
const ceiling = Number(await docker("inspect", "-f", "{{.HostConfig.Memory}}", container));
if (ceiling !== CEILING) {
  throw new Error(
    "The store has no 512 MiB ceiling. Recreate it with `pnpm test:e2e:deps` " +
      "(docker-compose.dev.yaml declares it), when nothing else is using it.",
  );
}

// A disk, not /tmp, which may be memory.
const data = await mkdtemp("/var/tmp/wa-prove-large-");
const bucket = `prove-large-${randomBytes(4).toString("hex")}`;
const port = process.env.PROVE_STORE_PORT ?? "9000";
Object.assign(process.env, {
  WHATSAPP_MCP_DATA_DIR: data,
  S3_ENABLED: "true",
  S3_ENDPOINT: "127.0.0.1",
  S3_PORT: port,
  S3_USE_SSL: "false",
  S3_ACCESS_KEY: "minioadmin",
  S3_SECRET_KEY: "minioadmin",
  S3_BUCKET: bucket,
});

const { default: pino } = await import("pino");
const Minio = await import("minio");
const { getMediaKeys } = await import("@whiskeysockets/baileys");
const { getMessageById, initializeDatabase, storeMessage } = await import("../src/database.ts");
const { createMediaAutosave, readMediaAutosaveEnv } = await import("../src/media-autosave.ts");
const { downloadMedia, socketState } = await import("../src/whatsapp.ts");

const store = new Minio.Client({
  endPoint: "127.0.0.1",
  port: Number(port),
  useSSL: false,
  accessKey: "minioadmin",
  secretKey: "minioadmin",
});

/** One random block, numbered, so that no two parts of the file are equal. */
const block = randomBytes(MIB);
function* plaintext() {
  for (let i = 0; i < BLOCKS; i++) {
    const numbered = Buffer.from(block);
    numbered.writeUInt32BE(i);
    yield numbered;
  }
}

const mediaKey = randomBytes(32);
async function encryptedResponse() {
  const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey, "document");
  const aes = createCipheriv("aes-256-cbc", cipherKey, iv);
  const mac = createHmac("sha256", macKey).update(iv);
  const blocks = plaintext();
  return new Response(
    new ReadableStream({
      pull(controller) {
        const { value, done } = blocks.next();
        const piece = done ? aes.final() : aes.update(value);
        mac.update(piece);
        controller.enqueue(piece);
        if (done) {
          controller.enqueue(mac.digest().subarray(0, 10));
          controller.close();
        }
      },
    }),
  );
}

/** What `docker stats` calls usage: the cgroup's memory without the file cache it can drop. */
async function storeMemory() {
  const read = await docker(
    "exec",
    container,
    "sh",
    "-c",
    "cat /sys/fs/cgroup/memory.current; grep '^inactive_file ' /sys/fs/cgroup/memory.stat",
  );
  const [current, inactive] = read.split("\n");
  return Number(current) - Number(inactive.split(" ")[1]);
}

let storePeak = 0;
let sampling = true;
const sampler = (async () => {
  while (sampling) {
    storePeak = Math.max(storePeak, await storeMemory().catch(() => 0));
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
})();

try {
  await store.makeBucket(bucket, "us-east-1");
  const whole = createHash("sha256");
  for (const piece of plaintext()) whole.update(piece);
  const sha256 = whole.digest("base64");

  initializeDatabase(":memory:");
  storeMessage({
    id: "big",
    chat_jid: "1@lid",
    sender: "1@lid",
    content: "[Document]",
    timestamp: new Date(),
    is_from_me: false,
    media_type: "document",
    mimetype: "application/octet-stream",
    media_key: mediaKey.toString("base64"),
    direct_path: "/v/big",
    file_length: BLOCKS * MIB,
    file_sha256: sha256,
  });
  socketState.socket = {};
  globalThis.fetch = encryptedResponse;

  // Only while saving: making the file and reading it back are this script's own work.
  const before = process.memoryUsage.rss();
  let serverPeak = before;
  const serverSample = setInterval(() => {
    serverPeak = Math.max(serverPeak, process.memoryUsage.rss());
  }, 20);
  const startedAt = Date.now();
  await createMediaAutosave({
    download: downloadMedia,
    logger: pino({ level: "warn" }),
    maxBytes: readMediaAutosaveEnv(process.env).maxBytes,
    isConnected: () => true,
    freeBytes: async () => {
      const { bavail, bsize } = await statfs(data);
      return bavail * bsize;
    },
  })
    .drain()
    .finally(() => clearInterval(serverSample));
  serverPeak = Math.max(serverPeak, process.memoryUsage.rss());
  const seconds = (Date.now() - startedAt) / 1000;

  const key = getMessageById("big", "1@lid")?.media_object_key;
  if (!key) throw new Error("The file was not saved: see the warnings above");
  const stored = createHash("sha256");
  for await (const chunk of await store.getObject(bucket, key)) stored.update(chunk);
  if (stored.digest("base64") !== sha256) throw new Error("The stored file differs");

  const state = await docker("inspect", "-f", "{{.State.OOMKilled}} {{.RestartCount}}", container);
  console.log(`Saved ${BLOCKS} MiB in ${seconds.toFixed(0)} s, and the stored bytes match.`);
  console.log(
    `Peak memory, server process while saving: ${(serverPeak / MIB).toFixed(0)} MiB ` +
      `(${(before / MIB).toFixed(0)} MiB before)`,
  );
  console.log(
    `Peak memory, store: ${(storePeak / MIB).toFixed(0)} MiB of a ${CEILING / MIB} MiB ceiling ` +
      `(OOMKilled and restarts: ${state})`,
  );
} finally {
  sampling = false;
  await sampler;
  for await (const object of store.listObjectsV2(bucket, "", true)) {
    await store.removeObject(bucket, object.name);
  }
  await store.removeBucket(bucket);
  await rm(data, { recursive: true, force: true });
}
