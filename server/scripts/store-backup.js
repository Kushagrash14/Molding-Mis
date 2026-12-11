import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const filename = "cloud_store.json";
const defaultRoot = fileURLToPath(new URL("../data/", import.meta.url));

function inspect(bytes) {
  const parsed = JSON.parse(bytes);
  if (!Array.isArray(parsed?.entries)) throw new Error("Missing production entries array.");
  return { sha256: createHash("sha256").update(bytes).digest("hex"), entries: parsed.entries.length };
}

function writeNew(file, bytes) {
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

export function backupStore(dataDirectory, destination) {
  // A single open reads one committed snapshot while the API atomically replaces its file.
  const bytes = fs.readFileSync(path.join(dataDirectory, filename));
  const manifest = inspect(bytes);
  fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
  const folder = fs.mkdtempSync(path.join(destination, "oee-" + new Date().toISOString().replaceAll(":", "-") + "-"));
  writeNew(path.join(folder, filename), bytes);
  if (inspect(fs.readFileSync(path.join(folder, filename))).sha256 !== manifest.sha256) {
    throw new Error("Backup read-back verification failed.");
  }
  writeNew(path.join(folder, "manifest.json"), JSON.stringify(manifest));
  return folder;
}

export function restoreStore(snapshot, newDirectory) {
  const manifest = JSON.parse(fs.readFileSync(path.join(snapshot, "manifest.json"), "utf8"));
  const bytes = fs.readFileSync(path.join(snapshot, filename));
  const verified = inspect(bytes);
  if (verified.sha256 !== manifest.sha256 || verified.entries !== manifest.entries) throw new Error("Backup verification failed.");
  fs.mkdirSync(newDirectory, { mode: 0o700 });
  writeNew(path.join(newDirectory, filename), bytes);
  return verified.entries;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [action, first, second] = process.argv.slice(2);
    if (action === "backup" && first && !second) console.log(backupStore(process.env.OEE_DATA_DIR || defaultRoot, first));
    else if (action === "restore" && first && second) console.log(`Restored ${restoreStore(first, second)} entries to ${second}`);
    else throw new Error("Usage: store-backup.js backup DESTINATION | restore SNAPSHOT NEW_DIRECTORY");
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
