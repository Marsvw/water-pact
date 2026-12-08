// App state: one immutable object, replaced on every change, with the parts
// worth keeping saved to this device.
import { LIMITS, ML_PER_OZ, normalizeCode } from "./logic.js";

const STORAGE_KEY = "waterpact.v3";
// Version 2 kept a device key here. Accounts replaced it, so it is cleared on sight.
const OLD_STORAGE_KEYS = ["waterpact.v2"];
const PERSISTED = ["session", "unit", "bottleMl", "outbox", "outboxOwner", "sentOps", "pact", "installDismissed", "pendingInvite"];
const MAX_OUTBOX = 500;
// Changes this device has settled: enough to know which queued copies another tab need not send.
export const MAX_SENT_OPS = 500;
export const SENT_KEEP_MS = 10 * 24 * 3600 * 1000;
// What belongs to the logged-in account, as opposed to settings for the device.
const ACCOUNT_KEYS = ["session", "pact", "outbox", "outboxOwner", "sentOps"];
// The queue, whose it is and what was sent from it only make sense together.
const QUEUE_KEYS = ["outbox", "outboxOwner", "sentOps"];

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

const cleanSent = (e) => (isObject(e) && isText(e.id) && Number.isFinite(e.at) ? { id: e.id, at: e.at } : null);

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
  // Whose waiting drinks these are. Older saves did not record it; their login tells.
  const outboxOwner = isText(saved.outboxOwner) ? saved.outboxOwner : (session ? session.userId : null);
  return Object.freeze({
    session,          // the saved login, or null when logged out
    unit,
    bottleMl: bottleOk ? saved.bottleMl : (unit === "oz" ? Math.round(24 * ML_PER_OZ) : 750),
    outbox: outboxOwner && Array.isArray(saved.outbox) ? saved.outbox.map(cleanOp).filter(Boolean).slice(0, MAX_OUTBOX) : [],
    outboxOwner,      // the account the waiting drinks belong to; they are kept for its next login
    sentOps: Array.isArray(saved.sentOps) ? saved.sentOps.map(cleanSent).filter(Boolean).slice(0, MAX_SENT_OPS) : [], // { id, at } recently settled, newest first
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

/**
 * Joins the queue another tab saved with this tab's own. Nothing either one added is lost,
 * and a change either one has already settled is not sent again.
 * @param {object[]} saved the other tab's queue, which comes first
 * @param {object[]} local this tab's queue
 * @param {Set<string>} settled opIds already sent or given up on
 */
export function mergeOutbox(saved, local, settled) {
  const theirs = saved.filter((op) => !settled.has(op.opId));
  const seen = new Set(theirs.map((op) => op.opId));
  return [...theirs, ...local.filter((op) => !settled.has(op.opId) && !seen.has(op.opId))];
}

/**
 * Joins two lists of settled changes: each change once, at its latest time, newest first
 * (ties by id), none older than SENT_KEEP_MS, at most MAX_SENT_OPS. The same two lists
 * give the same answer whichever tab joins them, so two tabs agree after one exchange.
 */
export function mergeSent(a, b, now) {
  const latest = new Map();
  [...a, ...b].forEach((e) => {
    if (!latest.has(e.id) || e.at > latest.get(e.id).at) latest.set(e.id, e);
  });
  return [...latest.values()]
    .filter((e) => now - e.at < SENT_KEEP_MS)
    .sort((x, y) => y.at - x.at || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))
    .slice(0, MAX_SENT_OPS);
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

function readStored(storage) {
  try {
    const stored = JSON.parse(storage.getItem(STORAGE_KEY) || "null");
    return isObject(stored) ? stored : {};
  } catch {
    return {};
  }
}

const userOf = (session) => (isObject(session) && isText(session.userId) ? session.userId : null);
// One login, as opposed to one account: logging out and back in gives a new refresh token.
const loginOf = (session) => (isObject(session) && isText(session.refreshToken) ? session.refreshToken : null);
const withKeys = (keys, more) => [...new Set([...keys, ...more])];

/** Which parts of the state to write, given what changed here and what is saved now. */
function keysToWrite(state, prev, stored) {
  const changed = PERSISTED.filter((k) => state[k] !== prev[k]);
  const deviceOnly = () => changed.filter((k) => !ACCOUNT_KEYS.includes(k));
  if (changed.includes("session")) {
    // Someone logged in here: theirs is the account to keep.
    const newLogin = userOf(state.session) !== null && userOf(state.session) !== userOf(prev.session);
    // A renewal or a forced logout only counts while the saved login is still the one this tab
    // had; otherwise another tab logged out, switched or logged in again, and this tab has not heard.
    const inStep = loginOf(stored.session) === loginOf(prev.session);
    return newLogin || inStep ? withKeys(changed, ACCOUNT_KEYS) : deviceOnly();
  }
  // Another tab has moved to another account (or logged out) and this one has not heard yet.
  if (userOf(stored.session) !== userOf(state.session)) return deviceOnly();
  return changed.some((k) => QUEUE_KEYS.includes(k)) ? withKeys(changed, QUEUE_KEYS) : changed;
}

/**
 * Saves the lasting parts of the state. Given the state before the change, only what
 * changed here is written, on top of what is saved, so a change another tab saved
 * meanwhile (logging out, say) is not overwritten with this tab's older copy.
 * Returns false when the device refuses.
 */
export function persist(state, storage = globalThis.localStorage, prev = null) {
  try {
    const base = prev ? readStored(storage) : {};
    const keys = prev ? keysToWrite(state, prev, base) : PERSISTED;
    const next = { ...base, ...Object.fromEntries(keys.map((k) => [k, state[k]])) };
    storage.setItem(STORAGE_KEY, JSON.stringify(next));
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
