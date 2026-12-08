// App state: one immutable object, replaced on every change, with the parts
// worth keeping saved to this device.
import { LIMITS, ML_PER_OZ, normalizeCode } from "./logic.js";

const STORAGE_KEY = "waterpact.v3";
// Version 2 kept a device key here. Accounts replaced it, so it is cleared on sight.
const OLD_STORAGE_KEYS = ["waterpact.v2"];
const PERSISTED = ["session", "unit", "bottleMl", "outbox", "pact", "installDismissed", "pendingInvite"];
const MAX_OUTBOX = 500;

const isText = (v) => typeof v === "string" && v.length > 0;
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function defaultUnit() {
  const language = (globalThis.navigator && globalThis.navigator.language) || "";
  return language.toLowerCase() === "en-us" ? "oz" : "ml";
}

function cleanSession(raw) {
  const ok = isObject(raw) && isText(raw.userId) && isText(raw.accessToken) && isText(raw.refreshToken)
    && Number.isFinite(raw.expiresAt);
  if (!ok) return null;
  return {
    userId: raw.userId,
    email: isText(raw.email) ? raw.email : "",
    accessToken: raw.accessToken,
    refreshToken: raw.refreshToken,
    expiresAt: raw.expiresAt,
  };
}

function cleanOp(op) {
  if (!isObject(op) || !isText(op.opId) || !isText(op.id)) return null;
  if (op.type === "remove") return { opId: op.opId, type: "remove", id: op.id };
  const ok = op.type === "log" && Number.isFinite(op.ml) && Number.isFinite(op.goalMl) && isText(op.at) && isText(op.day);
  return ok ? { opId: op.opId, type: "log", id: op.id, ml: op.ml, goalMl: op.goalMl, at: op.at, day: op.day } : null;
}

function cleanPact(raw) {
  const ok = isObject(raw) && isText(raw.id) && isText(raw.me) && isText(raw.inviteCode)
    && Number.isFinite(raw.rev) && isText(raw.since) && isText(raw.recentFrom)
    && Array.isArray(raw.members) && Array.isArray(raw.days) && Array.isArray(raw.entries);
  return ok ? raw : null;
}

/** Builds a valid state from whatever was saved on this device, however old or damaged. */
export function sanitizeSaved(raw) {
  const saved = isObject(raw) ? raw : {};
  const unit = saved.unit === "ml" || saved.unit === "oz" ? saved.unit : defaultUnit();
  const bottleOk = Number.isFinite(saved.bottleMl)
    && saved.bottleMl >= LIMITS.drinkMinMl && saved.bottleMl <= LIMITS.drinkMaxMl;
  const session = cleanSession(saved.session);
  return Object.freeze({
    session,          // the saved login, or null when logged out
    unit,
    bottleMl: bottleOk ? saved.bottleMl : (unit === "oz" ? Math.round(24 * ML_PER_OZ) : 750),
    outbox: session && Array.isArray(saved.outbox) ? saved.outbox.map(cleanOp).filter(Boolean).slice(0, MAX_OUTBOX) : [],
    pact: session ? cleanPact(saved.pact) : null,
    installDismissed: saved.installDismissed === true,
    pendingInvite: normalizeCode(saved.pendingInvite), // an invite opened but not acted on yet
    needsProfile: false, // true: logged in, but no name and goal yet
    joiningInvite: false, // true: signing up through an invite, about to join it
    online: true,    // false: no connection
    trouble: false,  // true: connected, but the server is not answering properly
    notice: null,
  });
}

/** The login as another tab of this app last saved it, or null. */
export function readSavedSession(storage = globalThis.localStorage) {
  try {
    const saved = JSON.parse(storage.getItem(STORAGE_KEY) || "null");
    return cleanSession(isObject(saved) ? saved.session : null);
  } catch {
    return null;
  }
}

export function loadSaved(storage = globalThis.localStorage) {
  try {
    OLD_STORAGE_KEYS.forEach((key) => storage.removeItem(key));
    return sanitizeSaved(JSON.parse(storage.getItem(STORAGE_KEY) || "null"));
  } catch {
    // Private mode or blocked storage: the app still works for this visit.
    return sanitizeSaved(null);
  }
}

/** Saves the lasting parts of the state. Returns false when the device refuses. */
export function persist(state, storage = globalThis.localStorage) {
  try {
    const subset = Object.fromEntries(PERSISTED.map((k) => [k, state[k]]));
    storage.setItem(STORAGE_KEY, JSON.stringify(subset));
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {object} initial
 * @returns {{ get: () => object, set: (patch: object) => void, subscribe: (fn: (state: object, prev: object) => void) => () => void }}
 */
export function createStore(initial) {
  let state = Object.freeze({ ...initial });
  const listeners = new Set();
  return Object.freeze({
    get: () => state,
    set(patch) {
      const prev = state;
      state = Object.freeze({ ...state, ...patch });
      listeners.forEach((fn) => fn(state, prev));
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  });
}

export const STORAGE_KEY_NAME = STORAGE_KEY;

/** True when something worth saving differs between two states. */
export const persistedChanged = (a, b) => PERSISTED.some((k) => a[k] !== b[k]);
