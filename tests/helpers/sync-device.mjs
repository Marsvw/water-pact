// Phones for the sync tests: each has its own store, login client and sync, and talks to
// the real schema through a stand-in for Supabase, with switches to cut, overload or
// slow down its "network".
import assert from "node:assert/strict";
import { createApi } from "../../js/api.js";
import { createAuth } from "../../js/auth.js";
import { deviceTimeZone, newId, zonedNow } from "../../js/logic.js";
import { createStore, sanitizeSaved } from "../../js/store.js";
import { createSync } from "../../js/sync.js";
import { createDatabase } from "../../dev/pg.mjs";
import { createFakeSupabase } from "../../dev/fake-supabase.mjs";

const KEY = "dev-key";
export const PASSWORD = "correct horse battery";
export const LOGGED_OUT = "Please log in again.";

/** One database and one stand-in Supabase per test file, shared by every phone in it. */
export const db = await createDatabase();
export const supabase = createFakeSupabase(db, { anonKey: KEY });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const today = () => zonedNow(new Date(), deviceTimeZone()).key;
export const newEmail = (name) => `${name.toLowerCase()}-${newId()}@example.test`;

/** A phone: its own store, login client and sync, talking to the shared database. */
export function device() {
  // up: the connection works. busy: requests the server answers 503 for.
  // hold: request name -> promise; the answer is computed at once but delivered only when it resolves.
  // pending: requests on their way right now.
  const network = { up: true, calls: [], busy: new Set(), hold: new Map(), pending: 0 };
  const store = createStore(sanitizeSaved(null));
  const fetchImpl = async (url, init) => {
    const fn = new URL(url).pathname.split("/").pop();
    const call = {
      fn,
      body: JSON.parse(init.body),
      bearer: init.headers.Authorization.replace(/^Bearer /, ""),
      loggedIn: Boolean(store.get().session),
      held: false,
    };
    network.calls.push(call);
    network.pending += 1;
    try {
      if (!network.up) throw new TypeError("offline");
      const response = network.busy.has(fn)
        ? { ok: false, status: 503, json: async () => null }
        : await supabase.fetch(url, init);
      if (network.hold.has(fn)) {
        call.held = true;
        await network.hold.get(fn);
      }
      return response;
    } finally {
      network.pending -= 1;
    }
  };
  const auth = createAuth({ url: "https://example.test", key: KEY, fetchImpl });
  const api = createApi({
    url: "https://example.test",
    key: KEY,
    auth,
    getSession: () => store.get().session,
    setSession: (session) => store.set({ session }),
    fetchImpl,
  });
  const messages = [];
  // offset: how far this phone's clock has been moved forward, for tests about long waits.
  const clock = { offset: 0 };
  const sync = createSync({ api, auth, store, notify: (m) => messages.push(m), now: () => Date.now() + clock.offset });
  return { api, auth, store, sync, network, messages, clock };
}

/** Waits until nothing has been on its way to the server for a moment. */
export async function settle(dev) {
  let quiet = 0;
  for (let i = 0; i < 2000 && quiet < 4; i++) {
    await sleep(5);
    quiet = dev.network.pending === 0 ? quiet + 1 : 0;
  }
  assert.equal(dev.network.pending, 0, "the device never went quiet");
}

export async function until(check, what) {
  for (let i = 0; i < 1000; i++) {
    if (check()) return;
    await sleep(5);
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** Holds back the answers to one kind of request. Returns the function that lets them through. */
export function holdAnswers(dev, fn) {
  let release;
  dev.network.hold.set(fn, new Promise((resolve) => { release = resolve; }));
  return () => {
    dev.network.hold.delete(fn);
    release();
  };
}

/** Resolves once the server has answered a request and the answer is being held back. */
export const answerHeld = (dev, fn) => until(() => dev.network.calls.some((c) => c.fn === fn && c.held), `${fn} to be answered`);

/** A phone on which someone has just signed up, and has not picked a name and goal yet. */
export async function signedUpDevice(name = "Mars") {
  const dev = device();
  dev.email = newEmail(name);
  const session = await dev.auth.signUp({ email: dev.email, password: PASSWORD });
  await dev.sync.adopt(session, { isNew: true });
  return dev;
}

/** A phone with an account that has a name, a goal and so a pact of its own. */
export async function joinedDevice(name = "Mars", goalMl = 2000) {
  const dev = await signedUpDevice(name);
  assert.deepEqual(await dev.sync.setUpProfile({ name, goalMl }), { ok: true });
  return dev;
}

/** Two phones whose owners share a pact. Messages about getting there are cleared. */
export async function friends() {
  const mars = await joinedDevice("Mars");
  const sam = await joinedDevice("Sam", 2500);
  assert.equal((await sam.sync.joinFriend(mars.store.get().pact.inviteCode)).ok, true);
  await mars.sync.refresh();
  mars.messages.length = 0;
  sam.messages.length = 0;
  return { mars, sam };
}

/** Makes every login issued so far unusable and unrenewable, as if revoked on the server. */
export function revokeLogins() {
  supabase.revokeRefreshTokens();
  supabase.expireAccessTokens();
}

export const myId = (dev) => dev.store.get().pact.me;
export const myEntries = (dev) => dev.store.get().pact.entries.filter((e) => e.member_id === myId(dev));
export const memberNames = (dev) => dev.store.get().pact.members.map((m) => m.name).sort();
export const requests = (dev, fn) => dev.network.calls.filter((c) => c.fn === fn);
// Drinks still waiting to be sent stay on the device after logging out, for the same person's next login.
export const loggedOutState = (dev) => {
  const { session, pact, needsProfile } = dev.store.get();
  return { session, pact, needsProfile };
};
export const CLEARED = { session: null, pact: null, needsProfile: false };
