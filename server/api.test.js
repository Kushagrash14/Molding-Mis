import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

async function launch() {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./index.js", import.meta.url))], {
    env: { ...process.env, PORT: "0", OEE_BIND_HOST: "127.0.0.1", DB_HOST: "127.0.0.1", DB_PORT: "1", SMTP_USER: "", SMTP_PASS: "" },
    stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
  });
  const stopped = once(child, "exit");
  const timer = setTimeout(() => child.kill(), 15000);
  try {
    const port = await new Promise((resolve, reject) => {
      let output = "";
      function ready(chunk) {
        output += chunk;
        const match = /running on port (\d+)/.exec(output);
        if (match) {
          child.stdout.off("data", ready);
          child.stdout.resume();
          resolve(match[1]);
        }
      }
      child.stdout.on("data", ready);
      child.once("exit", () => reject(new Error("Isolated HTTP server exited.")));
      child.once("error", reject);
    });
    return { url: "http://127.0.0.1:" + port, stop: async () => {
      child.kill();
      await stopped;
    }};
  } finally { clearTimeout(timer); }
}

test("a confirmed operator batch survives a server restart and appears on the selected shift", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "oee-http-test-"));
  process.env.OEE_DATA_DIR = directory;
  let api;
  t.after(async () => {
    if (api) await api.stop();
    delete process.env.OEE_DATA_DIR;
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const { cloudStorage } = await import("./storage.js");
  const { startSession } = await import("./security.js");
  const operator = cloudStorage.saveUser({ id: "fixture", name: "Fixture", email: "operator@example.invalid", role: "operator", assigned_plant_ids: ["1040"] });
  let cookie;
  startSession({ headers: {} }, { setHeader: (_, value) => { cookie = value.split(";")[0]; } }, operator);
  api = await launch();
  const headers = { cookie, "Content-Type": "application/json" };
  const row = { entry_id: "fixture-entry", machine_id: "fixture-mc", plant_id: "1040", shift_date: "2026-10-01", shift_id: "1", ok_prod: 312, expected_updated_at: null, save_request_id: "fixture-save" };
  const post = () => fetch(api.url + "/api/entries/batch", { method: "POST", headers, body: JSON.stringify([row]) });
  const first = await post();
  assert.equal(first.status, 200);
  const confirmed = (await first.json()).entries[0];
  await api.stop();
  api = null;
  api = await launch();
  const again = await post();
  assert.equal(again.status, 200);
  assert.equal((await again.json()).entries[0].updated_at, confirmed.updated_at);
  const read = date => fetch(api.url + "/api/bootstrap?view=entry&plant_id=1040&from=" + date + "&to=" + date, { headers }).then(r => r.json());
  const shift = await read(row.shift_date);
  assert.equal(shift.entries.length, 1);
  assert.equal(shift.entries[0].ok_prod, 312);
  assert.equal((await read("2026-10-02")).entries.length, 0);
  const current = shift.entries[0];
  const edit = (quantity, expected) => fetch(api.url + "/api/entries/" + current.entry_id, {
    method: "PUT", headers, body: JSON.stringify({ ...current, ok_prod: quantity, expected_updated_at: expected })
  });
  const savedEdit = await edit(400, current.updated_at);
  assert.equal(savedEdit.status, 200);
  const conflict = await edit(500, current.updated_at);
  assert.equal(conflict.status, 409);
  const afterConflict = await read(row.shift_date);
  assert.equal(afterConflict.entries[0].ok_prod, 400);

});
