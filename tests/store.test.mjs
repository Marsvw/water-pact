import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_SENT_OPS, SENT_KEEP_MS, STORAGE_KEY_NAME, createStore, loadSaved, mergeOutbox, mergeSent, persist, persistedChanged, sanitizeSaved,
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

test("waiting drinks stay saved after the login is gone, marked with whose they are", () => {
  const kept = sanitizeSaved({ outbox: OUTBOX, outboxOwner: "user-9" });
  assert.deepEqual([kept.session, kept.outbox, kept.outboxOwner], [null, OUTBOX, "user-9"]);

  // Saved by version 3.0, before the owner was recorded: the login says whose they are.
  const older = sanitizeSaved({ session: SESSION, outbox: OUTBOX });
  assert.equal(older.outboxOwner, SESSION.userId);

  const storage = memoryStorage();
  assert.equal(persist({ ...sanitizeSaved(null), outbox: OUTBOX, outboxOwner: "user-9" }, storage), true);
  assert.equal(loadSaved(storage).outboxOwner, "user-9");
});

test("the changes this device already sent are remembered with when, and damaged entries dropped", () => {
  assert.deepEqual(sanitizeSaved(null).sentOps, []);
  const good = [{ id: "o2", at: 2 }, { id: "o1", at: 1 }];
  assert.deepEqual(sanitizeSaved({ sentOps: [good[0], "o9", { id: "", at: 3 }, { id: "o3" }, null, good[1]] }).sentOps, good);
  assert.deepEqual(sanitizeSaved({ sentOps: "o1" }).sentOps, []);
  const many = Array.from({ length: 900 }, (_, i) => ({ id: `o${i}`, at: 900 - i }));
  assert.equal(sanitizeSaved({ sentOps: many }).sentOps.length, MAX_SENT_OPS);

  const storage = memoryStorage();
  persist({ ...sanitizeSaved(null), sentOps: good }, storage);
  assert.deepEqual(loadSaved(storage).sentOps, good);
});

test("two tabs' lists of sent changes join to the same answer whichever tab joins them", () => {
  const NOW_MS = 10 * SENT_KEEP_MS;
  const entries = (tag, n, from) => Array.from({ length: n }, (_, i) => ({ id: `${tag}${i}`, at: NOW_MS - from - i }));
  const shared = entries("s", MAX_SENT_OPS, 10);
  const a = [{ id: "onlyA", at: NOW_MS - 1 }, ...shared].slice(0, MAX_SENT_OPS);
  const b = [{ id: "onlyB", at: NOW_MS - 2 }, ...shared].slice(0, MAX_SENT_OPS);
  const ab = mergeSent(a, b, NOW_MS);
  assert.deepEqual(ab, mergeSent(b, a, NOW_MS), "order of the two lists does not matter");
  assert.deepEqual(mergeSent(ab, a, NOW_MS), ab, "joining again changes nothing, so two tabs settle");
  assert.deepEqual(mergeSent(ab, b, NOW_MS), ab);
  assert.equal(ab.length, MAX_SENT_OPS);
  assert.deepEqual(ab.slice(0, 2).map((e) => e.id), ["onlyA", "onlyB"], "newest first");
  // The same change seen twice is kept once, at its latest time; old ones fall away.
  assert.deepEqual(mergeSent([{ id: "x", at: NOW_MS - 7 }], [{ id: "x", at: NOW_MS - 5 }, { id: "old", at: NOW_MS - SENT_KEEP_MS - 1 }], NOW_MS), [{ id: "x", at: NOW_MS - 5 }]);
});

test("two tabs' queues are merged: nothing either one added is lost, nothing already sent comes back", () => {
  const [log, remove] = OUTBOX;
  const extra = { ...log, opId: "o3", id: "d3" };
  // The other tab's queue comes first; this tab's own additions follow, in their order.
  assert.deepEqual(mergeOutbox([log], [log, extra], new Set()), [log, extra]);
  assert.deepEqual(mergeOutbox([extra], [log, remove], new Set()), [extra, log, remove]);
  // A change either tab has sent is not kept by the other.
  assert.deepEqual(mergeOutbox([], [log, extra], new Set(["o1"])), [extra]);
  assert.deepEqual(mergeOutbox([log, remove], [], new Set(["o2"])), [log]);
  assert.deepEqual(mergeOutbox([], [], new Set()), []);
});

test("saving writes only what changed here, so another tab's newer logout or login is not overwritten", () => {
  const storage = memoryStorage();
  const before = { ...sanitizeSaved(null), session: SESSION, pact: PACT };
  persist(before, storage);
  // Another tab logs out and saves that.
  persist({ ...before, session: null, pact: null }, storage);
  // This tab has not heard yet, and a fresh copy of the pact arrives here.
  const fresher = { ...PACT, rev: 3 };
  assert.equal(persist({ ...before, pact: fresher, unit: "oz" }, storage, before), true);
  const saved = JSON.parse(storage.dump()[KEY]);
  assert.equal(saved.session, null, "the other tab's logout stands");
  assert.equal(saved.pact, null, "and the logged-out account's pact is not written back");
  assert.equal(saved.unit, "oz");
});

test("saving changes on top of damaged or missing saved data still works", () => {
  const storage = memoryStorage({ [KEY]: "{not json" });
  const before = sanitizeSaved(null);
  assert.equal(persist({ ...before, unit: "oz" }, storage, before), true);
  assert.equal(loadSaved(storage).unit, "oz");
});

test("a tab that has not caught up with another tab's login never writes its own account's data over it", () => {
  const storage = memoryStorage();
  const other = { ...SESSION, userId: "user-2", accessToken: "a2", refreshToken: "r2" };
  const mine = { ...sanitizeSaved(null), session: SESSION, pact: PACT, outbox: OUTBOX, outboxOwner: SESSION.userId };
  persist({ ...mine, session: other, pact: null, outbox: [], outboxOwner: "user-2", sentOps: [] }, storage);
  // This tab, still on the first account, finishes sending a drink and gets a new pact.
  persist({ ...mine, outbox: OUTBOX.slice(1), sentOps: [{ id: "o1", at: 1 }], pact: { ...PACT, rev: 9 }, unit: "oz" }, storage, mine);
  const saved = loadSaved(storage);
  assert.equal(saved.session.userId, "user-2");
  assert.deepEqual([saved.outbox, saved.outboxOwner, saved.pact], [[], "user-2", null], "nothing of the first account's");
  assert.equal(saved.unit, "oz", "a setting for the device is still saved");
});

test("the waiting drinks, whose they are and what was sent are always saved together", () => {
  const storage = memoryStorage();
  const before = { ...sanitizeSaved(null), session: SESSION, outbox: OUTBOX, outboxOwner: SESSION.userId };
  persist(before, storage);
  storage.setItem(KEY, JSON.stringify({ ...JSON.parse(storage.dump()[KEY]), outboxOwner: "someone-else" }));
  persist({ ...before, outbox: [] }, storage, before);
  assert.equal(loadSaved(storage).outboxOwner, SESSION.userId);
});

test("logging in here writes the whole account at once", () => {
  const storage = memoryStorage();
  const before = sanitizeSaved(null);
  persist(before, storage);
  persist({ ...before, session: SESSION, pact: PACT, outboxOwner: SESSION.userId }, storage, before);
  const saved = loadSaved(storage);
  assert.deepEqual([saved.session, saved.pact, saved.outboxOwner], [SESSION, PACT, SESSION.userId]);
});

test("a login renewed in a tab that has not heard of another tab's logout or switch is not written back", () => {
  const storage = memoryStorage();
  const before = { ...sanitizeSaved(null), session: SESSION, pact: PACT, outboxOwner: SESSION.userId };
  persist(before, storage);
  const renewed = { ...SESSION, accessToken: "access-2", refreshToken: "refresh-2" };
  for (const savedSince of [null, { ...SESSION, userId: "user-2", accessToken: "a2", refreshToken: "r2" }]) {
    storage.setItem(KEY, JSON.stringify({ ...JSON.parse(storage.dump()[KEY]), session: savedSince, pact: null }));
    persist({ ...before, session: renewed }, storage, before);
    assert.deepEqual(loadSaved(storage).session, cleanSaved(savedSince), "the other tab's change stands");
  }
  // Nobody else changed anything: the renewal is saved.
  persist(before, storage);
  persist({ ...before, session: renewed }, storage, before);
  assert.deepEqual(loadSaved(storage).session, renewed);
});

function cleanSaved(session) {
  return sanitizeSaved({ session }).session;
}

test("a stale tab's forced logout does not undo another tab's fresh login to the same account", () => {
  const storage = memoryStorage();
  const before = { ...sanitizeSaved(null), session: SESSION, pact: PACT, outboxOwner: SESSION.userId };
  persist(before, storage);
  // Another tab logged out and back in as the same person: a new login, same account.
  const fresh = { ...SESSION, accessToken: "access-9", refreshToken: "refresh-9" };
  storage.setItem(KEY, JSON.stringify({ ...JSON.parse(storage.dump()[KEY]), session: fresh }));
  persist({ ...before, session: null, pact: null }, storage, before);
  assert.deepEqual(loadSaved(storage).session, fresh);
});
