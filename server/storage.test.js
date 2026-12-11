import test from "node:test";
import { backupStore, restoreStore } from "./scripts/store-backup.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("confirmed rows survive reload, conflicts and failed batch writes", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oee-storage-test-"));
  process.env.OEE_DATA_DIR = dir;
  t.after(() => { delete process.env.OEE_DATA_DIR; fs.rmSync(dir, { recursive: true, force: true }); });
  const { cloudStorage: storage } = await import("./storage.js");
  const initial = { plant_id: "1040", shift_date: "2026-12-11", shift_id: "1", machine_id: "M1", ok_prod: 20 };
  const first = storage.saveEntry({ ...initial, entry_id: "e1", save_request_id: "attempt-1", expected_updated_at: null });
  assert.equal(storage.saveEntry({ ...initial, entry_id: "e1", save_request_id: "attempt-1", expected_updated_at: null }).updated_at, first.updated_at);
  const latest = storage.saveEntriesBatch([{ ...first, save_request_id: "attempt-2", ok_prod: 30, expected_updated_at: first.updated_at }])[0];
  const other = { ...initial, entry_id: "e2", machine_id: "M2" };
  assert.throws(() => storage.saveEntriesBatch([other, { ...first, expected_updated_at: first.updated_at }]), { status: 409 });
  assert.equal(storage.getEntries().length, 1);
  const product = storage.getBootstrap().master[0];
  storage.saveProduct({ ...product, part_no: "persisted-admin-correction" });
  const { cloudStorage: reopened } = await import("./storage.js?restart");
  assert.equal(reopened.getEntries()[0].ok_prod, 30);
  assert.equal(reopened.getBootstrap().master.find(p => p.sap_code === product.sap_code && p.plant_id === product.plant_id).part_no, "persisted-admin-correction");
  const retried = reopened.saveEntry({ ...latest, entry_id: "new-id", expected_updated_at: latest.updated_at });
  assert.equal(retried.entry_id, first.entry_id);
  assert.equal(reopened.getEntries().length, 1);
  assert.equal(reopened.entriesForRegister(initial.shift_date, initial.shift_date).length, 1);
  assert.equal(reopened.entriesForRegister("2026-12-10", "2026-12-10").length, 0);
  const rename = fs.renameSync;
  try {
    fs.renameSync = (source, destination) => {
      if (destination === path.join(dir, "cloud_store.json")) throw new Error("simulated write failure");
      return rename(source, destination);
    };
    assert.throws(() => reopened.saveEntry({ ...retried, save_request_id: "attempt-3", ok_prod: 999 }), /simulated write failure/);
  } finally { fs.renameSync = rename; }
  assert.equal(reopened.getEntries()[0].ok_prod, 30);
  const snapshot = backupStore(dir, path.join(dir, "snapshots"));
  const restored = path.join(dir, "restored");
  assert.equal(restoreStore(snapshot, restored), 1);
  assert.throws(() => restoreStore(snapshot, restored), { code: "EEXIST" });
  assert.deepEqual(fs.readFileSync(path.join(restored, "cloud_store.json")), fs.readFileSync(path.join(dir, "cloud_store.json")));
  fs.appendFileSync(path.join(snapshot, "cloud_store.json"), " ");
  assert.throws(() => restoreStore(snapshot, path.join(dir, "bad-restore")), /verification failed/);
  const audit = { id: "audit1", summary: "Confirmed correction" };
  assert.throws(() => reopened.saveEntry({ ...retried, expected_updated_at: "stale", save_request_id: "audit-attempt" }, audit), { status: 409 });
  assert.equal(reopened.getBootstrap().auditLog.length, 0);
  reopened.saveEntry({ ...retried, ok_prod: 31, expected_updated_at: retried.updated_at, save_request_id: "audit-attempt" }, audit);
  const committed = JSON.parse(fs.readFileSync(path.join(dir, "cloud_store.json")));
  assert.equal(committed.entries[0].ok_prod, 31);
  assert.equal(committed.auditLog[0].id, "audit1");
  assert.equal(fs.readdirSync(dir).some(f => f.endsWith(".tmp") || f.endsWith(".tmp.bak")), false);
  const file = path.join(dir, "cloud_store.json");
  fs.renameSync(file, file + ".removed");
  assert.throws(() => reopened.getEntries(), /missing/i);
  assert.equal(fs.existsSync(file), false);
});
