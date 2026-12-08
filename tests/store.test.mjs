import { test } from "node:test";
import assert from "node:assert/strict";
import {
  STORAGE_KEY_NAME, createStore, loadSaved, persist, persistedChanged, readSavedSession, sanitizeSaved,
} from "../js/store.js";

const KEY = "waterpact.v3";
const OLD_KEY = "waterpact.v2";

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => { data.set(k, String(v)); },
    removeItem: (k) => { data.delete(k); },
    dump: () => Object.fromEntries(data),
  };
}

const blockedStorage = () => ({
  getItem() { throw new Error("blocked"); },
  setItem() { throw new Error("blocked"); },
  removeItem() { throw new Error("blocked"); },
});

const SESSION = {
  userId: "user-1",
  email: "mars@example.test",
  accessToken: "access-1",
  refreshToken: "refresh-1",
  expiresAt: 1800000000000,
};
const PACT = {
  id: "pact-1", rev: 2, me: "member-1", inviteCode: "ABCDEFGHJK",
  since: "2026-09-01", recentFrom: "2026-11-09", members: [], days: [], entries: [],
};
const OUTBOX = [
  { opId: "o1", type: "log", id: "d1", ml: 250, goalMl: 2000, at: "2026-11-11T08:00:00Z", day: "2026-11-11" },
  { opId: "o2", type: "remove", id: "d0" },
];

/** Runs `fn` as if the browser reported `language`. */
function withLanguage(language, fn) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { language }, configurable: true });
  try {
    return fn();
  } finally {
    if (original) Object.defineProperty(globalThis, "navigator", original);
    else delete globalThis.navigator;
  }
}

// ---------- defaults ----------

test("a first visit gets sensible defaults", () => {
  const state = sanitizeSaved(null);
  assert.equal(state.session, null);
  assert.equal(state.pact, null);
  assert.deepEqual(state.outbox, []);
  assert.ok(["ml", "oz"].includes(state.unit));
  assert.ok(state.bottleMl > 0);
  assert.equal(state.installDismissed, false);
  assert.equal(state.pendingInvite, null);
  assert.equal(state.needsProfile, false);
  assert.equal(state.online, true);
  assert.equal(state.trouble, false);
  assert.equal(state.notice, null);
  assert.ok(Object.isFrozen(state));
});

test("saved data that is not an object at all is treated as a first visit", () => {
  for (const raw of [undefined, "text", 42, true, [], [{ unit: "oz" }]]) {
    const state = sanitizeSaved(raw);
    assert.deepEqual([state.session, state.pact, state.outbox], [null, null, []], JSON.stringify(raw));
  }
});

test("the unit and bottle size default to ounces in the United States and millilitres elsewhere", () => {
  const american = withLanguage("en-US", () => sanitizeSaved(null));
  assert.deepEqual([american.unit, american.bottleMl], ["oz", 710]);
  for (const language of ["en-GB", "nl-NL", "", undefined]) {
    const state = withLanguage(language, () => sanitizeSaved(null));
    assert.deepEqual([state.unit, state.bottleMl], ["ml", 750], String(language));
  }
});

test("a saved unit wins over the device's language, and sets the default bottle", () => {
  const metric = withLanguage("en-US", () => sanitizeSaved({ unit: "ml" }));
  assert.deepEqual([metric.unit, metric.bottleMl], ["ml", 750]);
  const imperial = withLanguage("nl-NL", () => sanitizeSaved({ unit: "oz", bottleMl: "big" }));
  assert.deepEqual([imperial.unit, imperial.bottleMl], ["oz", 710]);
});

test("a bottle size is kept only when it is an amount one drink can be", () => {
  assert.equal(sanitizeSaved({ unit: "ml", bottleMl: 10 }).bottleMl, 10);
  assert.equal(sanitizeSaved({ unit: "ml", bottleMl: 3000 }).bottleMl, 3000);
  for (const bottleMl of [9, 3001, 0, -500, NaN, Infinity, "600", null]) {
    assert.equal(sanitizeSaved({ unit: "ml", bottleMl }).bottleMl, 750, String(bottleMl));
  }
});

// ---------- saving and loading ----------

test("saved state round-trips through storage", () => {
  const storage = memoryStorage();
  const state = {
    ...sanitizeSaved(null), session: SESSION, unit: "oz", bottleMl: 600, outbox: OUTBOX, pact: PACT,
    installDismissed: true, pendingInvite: "QRSTUVWXYZ",
  };
  assert.equal(persist(state, storage), true);
  assert.deepEqual(Object.keys(storage.dump()), [KEY]);
  const loaded = loadSaved(storage);
  assert.deepEqual(loaded.session, SESSION);
  assert.equal(loaded.unit, "oz");
  assert.equal(loaded.bottleMl, 600);
  assert.deepEqual(loaded.outbox, OUTBOX);
  assert.deepEqual(loaded.pact, PACT);
  assert.equal(loaded.installDismissed, true);
  assert.equal(loaded.pendingInvite, "QRSTUVWXYZ");
  assert.ok(Object.isFrozen(loaded));
});

test("the name of the storage key is shared with whoever needs to watch it", () => {
  assert.equal(STORAGE_KEY_NAME, KEY);
});

test("transient flags are not saved", () => {
  const storage = memoryStorage();
  persist({ ...sanitizeSaved(null), online: false, trouble: true, notice: "hello" }, storage);
  const raw = JSON.parse(storage.dump()[KEY]);
  for (const flag of ["online", "trouble", "notice"]) assert.equal(flag in raw, false, flag);
  const loaded = loadSaved(storage);
  assert.deepEqual([loaded.online, loaded.trouble, loaded.notice], [true, false, null]);
});

test("needing a profile is worked out afresh each visit, never saved or restored", () => {
  const storage = memoryStorage();
  persist({ ...sanitizeSaved(null), session: SESSION, needsProfile: true }, storage);
  assert.equal("needsProfile" in JSON.parse(storage.dump()[KEY]), false);
  assert.equal(loadSaved(storage).needsProfile, false);
  assert.equal(sanitizeSaved({ session: SESSION, needsProfile: true }).needsProfile, false);
  const a = sanitizeSaved(null);
  assert.equal(persistedChanged(a, { ...a, needsProfile: true }), false);
});

test("the device key that version 2 kept is cleared on load", () => {
  const leftover = JSON.stringify({ identity: { code: "ABCDEFGHJK", memberId: "m1", key: "secret-device-key" }, unit: "oz" });
  const storage = memoryStorage({ [OLD_KEY]: leftover, unrelated: "kept" });
  const state = loadSaved(storage);
  assert.deepEqual(storage.dump(), { unrelated: "kept" });
  assert.equal(state.session, null, "nothing from the old version is carried over");
  assert.equal("identity" in state, false);
});

test("clearing the old key does not disturb what the current version saved", () => {
  const storage = memoryStorage({ [OLD_KEY]: "{}" });
  persist({ ...sanitizeSaved(null), session: SESSION, pact: PACT }, storage);
  const loaded = loadSaved(storage);
  assert.deepEqual(Object.keys(storage.dump()), [KEY]);
  assert.deepEqual(loaded.session, SESSION);
  assert.deepEqual(loaded.pact, PACT);
});

test("blocked or broken storage does not crash the app", () => {
  assert.equal(loadSaved(blockedStorage()).session, null);
  assert.equal(persist(sanitizeSaved(null), blockedStorage()), false);
  assert.equal(loadSaved(memoryStorage({ [KEY]: "{not json" })).session, null);
  assert.equal(loadSaved(memoryStorage({ [KEY]: "null" })).session, null);
});

// ---------- the saved login ----------

test("a saved login is kept, minus anything the app does not know about", () => {
  const state = sanitizeSaved({ session: { ...SESSION, role: "admin", provider_token: "x" } });
  assert.deepEqual(state.session, SESSION);
});

test("a saved login without an email address is still a login", () => {
  for (const email of [undefined, null, "", 42]) {
    assert.deepEqual(sanitizeSaved({ session: { ...SESSION, email } }).session, { ...SESSION, email: "" });
  }
});

test("a saved login that is incomplete or the wrong shape is thrown away", () => {
  const broken = [
    null,
    "access-1",
    [SESSION],
    {},
    { ...SESSION, userId: undefined },
    { ...SESSION, userId: "" },
    { ...SESSION, userId: 7 },
    { ...SESSION, accessToken: "" },
    { ...SESSION, accessToken: null },
    { ...SESSION, refreshToken: undefined },
    { ...SESSION, refreshToken: 12345 },
    { ...SESSION, expiresAt: "1800000000000" },
    { ...SESSION, expiresAt: null },
    { ...SESSION, expiresAt: NaN },
    { ...SESSION, expiresAt: Infinity },
  ];
  for (const session of broken) {
    assert.equal(sanitizeSaved({ session }).session, null, JSON.stringify(session));
  }
});

test("the login another tab saved can be read on its own", () => {
  const storage = memoryStorage();
  persist({ ...sanitizeSaved(null), session: { ...SESSION, extra: "dropped" }, pact: PACT }, storage);
  assert.deepEqual(readSavedSession(storage), SESSION);
});

test("reading the saved login gives nothing when there is none worth having", () => {
  assert.equal(readSavedSession(memoryStorage()), null, "nothing saved");
  assert.equal(readSavedSession(memoryStorage({ [KEY]: "{not json" })), null, "corrupt");
  assert.equal(readSavedSession(memoryStorage({ [KEY]: "null" })), null);
  assert.equal(readSavedSession(memoryStorage({ [KEY]: "[]" })), null);
  assert.equal(readSavedSession(memoryStorage({ [KEY]: "\"text\"" })), null);
  assert.equal(readSavedSession(memoryStorage({ [KEY]: JSON.stringify({ unit: "ml" }) })), null, "logged out");
  assert.equal(readSavedSession(memoryStorage({ [KEY]: JSON.stringify({ session: null }) })), null);
  assert.equal(readSavedSession(memoryStorage({ [KEY]: JSON.stringify({ session: { ...SESSION, accessToken: "" } }) })), null, "damaged");
  assert.equal(readSavedSession(blockedStorage()), null, "blocked storage");
});

test("reading the saved login changes nothing in storage", () => {
  const storage = memoryStorage({ [OLD_KEY]: "{}" });
  persist({ ...sanitizeSaved(null), session: SESSION }, storage);
  const before = storage.dump();
  readSavedSession(storage);
  assert.deepEqual(storage.dump(), before);
});

// ---------- everything else that is saved ----------

test("damaged or hostile saved data is cleaned, not trusted", () => {
  const state = sanitizeSaved({
    session: { userId: "user-1", accessToken: 7 },
    unit: "gallons",
    bottleMl: 999999,
    outbox: [{ opId: "o1", type: "log", id: "d1", ml: "lots" }],
    pact: { rev: "x" },
    installDismissed: "yes",
    pendingInvite: { code: "ABCDEFGHJK" },
    online: false,
    trouble: true,
    notice: "<script>",
  });
  assert.equal(state.session, null);
  assert.ok(["ml", "oz"].includes(state.unit));
  assert.ok(state.bottleMl <= 3000);
  assert.deepEqual(state.outbox, []);
  assert.equal(state.pact, null);
  assert.equal(state.installDismissed, false);
  assert.equal(state.pendingInvite, null);
  assert.deepEqual([state.online, state.trouble, state.notice], [true, false, null]);
});

test("without a login, a leftover queue and cached pact are dropped", () => {
  const loggedOut = sanitizeSaved({ outbox: OUTBOX, pact: PACT });
  assert.deepEqual(loggedOut.outbox, []);
  assert.equal(loggedOut.pact, null);

  const brokenLogin = sanitizeSaved({ session: { ...SESSION, refreshToken: "" }, outbox: OUTBOX, pact: PACT });
  assert.deepEqual([brokenLogin.session, brokenLogin.outbox, brokenLogin.pact], [null, [], null]);

  const loggedIn = sanitizeSaved({ session: SESSION, outbox: OUTBOX, pact: PACT });
  assert.deepEqual(loggedIn.outbox, OUTBOX);
  assert.deepEqual(loggedIn.pact, PACT);
});

test("invalid queued changes are filtered out one by one", () => {
  const state = sanitizeSaved({
    session: SESSION,
    outbox: [
      { opId: "o1", type: "remove", id: "d1", ml: 250 },
      { opId: "o2", type: "mystery", id: "d2" },
      null,
      "text",
      { type: "remove", id: "d9" },
      { opId: "o9", type: "remove" },
      { opId: "o3", type: "log", id: "d3", ml: 250, goalMl: 2000, at: "2026-11-11T08:00:00Z", day: "2026-11-11", extra: "dropped" },
      { opId: "o4", type: "log", id: "d4", ml: 250, goalMl: "2000", at: "2026-11-11T08:00:00Z", day: "2026-11-11" },
      { opId: "o5", type: "log", id: "d5", ml: 250, goalMl: 2000, at: "", day: "2026-11-11" },
      { opId: "o6", type: "log", id: "d6", ml: 250, goalMl: 2000, at: "2026-11-11T08:00:00Z" },
    ],
  });
  assert.deepEqual(state.outbox, [
    { opId: "o1", type: "remove", id: "d1" },
    { opId: "o3", type: "log", id: "d3", ml: 250, goalMl: 2000, at: "2026-11-11T08:00:00Z", day: "2026-11-11" },
  ]);
});

test("a saved queue that is not a list reads as empty", () => {
  assert.deepEqual(sanitizeSaved({ session: SESSION, outbox: { 0: OUTBOX[0] } }).outbox, []);
  assert.deepEqual(sanitizeSaved({ session: SESSION, outbox: "o1" }).outbox, []);
});

test("an absurdly long queue is cut to the oldest 500 changes", () => {
  const outbox = Array.from({ length: 620 }, (_, i) => ({ opId: `o${i}`, type: "remove", id: `d${i}` }));
  const kept = sanitizeSaved({ session: SESSION, outbox }).outbox;
  assert.equal(kept.length, 500);
  assert.deepEqual([kept[0].opId, kept[499].opId], ["o0", "o499"]);
});

test("a cached pact is kept only when it has everything the screens rely on", () => {
  const incomplete = [
    { ...PACT, id: undefined },
    { ...PACT, me: "" },
    { ...PACT, inviteCode: null },
    { ...PACT, rev: "2" },
    { ...PACT, since: undefined },
    { ...PACT, recentFrom: 20261109 },
    { ...PACT, members: null },
    { ...PACT, days: {} },
    { ...PACT, entries: "none" },
    // What version 2 cached: no pact id, no "me", no invite of one's own.
    { rev: 2, since: "2026-09-01", recentFrom: "2026-11-09", members: [], days: [], entries: [] },
    [PACT],
    "pact-1",
  ];
  for (const pact of incomplete) {
    assert.equal(sanitizeSaved({ session: SESSION, pact }).pact, null, JSON.stringify(pact));
  }
});

test("an invite that was opened but not used yet is remembered, logged in or not", () => {
  assert.equal(sanitizeSaved({ pendingInvite: "ABCDEFGHJK" }).pendingInvite, "ABCDEFGHJK");
  assert.equal(sanitizeSaved({ session: SESSION, pendingInvite: "ABCDEFGHJK" }).pendingInvite, "ABCDEFGHJK");

  const storage = memoryStorage();
  persist({ ...sanitizeSaved(null), pendingInvite: "ABCDEFGHJK" }, storage);
  assert.equal(loadSaved(storage).pendingInvite, "ABCDEFGHJK");
});

test("a remembered invite is tidied into a proper code, or forgotten", () => {
  assert.equal(sanitizeSaved({ pendingInvite: "abcde-fghjk" }).pendingInvite, "ABCDEFGHJK");
  assert.equal(sanitizeSaved({ pendingInvite: " abcde fghjk " }).pendingInvite, "ABCDEFGHJK");
  for (const raw of ["", "ABCDE", "ABCDEFGHJKM", "ABCDEFGHI1", "OOOOOOOOOO", null, undefined, 1234567890, ["ABCDEFGHJK", "x"]]) {
    assert.equal(sanitizeSaved({ pendingInvite: raw }).pendingInvite, null, JSON.stringify(raw));
  }
});

// ---------- the store ----------

test("the store replaces state instead of changing it, and tells listeners", () => {
  const store = createStore({ unit: "ml", count: 1 });
  const before = store.get();
  const seen = [];
  const stop = store.subscribe((state, prev) => seen.push([state.count, prev.count]));
  store.set({ count: 2 });
  assert.equal(before.count, 1, "the old object is untouched");
  assert.equal(store.get().count, 2);
  assert.equal(store.get().unit, "ml", "what was not mentioned stays");
  assert.ok(Object.isFrozen(store.get()));
  stop();
  store.set({ count: 3 });
  assert.deepEqual(seen, [[2, 1]]);
});

test("the store does not hold on to the object it was started with", () => {
  const initial = { count: 1 };
  const store = createStore(initial);
  initial.count = 99;
  assert.equal(store.get().count, 1);
  assert.throws(() => { store.get().count = 5; }, TypeError);
});

test("every listener hears about a change", () => {
  const store = createStore({ count: 0 });
  const heard = [];
  store.subscribe((state) => heard.push(`a${state.count}`));
  store.subscribe((state) => heard.push(`b${state.count}`));
  store.set({ count: 1 });
  assert.deepEqual(heard, ["a1", "b1"]);
});

test("only lasting changes count as worth saving", () => {
  const a = sanitizeSaved(null);
  assert.equal(persistedChanged(a, a), false);
  assert.equal(persistedChanged(a, { ...a, online: false, trouble: true, notice: "hi" }), false);
  const lasting = {
    session: SESSION,
    unit: a.unit === "ml" ? "oz" : "ml",
    bottleMl: a.bottleMl + 1,
    outbox: OUTBOX,
    pact: PACT,
    installDismissed: true,
    pendingInvite: "ABCDEFGHJK",
  };
  for (const [key, value] of Object.entries(lasting)) {
    assert.equal(persistedChanged(a, { ...a, [key]: value }), true, key);
  }
});

test("a renewed login counts as a change worth saving", () => {
  const a = { ...sanitizeSaved(null), session: SESSION };
  const renewed = { ...SESSION, accessToken: "access-2", refreshToken: "refresh-2" };
  assert.equal(persistedChanged(a, { ...a, session: renewed }), true);
});
