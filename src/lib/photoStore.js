// Photo storage outside localStorage.
//
// Records keep a short reference string ("xlife-photo:<id>") instead of a
// multi-hundred-KB data URL, so localStorage no longer hits its ~5 MB quota.
//  - iOS/Android (Capacitor): JPEG files in the app's private Data directory
//    via @capacitor/filesystem (photos/<id>.jpg). Not visible in the Photos app.
//  - Web/dev: IndexedDB database "xlife", object store "photos".
// Legacy data URLs (and any http(s) URL) are still accepted everywhere and
// rendered as-is, so old records keep working before/without migration.

import { Capacitor } from "@capacitor/core";
import { Filesystem, Directory } from "@capacitor/filesystem";
import { createId } from "./storage";

export const PHOTO_REF_PREFIX = "xlife-photo:";
const DB_NAME = "xlife";
const STORE = "photos";
const urlCache = new Map();

// Optional in-memory backend used only by Node unit tests.
let testPhotoStore = null;
export function installTestPhotoStore(adapter = null) {
  testPhotoStore = adapter;
  if (!adapter) {
    heldPhotoRefs.clear();
    urlCache.clear();
  }
}

const heldPhotoRefs = new Set();
export function holdPhotoRef(ref) {
  if (isPhotoRef(ref)) heldPhotoRefs.add(ref);
}
export function releasePhotoRef(ref) {
  if (isPhotoRef(ref)) heldPhotoRefs.delete(ref);
}

let maintenance = Promise.resolve();
function withPhotoMaintenance(fn) {
  let release;
  const ready = new Promise((resolve) => { release = resolve; });
  const started = maintenance.then(() => {});
  maintenance = started.then(() => ready);
  return started.then(fn, fn).finally(() => release());
}

function isAppStorageKey(key) {
  return Boolean(key) && (key.startsWith("dayflow_") || key.startsWith("xlife_"));
}

function isUploadCacheKey(key) {
  return key === "xlife_cloud_uploaded_photos" || key.startsWith("xlife_cloud_uploaded_photos:");
}

export function readAppStorageSnapshot(storage) {
  const keys = {};
  if (!storage) return { keys, uncertain: true, reason: "no-storage" };
  let names;
  try {
    names = [];
    for (let i = 0; i < storage.length; i += 1) names.push(storage.key(i));
  } catch {
    return { keys, uncertain: true, reason: "cannot-list-keys" };
  }
  for (const key of names) {
    if (!isAppStorageKey(key)) continue;
    try {
      keys[key] = storage.getItem(key);
    } catch {
      return { keys, uncertain: true, reason: `unreadable:${key}` };
    }
  }
  return { keys, uncertain: false, reason: "" };
}

function snapshotsEqual(a, b) {
  if (!a || !b || a.uncertain || b.uncertain) return false;
  const aKeys = Object.keys(a.keys).sort();
  const bKeys = Object.keys(b.keys).sort();
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key, i) => key === bKeys[i] && a.keys[key] === b.keys[key]);
}

export function collectReferencedPhotoRefsFromSnapshot(snapshot) {
  const refs = new Set();
  if (!snapshot || snapshot.uncertain) return { refs, uncertain: true, reason: snapshot?.reason || "uncertain" };
  for (const [key, raw] of Object.entries(snapshot.keys)) {
    if (raw == null || raw === "" || isUploadCacheKey(key)) continue;
    if (isPhotoRef(raw)) {
      refs.add(raw);
      continue;
    }
    const maybeJson = raw.includes(PHOTO_REF_PREFIX) || /^\s*[[{"]/.test(raw);
    if (!maybeJson) continue;
    try {
      collectPhotoRefs(JSON.parse(raw), refs);
    } catch {
      if (String(raw).includes(PHOTO_REF_PREFIX)) {
        return { refs, uncertain: true, reason: `unparsed:${key}` };
      }
    }
  }
  return { refs, uncertain: false, reason: "" };
}

export function collectReferencedPhotoRefs(storage) {
  return collectReferencedPhotoRefsFromSnapshot(readAppStorageSnapshot(storage));
}

// Fail closed: never delete when references are uncertain or storage changed.
export function planOrphanPhotoSweep({ referenced = [], stored = [], held = [], uncertain = false } = {}) {
  if (uncertain) return { deleteRefs: [], skip: "uncertain" };
  const keep = new Set([...(referenced || []), ...(held || [])]);
  const deleteRefs = [];
  for (const ref of stored || []) {
    if (!isPhotoRef(ref)) continue;
    const id = photoRefId(ref);
    if (!id || `${PHOTO_REF_PREFIX}${id}` !== ref) continue;
    if (!keep.has(ref)) deleteRefs.push(ref);
  }
  return { deleteRefs, skip: "" };
}

export async function sweepOrphanPhotos({ storage } = {}) {
  const store = storage || (typeof localStorage === "undefined" ? null : localStorage);
  if (!store) return { deleted: [], skipped: "no-storage" };
  return withPhotoMaintenance(async () => {
    const first = readAppStorageSnapshot(store);
    const firstRefs = collectReferencedPhotoRefsFromSnapshot(first);
    if (first.uncertain || firstRefs.uncertain) {
      return { deleted: [], skipped: "uncertain" };
    }
    let stored;
    try {
      stored = await listPhotoRefs();
    } catch {
      return { deleted: [], skipped: "uncertain" };
    }
    const second = readAppStorageSnapshot(store);
    const secondRefs = collectReferencedPhotoRefsFromSnapshot(second);
    if (second.uncertain || secondRefs.uncertain || !snapshotsEqual(first, second)) {
      return { deleted: [], skipped: "changed" };
    }
    const planned = planOrphanPhotoSweep({
      referenced: secondRefs.refs,
      stored,
      held: heldPhotoRefs,
    });
    const deleted = [];
    for (const ref of planned.deleteRefs) {
      const third = readAppStorageSnapshot(store);
      const thirdRefs = collectReferencedPhotoRefsFromSnapshot(third);
      if (
        third.uncertain
        || thirdRefs.uncertain
        || !snapshotsEqual(second, third)
        || thirdRefs.refs.has(ref)
        || heldPhotoRefs.has(ref)
      ) {
        return { deleted, skipped: "changed" };
      }
      await deletePhoto(ref);
      deleted.push(ref);
    }
    for (const ref of [...heldPhotoRefs]) {
      if (secondRefs.refs.has(ref)) heldPhotoRefs.delete(ref);
    }
    return { deleted, skipped: "" };
  });
}

let sweepTimer = null;
export function scheduleOrphanPhotoSweep(delayMs = 800) {
  if (typeof setTimeout !== "function") return sweepOrphanPhotos();
  if (sweepTimer) clearTimeout(sweepTimer);
  sweepTimer = setTimeout(() => {
    sweepTimer = null;
    sweepOrphanPhotos().catch(() => {});
  }, delayMs);
}


export function isPhotoRef(value) {
  return typeof value === "string" && value.startsWith(PHOTO_REF_PREFIX);
}

export function isInlinePhoto(value) {
  return typeof value === "string" && value.startsWith("data:image/");
}

function hasNativeFiles() {
  return Capacitor.isNativePlatform() && Capacitor.isPluginAvailable("Filesystem");
}

let dbPromise = null;
function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(new Error("IndexedDB is not available."));
        return;
      }
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    dbPromise.catch(() => { dbPromise = null; });
  }
  return dbPromise;
}

async function idb(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const request = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(request?.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("Photo save was aborted."));
  });
}

function refId(ref) {
  return ref.slice(PHOTO_REF_PREFIX.length).replace(/[^a-zA-Z0-9-]/g, "");
}

async function writeAndVerify(id, dataUrl) {
  if (testPhotoStore?.put) {
    await testPhotoStore.put(id, dataUrl);
    return;
  }
  if (hasNativeFiles()) {
    const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
    if (!base64) throw new Error("Photo could not be verified after saving.");
    await Filesystem.writeFile({ path: `photos/${id}.jpg`, data: base64, directory: Directory.Data, recursive: true });
    await Filesystem.stat({ path: `photos/${id}.jpg`, directory: Directory.Data });
    const { data } = await Filesystem.readFile({ path: `photos/${id}.jpg`, directory: Directory.Data });
    const stored = typeof data === "string" ? data.length > 0 : Boolean(data?.size || data);
    if (!stored) throw new Error("Photo could not be verified after saving.");
  } else {
    await idb("readwrite", (store) => store.put(dataUrl, id));
    const check = await idb("readonly", (store) => store.get(id));
    if (check !== dataUrl) throw new Error("Photo could not be verified after saving.");
  }
}

// Stores a data URL under a known reference (used when restoring from a backup
// or from the cloud). Verifies with a stat/read-back before returning.
export async function savePhotoWithRef(ref, dataUrl) {
  if (!isPhotoRef(ref) || !isInlinePhoto(dataUrl)) return;
  const id = refId(ref);
  await writeAndVerify(id, dataUrl);
  urlCache.delete(ref);
  holdPhotoRef(ref);
}

// True only when the file / IndexedDB value can actually be read, not merely
// when a URI can be generated (getUri succeeds for a missing path).
export async function hasPhoto(ref) {
  if (!isPhotoRef(ref)) return false;
  const id = refId(ref);
  try {
    if (testPhotoStore?.get) return Boolean(await testPhotoStore.get(id));
    if (hasNativeFiles()) {
      const { size } = await Filesystem.stat({ path: `photos/${id}.jpg`, directory: Directory.Data });
      if (size === 0) return false;
      const { data } = await Filesystem.readFile({ path: `photos/${id}.jpg`, directory: Directory.Data });
      return Boolean(typeof data === "string" ? data : data?.size);
    }
    const check = await idb("readonly", (store) => store.get(id));
    return Boolean(check);
  } catch {
    return false;
  }
}

export function photoRefId(ref) {
  return isPhotoRef(ref) ? refId(ref) : "";
}

// Saves a data URL and returns a reference. Throws if the photo could not be
// stored and read back, so callers can keep the inline data URL instead.
export async function savePhoto(dataUrl) {
  if (!isInlinePhoto(dataUrl)) return dataUrl;
  const id = createId();
  const ref = `${PHOTO_REF_PREFIX}${id}`;
  await writeAndVerify(id, dataUrl);
  urlCache.set(ref, dataUrl);
  holdPhotoRef(ref);
  return ref;
}

// Best effort: keep the inline data URL if the photo store is unavailable.
export async function persistPhoto(dataUrl) {
  try {
    return await savePhoto(dataUrl);
  } catch {
    return dataUrl;
  }
}

// Returns a URL an <img> can display, or "" when the photo is missing.
export async function resolvePhoto(value) {
  if (!value) return "";
  if (!isPhotoRef(value)) return value;
  if (urlCache.has(value)) return urlCache.get(value);
  const id = refId(value);
  let url;
  try {
    if (hasNativeFiles()) {
      const { uri } = await Filesystem.getUri({ path: `photos/${id}.jpg`, directory: Directory.Data });
      url = Capacitor.convertFileSrc(uri);
    } else {
      url = (await idb("readonly", (store) => store.get(id))) || "";
    }
  } catch {
    url = "";
  }
  if (url) urlCache.set(value, url);
  return url;
}

// Data URL form (for export, AI analysis, cloud upload).
export async function readPhotoAsDataUrl(value) {
  if (!value) return "";
  if (!isPhotoRef(value)) return value;
  const id = refId(value);
  if (hasNativeFiles()) {
    const { data } = await Filesystem.readFile({ path: `photos/${id}.jpg`, directory: Directory.Data });
    return typeof data === "string" ? `data:image/jpeg;base64,${data}` : await blobToDataUrl(data);
  }
  return (await idb("readonly", (store) => store.get(id))) || "";
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export async function deletePhoto(value) {
  if (!isPhotoRef(value)) return;
  const id = refId(value);
  urlCache.delete(value);
  try {
    if (testPhotoStore?.delete) await testPhotoStore.delete(id);
    else if (hasNativeFiles()) await Filesystem.deleteFile({ path: `photos/${id}.jpg`, directory: Directory.Data });
    else await idb("readwrite", (store) => store.delete(id));
  } catch {
    // Already gone.
  }
}


export function collectPhotoRefs(value, out = new Set()) {
  if (isPhotoRef(value)) out.add(value);
  else if (Array.isArray(value)) value.forEach((item) => collectPhotoRefs(item, out));
  else if (value && typeof value === "object") Object.values(value).forEach((item) => collectPhotoRefs(item, out));
  return out;
}

// Every photo currently in the store, including ones no record points at.
export async function listPhotoRefs() {
  if (testPhotoStore?.list) {
    return (await testPhotoStore.list()).map((id) => `${PHOTO_REF_PREFIX}${id}`);
  }
  if (hasNativeFiles()) {
    try {
      const { files } = await Filesystem.readdir({ path: "photos", directory: Directory.Data });
      return (files || [])
        .map((file) => file.name || file)
        .filter((name) => /^[a-zA-Z0-9-]+\.jpg$/i.test(String(name)))
        .map((name) => `${PHOTO_REF_PREFIX}${String(name).replace(/\.jpg$/i, "")}`);
    } catch {
      return [];
    }
  }
  try {
    const keys = await idb("readonly", (store) => store.getAllKeys());
    return (keys || []).map((id) => `${PHOTO_REF_PREFIX}${id}`);
  } catch {
    return [];
  }
}

// ---- One-time, non-destructive migration of inline photos ----------------
// Walks every Xlife localStorage value, moves inline data:image URLs into the
// photo store and replaces them with references. A key is only rewritten after
// every photo in it was saved and verified; on any failure the key is left
// untouched (and retried next launch). The same data URL is stored once.
const MIGRATION_FLAG = "xlife_photo_migration_v1";

function isAppKey(key) {
  return key.startsWith("dayflow_") || key.startsWith("xlife_");
}

async function replaceInline(value, seen) {
  if (isInlinePhoto(value)) {
    if (!seen.has(value)) seen.set(value, await savePhoto(value));
    return seen.get(value);
  }
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) out.push(await replaceInline(item, seen));
    return out;
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = await replaceInline(v, seen);
    return out;
  }
  return value;
}

export async function migrateInlinePhotos({ storage = window.localStorage } = {}) {
  return withPhotoMaintenance(() => migrateInlinePhotosUnlocked({ storage }));
}

async function migrateInlinePhotosUnlocked({ storage }) {
  const report = { keys: 0, photos: 0, failedKeys: [] };
  const seen = new Map();
  const keys = [];
  for (let i = 0; i < storage.length; i += 1) keys.push(storage.key(i));
  for (const key of keys) {
    if (!key || !isAppKey(key) || key === MIGRATION_FLAG) continue;
    const raw = storage.getItem(key);
    if (!raw || !raw.includes("data:image/")) continue;
    try {
      const parsed = JSON.parse(raw);
      const before = seen.size;
      const next = await replaceInline(parsed, seen);
      // Re-check the key wasn't changed by the app while we were saving.
      if (storage.getItem(key) !== raw) {
        report.failedKeys.push(key);
        continue;
      }
      storage.setItem(key, JSON.stringify(next));
      report.keys += 1;
      report.photos += seen.size - before;
    } catch {
      report.failedKeys.push(key);
    }
  }
  if (!report.failedKeys.length) storage.setItem(MIGRATION_FLAG, new Date().toISOString());
  return report;
}
