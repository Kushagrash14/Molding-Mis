import fs from "fs";
import { randomUUID, createHash } from "node:crypto";
import path from "path";
import { fileURLToPath } from "url";
import {
  SEED_MASTER,
  MACHINES,
  SHIFTS,
  LOCATIONS,
  PLANTS,
  REASON_CODES,
  USERS,
} from "../src/data/seedData.js";
import { applyFamilyMoldsToMaster, FAMILY_MOLDS } from "../src/data/familyMolds.js";
import { PLANT_MASTER_UPDATES } from "../src/data/plantMasterUpdates.js";

// Apply each published seed revision once so restarts preserve subsequent admin edits.
const masterSeedRevision = createHash("sha256")
  .update(JSON.stringify([SEED_MASTER, PLANT_MASTER_UPDATES, FAMILY_MOLDS]))
  .digest("hex");

const MASTER_SYNC_FIELDS = [
  "part_no",
  "material_description",
  "cavity",
  "shots_per_hour",
  "price",
  "part_wt",
  "run_wt",
  "manpower",
  "tool",
];

function applyMasterRows(master, rows) {
  const index = new Map(master.map((m, i) => [`${m.plant_id || "1040"}_${m.sap_code}`, i]));
  let added = 0;
  let updated = 0;
  for (const row of rows) {
    const sap = String(row.sap_code || "").trim();
    const plant = String(row.plant_id || "").trim();
    if (!sap || !plant) continue;
    const key = `${plant}_${sap}`;
    const idx = index.get(key);
    if (idx == null) {
      const next = { ...row, sap_code: sap, plant_id: plant };
      master.push(next);
      index.set(key, master.length - 1);
      added++;
      continue;
    }
    const cur = master[idx];
    let changed = false;
    for (const field of MASTER_SYNC_FIELDS) {
      if (row[field] === undefined || row[field] === null) continue;
      if (field === "part_no" && String(row.part_no || "").trim() === "") continue;
      if (field === "material_description" && String(row.material_description || "").trim() === "") continue;
      if (cur[field] !== row[field]) {
        cur[field] = row[field];
        changed = true;
      }
    }
    if (changed) updated++;
  }
  return { added, updated };
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.OEE_DATA_DIR || path.join(__dirname, "data");
const STORE_FILE = path.join(DATA_DIR, "cloud_store.json");

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

let store = null;
let storeMtime = 0;
let indexedEntries;
let sortedEntries;
let entriesByDay;


const LEGACY_PLANT_IDS = {
  "PLANT-U01": "1040",
  "PLANT-U02": "1040",
  "PLANT-U03": "1040",
};

function normalizeEntryIdentity(entry) {
  if (!entry || typeof entry !== "object") return false;
  let changed = false;
  const rawPlant = String(entry.plant_id || "1040");
  const plantId = LEGACY_PLANT_IDS[rawPlant] || rawPlant;
  const shiftDate = String(entry.shift_date || "").slice(0, 10);
  const shiftId = String(entry.shift_id || "");
  if (entry.plant_id !== plantId) {
    entry.plant_id = plantId;
    changed = true;
  }
  if (shiftDate && entry.shift_date !== shiftDate) {
    entry.shift_date = shiftDate;
    changed = true;
  }
  if (shiftId && entry.shift_id !== shiftId) {
    entry.shift_id = shiftId;
    changed = true;
  }
  return changed;
}

function getInitialStore() {
  return {
    version: 1,
    last_updated: new Date().toISOString(),
    users: [...USERS],
    master: [...SEED_MASTER],
    machines: [...MACHINES],
    shifts: [...SHIFTS],
    locations: [...LOCATIONS],
    plants: [...PLANTS],
    reasonCodes: [...REASON_CODES],
    entries: [],
    auditLog: [],
    accessRequests: [],
    autoEmailConfig: {
      enabled: false,
      scheduleTime: "08:00",
      recipientsTo: [],
      recipientsCc: [],
      recipientsBcc: [],
      selectedPlants: ["2020", "4010", "1040", "2060"],
      subject: "Daily Cycle Time Tracker Report - [DATE]",
      bodyIntro: "Dear Team,\n\nPlease find the automated Cycle Time Tracker report for the selected production plants below.\n\nKindly review any over-cycle deviations and slow molds for process optimization.",
      period: "yesterday",
      dateMode: "yesterday",
      specificDate: "",
      threshold: 110,
      minHours: 2,
      includePhotoAttachment: false,
      lastSentAt: null,
      lastSentDateStr: null,
      lastStatus: null,
      lastError: null,
    },
    emailLogs: [],
  };
}

function sanitizeUnlockedWindowEntries(entriesList) {
  if (!Array.isArray(entriesList)) return false;
  let modified = false;
  for (const e of entriesList) {
    const shiftDay = String(e.shift_date || "").slice(0, 10);
    if ((shiftDay >= "2026-10-01" && shiftDay <= "2026-10-16") || shiftDay === "2026-10-19" || shiftDay === "2026-10-20" || shiftDay === "2026-10-23") {
      if (e.status === "locked") {
        e.status = "submitted";
        e.locked_at = null;
        modified = true;
      }
    }
  }
  return modified;
}

function loadStore() {
  if (store && fs.existsSync(STORE_FILE)) {
    const stat = fs.statSync(STORE_FILE);
    if (stat.mtimeMs === storeMtime) return store;
    store = null;
  }

  if (fs.existsSync(STORE_FILE)) {
    try {
      const raw = fs.readFileSync(STORE_FILE, "utf-8");
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed?.entries)) throw new Error("Production store is missing its entries collection.");
      storeMtime = fs.statSync(STORE_FILE).mtimeMs;
      store = {
        ...getInitialStore(),
        ...parsed,
      };
      let storeModified = false;
      // Ensure seed accounts exist
      for (const su of USERS) {
        if (!store.users.some((u) => u.id === su.id || u.email?.toLowerCase() === su.email?.toLowerCase())) {
          store.users.push(su);
          storeModified = true;
        }
      }

      // Ensure seed locations exist (e.g. LOC-NOI) and prune legacy locations (e.g. LOC-GN)
      if (!Array.isArray(store.locations)) {
        store.locations = [...LOCATIONS];
        storeModified = true;
      } else {
        for (const sl of LOCATIONS) {
          if (!store.locations.some((l) => l.location_id === sl.location_id)) {
            store.locations.push(sl);
            storeModified = true;
            console.log(`[CLOUD STORE] Added new seed location: ${sl.name} (${sl.location_id})`);
          }
        }
        // Only prune known legacy mock locations
        const prevLocLen = store.locations.length;
        store.locations = store.locations.filter((l) => l.location_id !== "LOC-GN");
        if (store.locations.length !== prevLocLen) {
          storeModified = true;
          console.log(`[CLOUD STORE] Pruned ${prevLocLen - store.locations.length} legacy locations.`);
        }
      }

      // Ensure seed plants exist (e.g. NGM 4010, NGM 4020, DMIC Noida 2060)
      for (const sp of PLANTS) {
        if (!store.plants.some((p) => p.plant_id === sp.plant_id)) {
          store.plants.push(sp);
          storeModified = true;
          console.log(`[CLOUD STORE] Added new seed plant: ${sp.name} (${sp.plant_id})`);
        }
      }

      // Prune legacy/removed mock plants (e.g. PLANT-U01, PLANT-U02, PLANT-U03)
      const legacyMockPlants = new Set(["PLANT-U01", "PLANT-U02", "PLANT-U03"]);
      const prevPlantLen = store.plants.length;
      store.plants = store.plants.filter((p) => !legacyMockPlants.has(p.plant_id));
      if (store.plants.length !== prevPlantLen) {
        storeModified = true;
        console.log(`[CLOUD STORE] Pruned ${prevPlantLen - store.plants.length} legacy plants.`);
      }

      // Ensure seed machines exist
      for (const sm of MACHINES) {
        if (!store.machines.some((m) => m.machine_id === sm.machine_id)) {
          store.machines.push(sm);
          storeModified = true;
        }
      }

      // Ensure seed reason codes exist (e.g. pdt_no_plan)
      for (const sr of REASON_CODES) {
        if (!store.reasonCodes.some((r) => r.reason_id === sr.reason_id)) {
          store.reasonCodes.push(sr);
          storeModified = true;
        }
      }

      if (store.master_seed_revision !== masterSeedRevision) {
        // Ensure seed master products exist and sync updated part_wt
        const existingMasterMap = new Map(
          store.master.map((m) => [`${m.plant_id || "1040"}_${m.sap_code}`, m])
        );
        let newMasterAdded = 0;
        let masterUpdated = 0;
        for (const sm of SEED_MASTER) {
          const key = `${sm.plant_id || "1040"}_${sm.sap_code}`;
          const existing = existingMasterMap.get(key);
          if (!existing) {
            store.master.push(sm);
            existingMasterMap.set(key, sm);
            newMasterAdded++;
          } else if (existing.part_wt === 1 && sm.part_wt && sm.part_wt !== 1) {
            existing.part_wt = sm.part_wt;
            if (sm.material_description && !existing.material_description) {
              existing.material_description = sm.material_description;
            }
            masterUpdated++;
          }
        }
        if (newMasterAdded > 0 || masterUpdated > 0) {
          console.log(`[CLOUD STORE] Synced ${newMasterAdded} new and ${masterUpdated} updated master products from seed data into cloud store.`);
          storeModified = true;
        }

        const plantPatch = applyMasterRows(store.master, PLANT_MASTER_UPDATES);
        if (plantPatch.added > 0 || plantPatch.updated > 0) {
          console.log(`[CLOUD STORE] Master sheet: added ${plantPatch.added}, updated ${plantPatch.updated} (PGEL 1040, PGTL 2020, NGM 4010).`);
          storeModified = true;
        }


        const familyUpdated = applyFamilyMoldsToMaster(store.master);
        if (familyUpdated > 0) {
          console.log(`[CLOUD STORE] Updated ${familyUpdated} master rows for 1+1 / 2+2 family molds.`);
          storeModified = true;
        }

        store.master_seed_revision = masterSeedRevision;
        storeModified = true;
      }

      if (!Array.isArray(store.accessRequests)) {
        store.accessRequests = [];
        storeModified = true;
      }

      if (!store.autoEmailConfig || typeof store.autoEmailConfig !== "object") {
        store.autoEmailConfig = getInitialStore().autoEmailConfig;
        storeModified = true;
      }

      if (!Array.isArray(store.emailLogs)) {
        store.emailLogs = [];
        storeModified = true;
      }

      if (Array.isArray(store.entries)) {
        for (const entry of store.entries) {
          if (normalizeEntryIdentity(entry)) storeModified = true;
        }
      }

      // Unlock every entry from 1 Oct through 16 Oct 2026
      if (sanitizeUnlockedWindowEntries(store.entries)) {
        storeModified = true;
      }
      if (storeModified) saveStore();
      return store;
    } catch (err) {
      console.error("[CLOUD STORE] Existing store could not be read. It was NOT replaced:", err.message);
      store = null;
      throw err;
    }
  }

  if (storeMtime || fs.existsSync(`${STORE_FILE}.bak`)) throw new Error("Production store missing. Restore it before accepting writes.");
  store = getInitialStore();
  store.master = store.master.map(row => ({ ...row }));
  applyMasterRows(store.master, PLANT_MASTER_UPDATES);
  applyFamilyMoldsToMaster(store.master);
  store.master_seed_revision = masterSeedRevision;
  saveStore();
  return store;
}

function saveStore() {
  if (!store) return;
  store.last_updated = new Date().toISOString();
  const tempFile = `${STORE_FILE}.${randomUUID()}.tmp`;
  const backupTemp = tempFile + ".bak";
  try {
    const fd = fs.openSync(tempFile, "wx");
    try {
      fs.writeFileSync(fd, JSON.stringify(store), "utf-8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (fs.existsSync(STORE_FILE)) {
      fs.copyFileSync(STORE_FILE, backupTemp, fs.constants.COPYFILE_FICLONE);
      fs.renameSync(backupTemp, STORE_FILE + ".bak");
    }
    fs.renameSync(tempFile, STORE_FILE);
    if (process.platform !== "win32") {
      const directory = fs.openSync(DATA_DIR, "r");
      try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
    }
    storeMtime = fs.statSync(STORE_FILE).mtimeMs;
  } catch (err) {
    store = null;
    console.error("[CLOUD STORE] Failed to write store file:", err.message);
    throw err;
  } finally {
    for (const file of [tempFile, backupTemp]) {
      try { fs.unlinkSync(file); } catch (err) {
        if (err.code !== "ENOENT") console.error("Could not remove temporary store file:", err.message);
      }
    }
  }
}

function newestFirst(a, b) {
  return (Date.parse(b.created_at || b.shift_date) || 0) - (Date.parse(a.created_at || a.shift_date) || 0)
    || String(b.entry_id).localeCompare(String(a.entry_id));
}

function dayIndex(entries) {
  if (entries !== indexedEntries) {
    entriesByDay = new Map();
    for (const row of entries) {
      const day = String(row.shift_date || "").slice(0, 10);
      if (!entriesByDay.has(day)) entriesByDay.set(day, { rows: [], sorted: null });
      entriesByDay.get(day).rows.push(row);
    }
    indexedEntries = entries;
    sortedEntries = null;
  }
  return entriesByDay;
}

export const cloudStorage = {
  entriesInRange(from, to) {
    const entries = loadStore().entries;
    if (!from && !to) return entries;
    const index = dayIndex(entries);
    if (from === to) return index.get(from)?.rows || [];
    const result = [];
    for (const [day, bucket] of index) {
      if ((!from || day >= from) && (!to || day <= to)) {
        for (const row of bucket.rows) result.push(row);
      }
    }
    return result;
  },

  entriesForRegister(from, to) {
    const entries = loadStore().entries;
    const index = dayIndex(entries);
    if (from && from === to) {
      const bucket = index.get(from);
      if (!bucket) return [];
      return bucket.sorted ??= [...bucket.rows].sort(newestFirst);
    }
    if (from || to) return this.entriesInRange(from, to).sort(newestFirst);
    return sortedEntries ??= [...entries].sort(newestFirst);
  },

  getRevision() {
    return [loadStore().last_updated, storeMtime];
  },

  getBootstrap() {
    const s = loadStore();
    return {
      users: s.users,
      master: s.master,
      machines: s.machines,
      shifts: s.shifts,
      locations: s.locations,
      plants: s.plants,
      reasonCodes: s.reasonCodes,
      entries: s.entries,
      auditLog: s.auditLog,
      accessRequests: s.accessRequests || [],
    };
  },

  getUsers() {
    return loadStore().users;
  },

  saveUser(userData) {
    const s = loadStore();
    const cleanEmail = (userData.email || "").trim().toLowerCase();
    const cleanUsername = (userData.username || cleanEmail.split("@")[0] || `user_${Date.now()}`).trim();
    const cleanEmpCode = (userData.employee_code || "").trim();

    const existingIndex = s.users.findIndex(u => u.id === userData.id);
    const identityConflict = s.users.find(u =>
      u.id !== userData.id &&
      ((cleanEmail && u.email?.toLowerCase() === cleanEmail) ||
        (cleanEmpCode && u.employee_code?.toLowerCase() === cleanEmpCode.toLowerCase()))
    );
    if (identityConflict) {
      const error = new Error("Email or employee code is already assigned to another user.");
      error.status = 409;
      throw error;
    }

    const isAll =
      userData.scope_type === "all" ||
      (Array.isArray(userData.assigned_plant_ids) && userData.assigned_plant_ids.includes("all"));

    let assignedPlantIds = ["1040"];
    let assignedLocationIds = [];
    let assignedLocationId = "LOC-PUN";

    if (isAll) {
      assignedPlantIds = ["all"];
      assignedLocationIds = ["all"];
      assignedLocationId = "all";
    } else {
      const validPlants = (Array.isArray(userData.assigned_plant_ids)
        ? userData.assigned_plant_ids
        : [userData.assigned_plant_ids]
      ).filter((id) => id && id !== "all");

      assignedPlantIds = validPlants.length > 0 ? validPlants : ["1040"];
      assignedLocationIds = (Array.isArray(userData.assigned_location_ids)
        ? userData.assigned_location_ids
        : []
      ).filter((id) => id && id !== "all");

      const firstPlant = (s.plants || []).find((p) => assignedPlantIds.includes(p.plant_id));
      assignedLocationId =
        userData.assigned_location_id && userData.assigned_location_id !== "all"
          ? userData.assigned_location_id
          : firstPlant?.location_id || assignedLocationIds[0] || "LOC-PUN";
    }

    const userObj = {
      id: userData.id || `u_${Date.now()}`,
      username: cleanUsername,
      email: cleanEmail,
      employee_code: cleanEmpCode,
      name: userData.name || cleanUsername,
      role: userData.role || "operator",
      department: userData.department || "",
      assigned_location_id: assignedLocationId,
      assigned_location_ids: assignedLocationIds,
      assigned_plant_ids: assignedPlantIds,
      created_at: userData.created_at || new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    if (existingIndex >= 0) {
      s.users[existingIndex] = { ...s.users[existingIndex], ...userObj };
    } else {
      s.users.push(userObj);
    }

    saveStore();
    console.log(`[CLOUD STORE] Saved user: ${userObj.name} (${userObj.email}), role: ${userObj.role}, plants: ${JSON.stringify(userObj.assigned_plant_ids)}`);
    return userObj;
  },

  deleteUser(userId) {
    const s = loadStore();
    if (userId === "u_admin") {
      throw new Error("Cannot delete primary system administrator");
    }
    const initialLen = s.users.length;
    s.users = s.users.filter((u) => u.id !== userId && u.username !== userId);
    if (s.users.length !== initialLen) {
      saveStore();
      console.log(`[CLOUD STORE] Deleted user on AWS: ${userId}`);
      return true;
    }
    return false;
  },

  getEntries() {
    return loadStore().entries;
  },

  saveEntry(entry, auditEntry) {
    return this.saveEntriesBatch([entry], auditEntry)[0];
  },

  saveEntriesBatch(entriesList, auditEntry) {
    const s = loadStore();
    const byId = new Map(s.entries.map(e => [e.entry_id, e]));
    const key = e => JSON.stringify([String(e.plant_id || "1040"), String(e.shift_date || "").slice(0, 10), String(e.shift_id), String(e.machine_id)]);
    const byShift = new Map(s.entries.map(e => [key(e), e]));
    const replacements = new Map();
    const added = [];
    const processed = [];
    for (const entry of entriesList) {
      if (!entry.entry_id) {
        entry.entry_id = `ent_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      }
      normalizeEntryIdentity(entry);
      const shiftDay = String(entry.shift_date || "").slice(0, 10);
      if ((shiftDay >= "2026-10-01" && shiftDay <= "2026-10-16") || shiftDay === "2026-10-19" || shiftDay === "2026-10-20" || shiftDay === "2026-10-23") {
        entry.status = "submitted";
        entry.locked_at = null;
      }
      const grants = s.accessRequests || [];
      const now = Date.now();
      const hasGrant = grants.some(
        (g) =>
          g.status === "approved" &&
          (!g.requested_by || g.requested_by === "*" || g.requested_by === "all" || g.is_special || g.requested_by === entry.entered_by) &&
          String(g.plant_id || "1040") === String(entry.plant_id || "1040") &&
          g.unlock_until &&
          new Date(g.unlock_until).getTime() > now &&
          (g.dates || []).includes(shiftDay)
      );
      if (hasGrant) {
        entry.status = "submitted";
        entry.locked_at = null;
      }
      const existing = byId.get(entry.entry_id) || byShift.get(key(entry));
      if (existing && key(existing) !== key(entry)) throw new Error("Entry identity mismatch.");
      if ("expected_updated_at" in entry && entry.expected_updated_at !== existing?.updated_at &&
          entry.save_request_id && existing?.save_request_id === entry.save_request_id) {
        processed.push(existing);
        continue;
      }
      if ("expected_updated_at" in entry && (existing?.updated_at || null) !== entry.expected_updated_at) {
        const err = new Error("This row changed since it was opened. Your changes have not been saved. Review the latest entry before retrying.");
        err.status = 409;
        throw err;
      }
      delete entry.expected_updated_at;
      const updatedEntry = { ...entry, entry_id: existing?.entry_id || entry.entry_id,
        updated_at: new Date(Math.max(Date.now(), (Date.parse(existing?.updated_at) || 0) + 1)).toISOString() };
      if (!existing) added.push(updatedEntry.entry_id);
      replacements.set(updatedEntry.entry_id, updatedEntry);
      byId.set(updatedEntry.entry_id, updatedEntry);
      byShift.set(key(updatedEntry), updatedEntry);
      processed.push(updatedEntry);
    }

    if (!replacements.size) return processed;
    s.entries = [...added.reverse().map(id => replacements.get(id)), ...s.entries.map(e => replacements.get(e.entry_id) || e)];
    if (auditEntry) {
      s.auditLog.unshift({
        id: auditEntry.id || `aud_${Date.now()}`,
        action: auditEntry.action || "UPDATE",
        summary: auditEntry.summary || "System action",
        changed_by: auditEntry.changed_by || "u_admin",
        changed_by_name: auditEntry.changed_by_name || "Admin",
        changed_at: new Date().toISOString(),
      });
      if (s.auditLog.length > 500) {
        s.auditLog = s.auditLog.slice(0, 500);
      }
    }
    saveStore();
    console.log(`[CLOUD STORE] Batch saved ${processed.length} entries on AWS Cloud`);
    return processed;
  },

  deleteEntry(entryId) {
    const s = loadStore();
    const initialLen = s.entries.length;
    s.entries = s.entries.filter((e) => e.entry_id !== entryId);
    if (s.entries.length !== initialLen) {
      saveStore();
      console.log(`[CLOUD STORE] Deleted entry on AWS: ${entryId}`);
      return true;
    }
    return false;
  },

  saveProduct(product) {
    const s = loadStore();
    const cleanSap = (product.sap_code || "").trim();
    if (!cleanSap) throw new Error("SAP code is required");

    const plantId = String(product.plant_id || "1040");
    const idx = s.master.findIndex((p) => p.sap_code === cleanSap && String(p.plant_id || "1040") === plantId);
    const prodObj = {
      ...product,
      sap_code: cleanSap,
      plant_id: product.plant_id || "1040",
      updated_at: new Date().toISOString(),
    };

    if (idx >= 0) {
      s.master[idx] = prodObj;
    } else {
      s.master.push(prodObj);
    }

    saveStore();
    return prodObj;
  },

  deleteProduct(sap_code, plantId) {
    const s = loadStore();
    const initialLen = s.master.length;
    s.master = s.master.filter((p) => !(p.sap_code === sap_code && String(p.plant_id || "1040") === String(plantId || "")));
    if (s.master.length !== initialLen) {
      saveStore();
      return true;
    }
    return false;
  },

  saveMachine(machine) {
    const s = loadStore();
    const cleanId = (machine.machine_id || "").trim().toUpperCase();
    if (!cleanId) throw new Error("Machine ID is required");

    const idx = s.machines.findIndex((m) => m.machine_id === cleanId);
    const machineObj = {
      ...machine,
      machine_id: cleanId,
      plant_id: machine.plant_id || "1040",
      updated_at: new Date().toISOString(),
    };

    if (idx >= 0) {
      s.machines[idx] = machineObj;
    } else {
      s.machines.push(machineObj);
    }

    saveStore();
    return machineObj;
  },

  deleteMachine(machineId) {
    const s = loadStore();
    const initialLen = s.machines.length;
    s.machines = s.machines.filter((m) => m.machine_id !== machineId);
    if (s.machines.length !== initialLen) {
      saveStore();
      return true;
    }
    return false;
  },

  // Locations CRUD
  saveLocation(loc) {
    const s = loadStore();
    const cleanId = (loc.location_id || "").trim().toUpperCase();
    const cleanName = (loc.name || "").trim();
    if (!cleanId || !cleanName) throw new Error("Location ID and Name are required");
    if (!s.locations) s.locations = [];
    const idx = s.locations.findIndex((l) => l.location_id === cleanId);
    const locObj = { location_id: cleanId, name: cleanName, updated_at: new Date().toISOString() };
    if (idx >= 0) {
      s.locations[idx] = locObj;
    } else {
      s.locations.push(locObj);
    }
    saveStore();
    console.log(`[CLOUD STORE] Saved location: ${locObj.name} (${locObj.location_id})`);
    return locObj;
  },

  deleteLocation(locId) {
    const s = loadStore();
    const hasPlants = (s.plants || []).some((p) => p.location_id === locId);
    if (hasPlants) throw new Error("Cannot delete location because plants are assigned to it");
    const initLen = (s.locations || []).length;
    s.locations = (s.locations || []).filter((l) => l.location_id !== locId);
    if (s.locations.length !== initLen) {
      saveStore();
      console.log(`[CLOUD STORE] Deleted location: ${locId}`);
      return true;
    }
    return false;
  },

  // Plants CRUD
  savePlant(plant) {
    const s = loadStore();
    const cleanId = (plant.plant_id || "").trim().toUpperCase();
    const cleanName = (plant.name || "").trim();
    const locId = (plant.location_id || "").trim();
    if (!cleanId || !cleanName) throw new Error("Plant Code and Name are required");
    if (!s.plants) s.plants = [];
    const idx = s.plants.findIndex((p) => p.plant_id === cleanId);
    const plantObj = { plant_id: cleanId, name: cleanName, location_id: locId, updated_at: new Date().toISOString() };
    if (idx >= 0) {
      s.plants[idx] = plantObj;
    } else {
      s.plants.push(plantObj);
    }
    saveStore();
    console.log(`[CLOUD STORE] Saved plant: ${plantObj.name} (${plantObj.plant_id})`);
    return plantObj;
  },

  deletePlant(plantId) {
    const s = loadStore();
    const initLen = (s.plants || []).length;
    s.plants = (s.plants || []).filter((p) => p.plant_id !== plantId);
    if (s.plants.length !== initLen) {
      saveStore();
      console.log(`[CLOUD STORE] Deleted plant: ${plantId}`);
      return true;
    }
    return false;
  },

  // Shifts CRUD
  saveShift(shift) {
    const s = loadStore();
    const cleanId = (shift.shift_id || "").trim();
    if (!cleanId) throw new Error("Shift ID is required");
    if (!s.shifts) s.shifts = [];
    const idx = s.shifts.findIndex((sh) => sh.shift_id === cleanId);
    const shiftObj = { ...shift, shift_id: cleanId, updated_at: new Date().toISOString() };
    if (idx >= 0) {
      s.shifts[idx] = shiftObj;
    } else {
      s.shifts.push(shiftObj);
    }
    saveStore();
    console.log(`[CLOUD STORE] Saved shift: ${shiftObj.name || shiftObj.shift_id}`);
    return shiftObj;
  },

  saveAllShifts(shifts) {
    const s = loadStore();
    if (!Array.isArray(shifts) || shifts.length === 0) throw new Error("Shifts array required");
    s.shifts = shifts.map((sh) => ({ ...sh, updated_at: new Date().toISOString() }));
    saveStore();
    console.log(`[CLOUD STORE] Saved ${shifts.length} shifts standard`);
    return s.shifts;
  },

  deleteShift(shiftId) {
    const s = loadStore();
    const initLen = (s.shifts || []).length;
    s.shifts = (s.shifts || []).filter((sh) => sh.shift_id !== shiftId);
    if (s.shifts.length !== initLen) {
      saveStore();
      console.log(`[CLOUD STORE] Deleted shift: ${shiftId}`);
      return true;
    }
    return false;
  },

  // Downtime Reasons CRUD
  saveReason(reason) {
    const s = loadStore();
    const cleanId = (reason.reason_id || "").trim();
    if (!cleanId) throw new Error("Reason ID is required");
    if (!s.reasonCodes) s.reasonCodes = [];
    const idx = s.reasonCodes.findIndex((r) => r.reason_id === cleanId);
    const reasonObj = { ...reason, reason_id: cleanId, updated_at: new Date().toISOString() };
    if (idx >= 0) {
      s.reasonCodes[idx] = reasonObj;
    } else {
      s.reasonCodes.push(reasonObj);
    }
    saveStore();
    console.log(`[CLOUD STORE] Saved downtime reason: ${reasonObj.description || reasonObj.reason_id}`);
    return reasonObj;
  },

  deleteReason(reasonId) {
    const s = loadStore();
    const initLen = (s.reasonCodes || []).length;
    s.reasonCodes = (s.reasonCodes || []).filter((r) => r.reason_id !== reasonId);
    if (s.reasonCodes.length !== initLen) {
      saveStore();
      console.log(`[CLOUD STORE] Deleted downtime reason: ${reasonId}`);
      return true;
    }
    return false;
  },

  listAccessRequests() {
    return loadStore().accessRequests || [];
  },

  createAccessRequest(body) {
    const s = loadStore();
    if (!Array.isArray(s.accessRequests)) s.accessRequests = [];
    const dates = Array.isArray(body.dates) ? [...new Set(body.dates.map((d) => String(d).slice(0, 10)))].filter(Boolean).sort() : [];
    if (!body.requested_by || dates.length === 0) {
      throw new Error("Operator and at least one date are required.");
    }
    if (dates.length > 31) throw new Error("Request at most 31 days at a time.");
    const pending = s.accessRequests.find(
      (r) => r.status === "pending" && r.requested_by === body.requested_by && r.plant_id === (body.plant_id || "1040")
    );
    if (pending) throw new Error("You already have a pending request. Wait for the Plant Head.");
    const request = {
      id: `req_${Date.now()}`,
      plant_id: body.plant_id || "1040",
      requested_by: body.requested_by,
      requested_by_name: body.requested_by_name || "Operator",
      dates,
      note: String(body.note || "").slice(0, 300),
      status: "pending",
      created_at: new Date().toISOString(),
      decided_by: null,
      decided_by_name: null,
      decided_at: null,
      unlock_until: null,
    };
    s.accessRequests.unshift(request);
    saveStore();
    return request;
  },

  decideAccessRequest(id, { approve, decided_by, decided_by_name }) {
    const s = loadStore();
    const request = (s.accessRequests || []).find((r) => r.id === id);
    if (!request) throw new Error("Request not found.");
    if (request.status !== "pending") throw new Error("This request is already decided.");
    request.status = approve ? "approved" : "rejected";
    request.decided_by = decided_by || null;
    request.decided_by_name = decided_by_name || null;
    request.decided_at = new Date().toISOString();
    request.unlock_until = approve ? new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString() : null;
    saveStore();
    return request;
  },

  createSpecialApproval({ plant_ids, dates, duration_hours, note, user }) {
    const s = loadStore();
    if (!Array.isArray(s.accessRequests)) s.accessRequests = [];
    const cleanDates = Array.isArray(dates)
      ? [...new Set(dates.map((d) => String(d).slice(0, 10)))].filter(Boolean).sort()
      : [];
    if (cleanDates.length === 0) {
      throw new Error("At least one date is required.");
    }
    const cleanPlantIds = Array.isArray(plant_ids) ? [...new Set(plant_ids.map(String))].filter(Boolean) : [];
    if (cleanPlantIds.length === 0) {
      throw new Error("At least one plant is required.");
    }
    const duration = Math.max(0.5, Math.min(168, Number(duration_hours) || 24));
    const now = Date.now();
    const unlockUntilIso = new Date(now + duration * 60 * 60 * 1000).toISOString();
    const createdRequests = [];

    cleanPlantIds.forEach((plantId) => {
      const req = {
        id: `req_sp_${now}_${plantId}_${Math.random().toString(36).slice(2, 6)}`,
        is_special: true,
        plant_id: plantId,
        requested_by: "*",
        requested_by_name: `All Operators (Special Approval)`,
        dates: cleanDates,
        duration_hours: duration,
        note: String(note || "Special Approval granted by Plant Head").slice(0, 300),
        status: "approved",
        created_at: new Date(now).toISOString(),
        decided_by: user?.id || null,
        decided_by_name: user?.name || "Plant Head",
        decided_at: new Date(now).toISOString(),
        unlock_until: unlockUntilIso,
      };
      s.accessRequests.unshift(req);
      createdRequests.push(req);
    });

    s.auditLog.unshift({
      id: `aud_${now}`,
      action: "SPECIAL_APPROVAL",
      summary: `✨ Special Approval: Unlocked dates [${cleanDates.join(", ")}] for Plant(s) [${cleanPlantIds.join(", ")}] for ${duration}h by ${user?.name || "Plant Head"}`,
      changed_by: user?.id || "plant_head",
      changed_by_name: user?.name || "Plant Head",
      changed_at: new Date(now).toISOString(),
    });
    if (s.auditLog.length > 500) s.auditLog = s.auditLog.slice(0, 500);

    // Immediately unlock any existing entries in the database for these plants and dates
    if (Array.isArray(s.entries)) {
      s.entries.forEach((e) => {
        const shiftDay = String(e.shift_date || "").slice(0, 10);
        if (cleanPlantIds.includes(String(e.plant_id || "1040")) && cleanDates.includes(shiftDay)) {
          if (e.status === "locked") {
            e.status = "submitted";
            e.locked_at = null;
          }
        }
      });
    }

    saveStore();
    return createdRequests;
  },

  revokeAccessRequest(id, user) {
    const s = loadStore();
    const request = (s.accessRequests || []).find((r) => r.id === id);
    if (!request) throw new Error("Request not found.");
    request.status = "revoked";
    request.unlock_until = new Date().toISOString();
    request.revoked_by = user?.id || null;
    request.revoked_by_name = user?.name || null;
    request.revoked_at = new Date().toISOString();

    s.auditLog.unshift({
      id: `aud_${Date.now()}`,
      action: "REVOKE_APPROVAL",
      summary: `🔒 Revoked unlock permission for Plant ${request.plant_id} on dates [${(request.dates || []).join(", ")}] by ${user?.name || "Plant Head"}`,
      changed_by: user?.id || "plant_head",
      changed_by_name: user?.name || "Plant Head",
      changed_at: new Date().toISOString(),
    });
    if (s.auditLog.length > 500) s.auditLog = s.auditLog.slice(0, 500);

    saveStore();
    return request;
  },

  getAutoEmailConfig() {
    const s = loadStore();
    const cfg = s.autoEmailConfig || getInitialStore().autoEmailConfig;
    if (!Array.isArray(cfg.rules) || cfg.rules.length === 0) {
      cfg.rules = [
        {
          id: "rule_1",
          name: "PGTL & NGM Daily Notification",
          enabled: cfg.enabled ?? false,
          scheduleTime: cfg.scheduleTime || "07:00",
          selectedPlants: cfg.selectedPlants && cfg.selectedPlants.length > 0 ? cfg.selectedPlants : ["2020", "4010"],
          recipientsTo: cfg.recipientsTo || [],
          recipientsCc: cfg.recipientsCc || [],
          recipientsBcc: cfg.recipientsBcc || [],
          subject: cfg.subject || "Daily Cycle Time Tracker Report - [DATE] (PGTL & NGM)",
          bodyIntro: cfg.bodyIntro || "",
          period: cfg.period || "yesterday",
          dateMode: cfg.dateMode || "yesterday",
          specificDate: cfg.specificDate || "",
          threshold: cfg.threshold || 110,
          minHours: cfg.minHours ?? 2,
          lastSentAt: cfg.lastSentAt || null,
          lastSentDateStr: cfg.lastSentDateStr || null,
          lastStatus: cfg.lastStatus || null,
          lastError: cfg.lastError || null,
        }
      ];
    }
    return cfg;
  },

  saveAutoEmailConfig(cfg) {
    const s = loadStore();
    const existing = s.autoEmailConfig || getInitialStore().autoEmailConfig;
    let rules = cfg.rules;
    if (Array.isArray(rules)) {
      rules = rules.map((r, i) => ({
        ...r,
        id: r.id || `rule_${Date.now()}_${i}`,
        name: r.name || `Notification Rule ${i + 1}`,
      }));
    }
    s.autoEmailConfig = {
      ...existing,
      ...cfg,
      ...(rules ? { rules } : {}),
      updated_at: new Date().toISOString(),
    };
    saveStore();
    return s.autoEmailConfig;
  },

  updateAutoEmailRule(ruleId, updates) {
    const s = loadStore();
    const cfg = this.getAutoEmailConfig();
    const rules = Array.isArray(cfg.rules) ? [...cfg.rules] : [];
    const idx = rules.findIndex((r) => r.id === ruleId);
    if (idx >= 0) {
      rules[idx] = { ...rules[idx], ...updates };
      s.autoEmailConfig = { ...cfg, rules };
      saveStore();
      return rules[idx];
    }
    return null;
  },

  getEmailLogs() {
    const s = loadStore();
    return s.emailLogs || [];
  },

  addEmailLog(logEntry) {
    const s = loadStore();
    if (!Array.isArray(s.emailLogs)) s.emailLogs = [];
    s.emailLogs.unshift({
      id: logEntry.id || `elog_${Date.now()}_${Math.random().toString(36).substr(2, 4)}`,
      timestamp: new Date().toISOString(),
      type: logEntry.type || "scheduled",
      status: logEntry.status || "success",
      ruleId: logEntry.ruleId || null,
      ruleName: logEntry.ruleName || "",
      recipients: logEntry.recipients || [],
      plants: logEntry.plants || [],
      subject: logEntry.subject || "",
      message: logEntry.message || "",
      error: logEntry.error || null,
    });
    if (s.emailLogs.length > 100) {
      s.emailLogs = s.emailLogs.slice(0, 100);
    }
    saveStore();
  },
};
