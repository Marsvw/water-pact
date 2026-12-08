import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import { createApi, ApiError } from "../js/api.js";
import { AuthError, createAuth } from "../js/auth.js";
import { deviceTimeZone, newId, shiftKey, zonedNow } from "../js/logic.js";
import { createDatabase } from "../dev/pg.mjs";
import { createFakeSupabase } from "../dev/fake-supabase.mjs";

const URL_BASE = "https://example.test";
const KEY = "pub-key";
const NOW = Date.UTC(2026, 10, 11, 12, 0, 0);
const MINUTE = 60 * 1000;
const CODE = "ABCDEFGHJK";
const WINDOW = { since: "2026-09-02", recentFrom: "2026-11-09" };

const jsonResponse = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const notJson = (status) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => { throw new SyntaxError("Unexpected token <"); },
});

const session = (overrides = {}) => ({
  userId: "user-1",
  email: "mars@example.test",
  accessToken: "access-1",
  refreshToken: "refresh-1",
  expiresAt: NOW + 60 * MINUTE,
  ...overrides,
});
const RENEWED = session({ accessToken: "access-2", refreshToken: "refresh-2", expiresAt: NOW + 120 * MINUTE });

/** A complete, valid answer from wp_get_pact. */
const pactBody = (overrides = {}) => ({
  pact_id: "pact-1",
  rev: 3,
  me: "member-1",
  invite_code: CODE,
  since: WINDOW.since,
  recent_from: WINDOW.recentFrom,
  members: [],
  days: [],
  entries: [],
  ...overrides,
});

/**
 * A client over a scripted server and a scripted login service.
 *   respond(call, index) answers each database request; the requests are kept in `calls`.
 *   refresh(token) answers each renewal; the tokens are kept in `renewals`.
 * `saved` is the login as the app would have it stored; `stored` lists every replacement.
 */
function harness({ login = session(), respond = () => jsonResponse(200, { ok: true }), refresh = async () => RENEWED, ...options } = {}) {
  const h = { saved: login, stored: [], calls: [], renewals: [] };
  h.api = createApi({
    url: URL_BASE,
    key: KEY,
    now: () => NOW,
    auth: {
      refresh: async (token) => {
        h.renewals.push(token);
        return refresh(token, h);
      },
    },
    getSession: () => h.saved,
    setSession: (next) => {
      h.stored.push(next);
      h.saved = next;
    },
    fetchImpl: async (url, init) => {
      const call = { url, init, fn: url.split("/").pop(), bearer: init.headers.Authorization, body: JSON.parse(init.body) };
      h.calls.push(call);
      return respond(call, h.calls.length - 1, h);
    },
    ...options,
  });
  return h;
}

const answering = (status, body) => harness({ respond: () => jsonResponse(status, body) }).api;
const failsWith = (code) => (e) => {
  assert.ok(e instanceof ApiError, `expected an ApiError, got ${e}`);
  assert.equal(e.code, code);
  return true;
};
const expiredToken = () => jsonResponse(401, { code: "PGRST301", message: "JWT expired" });

// ---------- what is sent ----------

test("a call goes to the function's address as the logged-in person, with the project key and JSON", async () => {
  const h = harness();
  await h.api.sendNudge("member-2");
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].url, "https://example.test/rest/v1/rpc/wp_send_nudge");
  assert.equal(h.calls[0].init.method, "POST");
  assert.deepEqual(h.calls[0].init.headers, {
    apikey: KEY, Authorization: "Bearer access-1", "Content-Type": "application/json",
  });
  assert.deepEqual(h.calls[0].body, { p_to: "member-2" });
  assert.deepEqual(h.renewals, [], "a login with plenty of time left is used as it is");
});

test("each method calls its database function with the arguments that function expects", async () => {
  const drink = { id: "drink-1", ml: 250, at: "2026-11-11T08:00:00Z", day: "2026-11-11" };
  const cases = [
    [(api) => api.setup({ name: "Mars", goalMl: 2000, tz: "Europe/Amsterdam" }), "wp_setup", { p_name: "Mars", p_goal_ml: 2000, p_tz: "Europe/Amsterdam" }],
    [(api) => api.join(CODE), "wp_join", { p_code: CODE }],
    [(api) => api.leave(), "wp_leave", {}],
    [(api) => api.removeMember("member-2"), "wp_remove_member", { p_member: "member-2" }],
    [(api) => api.logDrink({ ...drink, goalMl: 2000, opId: "not-sent" }), "wp_log_drink", { p_id: "drink-1", p_ml: 250, p_at: drink.at, p_day: drink.day }],
    [(api) => api.removeDrink("drink-1"), "wp_remove_drink", { p_id: "drink-1" }],
    [(api) => api.updateMember({ name: "Mars W", goalMl: 2500, tz: "UTC", day: "2026-11-11" }), "wp_update_member", { p_name: "Mars W", p_goal_ml: 2500, p_tz: "UTC", p_day: "2026-11-11" }],
    [(api) => api.sendNudge("member-2"), "wp_send_nudge", { p_to: "member-2" }],
    [(api) => api.clearNudge(), "wp_clear_nudge", {}],
    [(api) => api.deleteAccount(), "wp_delete_account", {}],
  ];
  for (const [call, fn, args] of cases) {
    const h = harness();
    assert.deepEqual(await call(h.api), { ok: true }, fn);
    assert.equal(h.calls[0].fn, fn);
    assert.deepEqual(h.calls[0].body, args, fn);
    assert.equal(h.calls[0].bearer, "Bearer access-1", fn);
  }
});

test("fetching the pact says which window is wanted and what the phone already has", async () => {
  const h = harness({ respond: () => jsonResponse(200, pactBody()) });
  await h.api.getPact({ ...WINDOW, pactId: "pact-1", rev: 3 });
  await h.api.getPact(WINDOW);
  assert.equal(h.calls[0].fn, "wp_get_pact");
  assert.deepEqual(h.calls[0].body, { p_since: WINDOW.since, p_recent_from: WINDOW.recentFrom, p_pact: "pact-1", p_rev: 3 });
  assert.deepEqual(h.calls[1].body, { p_since: WINDOW.since, p_recent_from: WINDOW.recentFrom, p_pact: null, p_rev: null });
});

test("a project address with trailing slashes still makes a clean request address", async () => {
  const h = harness({ url: "https://example.test//" });
  await h.api.clearNudge();
  assert.equal(h.calls[0].url, "https://example.test/rest/v1/rpc/wp_clear_nudge");
});

test("the platform's own fetch is used when none is supplied", async (t) => {
  const seen = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    seen.push(url);
    return jsonResponse(200, { ok: true });
  });
  const api = createApi({ url: URL_BASE, key: KEY, auth: {}, getSession: () => session({ expiresAt: Date.now() + 60 * MINUTE }), setSession: () => {} });
  assert.deepEqual(await api.leave(), { ok: true });
  assert.deepEqual(seen, ["https://example.test/rest/v1/rpc/wp_leave"]);
});

// ---------- staying logged in ----------

test("with nobody logged in, a call is refused before anything is sent", async () => {
  const h = harness({ login: null });
  await assert.rejects(h.api.getPact(WINDOW), failsWith("wp_auth"));
  await assert.rejects(h.api.logDrink({ id: "d", ml: 250, at: "2026-11-11T08:00:00Z", day: "2026-11-11" }), failsWith("wp_auth"));
  assert.deepEqual([h.calls.length, h.renewals.length], [0, 0]);
});

test("a login about to run out is renewed first, saved, and the new token is used", async () => {
  for (const expiresAt of [NOW + 59 * 1000, NOW, NOW - 60 * MINUTE]) {
    const h = harness({ login: session({ expiresAt }) });
    await h.api.clearNudge();
    assert.deepEqual(h.renewals, ["refresh-1"]);
    assert.deepEqual(h.stored, [RENEWED], "the renewed login replaces the saved one");
    assert.deepEqual(h.calls.map((c) => c.bearer), ["Bearer access-2"]);
  }
});

test("a login with more than a minute left is not renewed", async () => {
  const h = harness({ login: session({ expiresAt: NOW + 61 * 1000 }) });
  await h.api.clearNudge();
  assert.deepEqual(h.renewals, []);
  assert.deepEqual(h.stored, []);
  assert.deepEqual(h.calls.map((c) => c.bearer), ["Bearer access-1"]);
});

test("calls made at the same moment share one renewal", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const h = harness({
    login: session({ expiresAt: NOW }),
    refresh: async () => {
      await gate;
      return RENEWED;
    },
  });
  const pending = [h.api.clearNudge(), h.api.leave(), h.api.removeDrink("drink-1")];
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(h.calls.length, 0, "nothing is sent with the old token");
  release();
  await Promise.all(pending);
  assert.deepEqual(h.renewals, ["refresh-1"], "a refresh token works once, so it is spent once");
  assert.deepEqual(h.stored, [RENEWED]);
  assert.deepEqual(h.calls.map((c) => c.bearer), ["Bearer access-2", "Bearer access-2", "Bearer access-2"]);
});

test("a later call renews again rather than reusing a finished renewal", async () => {
  const later = session({ accessToken: "access-3", refreshToken: "refresh-3", expiresAt: NOW });
  const answers = [session({ accessToken: "access-2", refreshToken: "refresh-2", expiresAt: NOW }), later];
  const h = harness({ login: session({ expiresAt: NOW }), refresh: async () => answers.shift() });
  await h.api.clearNudge();
  await h.api.clearNudge();
  assert.deepEqual(h.renewals, ["refresh-1", "refresh-2"]);
  assert.deepEqual(h.calls.map((c) => c.bearer), ["Bearer access-2", "Bearer access-3"]);
});

test("when the server says the token ran out, the login is renewed once and the call is sent again", async () => {
  const h = harness({ respond: (call) => (call.bearer === "Bearer access-1" ? expiredToken() : jsonResponse(200, { ok: true })) });
  assert.deepEqual(await h.api.sendNudge("member-2"), { ok: true });
  assert.deepEqual(h.renewals, ["refresh-1"]);
  assert.deepEqual(h.stored, [RENEWED]);
  assert.deepEqual(h.calls.map((c) => [c.fn, c.bearer, c.body]), [
    ["wp_send_nudge", "Bearer access-1", { p_to: "member-2" }],
    ["wp_send_nudge", "Bearer access-2", { p_to: "member-2" }],
  ]);
});

test("a token refused again right after renewing means the login is over", async () => {
  const h = harness({ respond: expiredToken });
  await assert.rejects(h.api.clearNudge(), failsWith("wp_auth"));
  assert.equal(h.renewals.length, 1, "renewed once, not in a loop");
  assert.equal(h.calls.length, 2);
});

test("a token refused after the person logged out is not renewed", async () => {
  const h = harness({
    respond: (_call, _index, state) => {
      state.saved = null; // logged out while the request was on its way
      return expiredToken();
    },
  });
  await assert.rejects(h.api.clearNudge(), failsWith("wp_auth"));
  assert.deepEqual([h.calls.length, h.renewals.length], [1, 0]);
});

test("a renewal the login service refuses means the login is over", async () => {
  const h = harness({ login: session({ expiresAt: NOW }), refresh: async () => { throw new AuthError("expired"); } });
  await assert.rejects(h.api.clearNudge(), failsWith("wp_auth"));
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.stored, [], "the saved login is left for the app to clear");
});

test("a renewal that could not reach the login service reads as offline", async () => {
  const h = harness({ login: session({ expiresAt: NOW }), refresh: async () => { throw new AuthError("network"); } });
  await assert.rejects(h.api.clearNudge(), failsWith("network"));
  assert.equal(h.calls.length, 0);
});

test("a renewal that fails for any other reason reads as busy, so the change is kept for later", async () => {
  for (const code of ["busy", "rate_limited", "server"]) {
    const h = harness({ login: session({ expiresAt: NOW }), refresh: async () => { throw new AuthError(code); } });
    await assert.rejects(h.api.clearNudge(), failsWith("busy"), code);
    assert.equal(h.calls.length, 0);
  }
  const broken = harness({ login: session({ expiresAt: NOW }), refresh: async () => { throw new TypeError("not an AuthError"); } });
  await assert.rejects(broken.api.clearNudge(), failsWith("busy"));
});

test("a failed renewal after the server refused the token is reported the same way", async () => {
  const offline = harness({ respond: expiredToken, refresh: async () => { throw new AuthError("network"); } });
  await assert.rejects(offline.api.clearNudge(), failsWith("network"));
  const over = harness({ respond: expiredToken, refresh: async () => { throw new AuthError("expired"); } });
  await assert.rejects(over.api.clearNudge(), failsWith("wp_auth"));
  assert.equal(over.calls.length, 1);
});

test("when another tab already renewed the login, its newer login is used", async () => {
  const fromOtherTab = session({ accessToken: "access-tab", refreshToken: "refresh-tab", expiresAt: NOW + 60 * MINUTE });
  const h = harness({
    login: session({ expiresAt: NOW }),
    refresh: async (_token, state) => {
      state.saved = fromOtherTab; // the other tab spent the refresh token and saved what it got
      throw new AuthError("expired");
    },
  });
  assert.deepEqual(await h.api.clearNudge(), { ok: true });
  assert.deepEqual(h.calls.map((c) => c.bearer), ["Bearer access-tab"]);
  assert.deepEqual(h.stored, [], "nothing to save: the newer login is already the saved one");
});

test("a newer saved login that belongs to someone else does not rescue a refused renewal", async () => {
  const someoneElse = session({ userId: "user-2", accessToken: "access-other", refreshToken: "refresh-other" });
  const h = harness({
    login: session({ expiresAt: NOW }),
    refresh: async (_token, state) => {
      state.saved = someoneElse;
      throw new AuthError("expired");
    },
  });
  await assert.rejects(h.api.clearNudge(), failsWith("wp_auth"));
  assert.equal(h.calls.length, 0, "nothing is sent as the other person");
});

test("a refused renewal with the same login still saved means the login is over", async () => {
  const h = harness({ login: session({ expiresAt: NOW }), refresh: async () => { throw new AuthError("expired"); } });
  await assert.rejects(h.api.clearNudge(), failsWith("wp_auth"));
  assert.equal(h.saved.refreshToken, "refresh-1");
});

test("a token refused after someone else logged in is not renewed or sent again as them", async () => {
  const someoneElse = session({ userId: "user-2", accessToken: "access-other", refreshToken: "refresh-other" });
  const h = harness({
    respond: (_call, _index, state) => {
      state.saved = someoneElse; // the account changed while the request was on its way
      return expiredToken();
    },
  });
  await assert.rejects(h.api.logDrink({ id: "d1", ml: 250, at: "2026-11-11T12:00:00Z", day: "2026-11-11" }), failsWith("network"));
  assert.deepEqual(h.calls.map((c) => c.bearer), ["Bearer access-1"], "never sent with the other person's login");
  assert.deepEqual(h.renewals, []);
});

test("renewals for two different people are not shared", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const other = session({ userId: "user-2", accessToken: "access-o", refreshToken: "refresh-o", expiresAt: NOW });
  const otherRenewed = session({ userId: "user-2", accessToken: "access-o2", refreshToken: "refresh-o2", expiresAt: NOW + 120 * MINUTE });
  const h = harness({
    login: session({ expiresAt: NOW }),
    refresh: async (token) => {
      if (token === "refresh-1") {
        await gate;
        return RENEWED;
      }
      return otherRenewed;
    },
  });
  const first = h.api.clearNudge().catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 5));
  h.saved = other; // someone else logs in while the first renewal is still on its way
  await h.api.leave();
  release();
  await first;
  assert.deepEqual(h.renewals, ["refresh-1", "refresh-o"]);
  assert.deepEqual(h.calls.map((c) => c.bearer), ["Bearer access-o2", "Bearer access-2"]);
});

test("a renewal that comes back after the same person logged in again keeps the new login", async () => {
  const fresh = session({ accessToken: "access-9", refreshToken: "refresh-9", expiresAt: NOW + 60 * MINUTE });
  const h = harness({
    login: session({ expiresAt: NOW }),
    refresh: async (_token, state) => {
      state.saved = fresh; // logged out and back in elsewhere while this renewal was on its way
      return RENEWED;
    },
  });
  await h.api.clearNudge();
  assert.deepEqual(h.stored, [], "the older login's renewal is not saved over the new one");
  assert.equal(h.saved, fresh);
  assert.deepEqual(h.calls.map((c) => c.bearer), ["Bearer access-9"]);
});

test("logging out while a renewal is on its way does not bring the login back", async () => {
  const h = harness({
    login: session({ expiresAt: NOW }),
    refresh: async (_token, state) => {
      state.saved = null;
      return RENEWED;
    },
  });
  await h.api.clearNudge().catch(() => {});
  assert.deepEqual(h.stored, []);
  assert.equal(h.saved, null);
});

test("switching account while a renewal is on its way does not overwrite the new login", async () => {
  const someoneElse = session({ userId: "user-2", accessToken: "access-other", refreshToken: "refresh-other" });
  const h = harness({
    login: session({ expiresAt: NOW }),
    refresh: async (_token, state) => {
      state.saved = someoneElse;
      return RENEWED;
    },
  });
  await h.api.clearNudge().catch(() => {});
  assert.deepEqual(h.stored, []);
  assert.equal(h.saved, someoneElse);
});

// ---------- invites ----------

test("an invite can be looked up without logging in, using the project key", async () => {
  const h = harness({ login: null, respond: () => jsonResponse(200, { names: ["Mars", "Sam"], full: false, joined: false }) });
  assert.deepEqual(await h.api.peekInvite(CODE), { names: ["Mars", "Sam"], full: false, joined: false });
  assert.equal(h.calls[0].url, "https://example.test/rest/v1/rpc/wp_peek_invite");
  assert.equal(h.calls[0].init.headers.apikey, KEY);
  assert.equal(h.calls[0].bearer, `Bearer ${KEY}`);
  assert.deepEqual(h.calls[0].body, { p_code: CODE });
  assert.deepEqual(h.renewals, []);
});

test("a logged-in person looks an invite up as themselves, so it can say whether they are already in", async () => {
  const h = harness({ respond: () => jsonResponse(200, { names: ["Mars"], full: true, joined: true }) });
  assert.deepEqual(await h.api.peekInvite(CODE), { names: ["Mars"], full: true, joined: true });
  assert.equal(h.calls[0].bearer, "Bearer access-1");
});

test("an invite lookup refused without a login is not retried with a renewal", async () => {
  const h = harness({ login: null, respond: () => jsonResponse(401, { message: "Invalid API key" }) });
  await assert.rejects(h.api.peekInvite(CODE), failsWith("wp_auth"));
  assert.deepEqual([h.calls.length, h.renewals.length], [1, 0]);
});

test("an invite answer is tidied, and one without a list of names is refused", async () => {
  assert.deepEqual(
    await answering(200, { names: ["Mars", "", 7, null, "Sam"], full: "yes", joined: 1, extra: "ignored" }).peekInvite(CODE),
    { names: ["Mars", "Sam"], full: false, joined: false },
  );
  assert.deepEqual(await answering(200, { names: [] }).peekInvite(CODE), { names: [], full: false, joined: false });
  for (const body of [{ names: "Mars" }, { full: true }, {}, null, "text", ["Mars"]]) {
    await assert.rejects(answering(200, body).peekInvite(CODE), failsWith("server"), JSON.stringify(body));
  }
});

// ---------- the pact answer ----------

test("a pact answer is converted to the shape the app uses", async () => {
  const body = pactBody({
    members: [{ id: "member-1", name: "Mars", goal_ml: 2000, tz: "Europe/Amsterdam", joined_at: "2026-11-01T00:00:00Z", nudged_by: "member-2", nudged_at: "2026-11-11T09:00:00Z" }],
    days: [{ member_id: "member-1", day: "2026-11-01", total_ml: 500, goal_ml: 2000 }],
    entries: [{ id: "e", member_id: "member-1", ml: 250, goal_ml: 2000, at: "2026-11-10T08:00:00Z", day: "2026-11-10" }],
  });
  assert.deepEqual(await answering(200, body).getPact(WINDOW), {
    unchanged: false,
    id: "pact-1",
    rev: 3,
    me: "member-1",
    inviteCode: CODE,
    since: WINDOW.since,
    recentFrom: WINDOW.recentFrom,
    members: body.members,
    days: body.days,
    entries: body.entries,
  });
});

test("an unchanged pact comes back as just that, with nothing else to trust", async () => {
  const body = { pact_id: "pact-1", rev: 3, unchanged: true };
  assert.deepEqual(await answering(200, body).getPact({ ...WINDOW, pactId: "pact-1", rev: 3 }), { unchanged: true, id: "pact-1", rev: 3 });
});

test("a pact answer missing something the app relies on is refused", async () => {
  const malformed = [
    "text",
    null,
    [pactBody()],
    pactBody({ pact_id: undefined }),
    pactBody({ pact_id: "" }),
    pactBody({ rev: "3" }),
    pactBody({ rev: null }),
    pactBody({ me: undefined }),
    pactBody({ me: 7 }),
    pactBody({ invite_code: "" }),
    pactBody({ since: null }),
    pactBody({ recent_from: 20261109 }),
    // "unchanged" only counts when it is exactly true, and never without the pact and revision.
    { pact_id: "pact-1", rev: 3, unchanged: "true" },
    { rev: 3, unchanged: true },
    { pact_id: "pact-1", unchanged: true },
  ];
  for (const body of malformed) {
    await assert.rejects(answering(200, body).getPact(WINDOW), failsWith("server"), JSON.stringify(body));
  }
  await assert.rejects(harness({ respond: () => notJson(200) }).api.getPact(WINDOW), failsWith("server"));
});

test("malformed rows are dropped from a pact", async () => {
  const body = pactBody({
    members: [{ id: "a", name: "Mars", goal_ml: 2000, tz: "UTC", joined_at: "2026-11-01T00:00:00Z" }, { id: 7 }, null, { id: "b", name: "", goal_ml: 2000 }, { id: "c", name: "Sam", goal_ml: "lots" }],
    days: [{ member_id: "a", day: "2026-11-01", total_ml: 500, goal_ml: 2000 }, { member_id: "a", day: 5 }, null],
    entries: [
      { id: "e", member_id: "a", ml: 250, goal_ml: 2000, at: "2026-11-10T08:00:00Z", day: "2026-11-10" },
      { id: "bad", ml: "lots" },
      { id: "when", member_id: "a", ml: 250, goal_ml: 2000, at: "not a time", day: "2026-11-10" },
      "text",
    ],
  });
  const pact = await answering(200, body).getPact(WINDOW);
  assert.deepEqual([pact.members.map((m) => m.id), pact.days.length, pact.entries.map((e) => e.id)], [["a"], 1, ["e"]]);
  assert.equal(pact.members[0].nudged_by, null);
});

test("missing lists read as empty and a member's optional details get safe defaults", async () => {
  const body = pactBody({ members: [{ id: "a", name: "Mars", goal_ml: 2000, secret: "dropped" }], days: undefined, entries: "none" });
  const pact = await answering(200, body).getPact(WINDOW);
  assert.deepEqual(pact.members, [{ id: "a", name: "Mars", goal_ml: 2000, tz: "UTC", joined_at: "", nudged_by: null, nudged_at: null }]);
  assert.deepEqual([pact.days, pact.entries], [[], []]);
});

// ---------- refusals and trouble ----------

test("database refusals surface as their own code", async () => {
  for (const code of ["wp_auth", "wp_no_profile", "wp_not_found", "wp_full", "wp_invalid", "wp_limit"]) {
    await assert.rejects(answering(400, { code: "P0001", message: code }).join(CODE), failsWith(code));
  }
});

test("a call the server will not allow for this login reads as logged out", async () => {
  const h = harness({ respond: () => jsonResponse(403, { code: "42501", message: "permission denied for function wp_join" }) });
  await assert.rejects(h.api.join(CODE), failsWith("wp_auth"));
  assert.deepEqual([h.calls.length, h.renewals.length], [1, 0], "being refused outright is not a reason to renew");
});

test("a dropped connection or a timeout reads as offline", async () => {
  const failing = harness({ respond: () => { throw new TypeError("Failed to fetch"); } });
  await assert.rejects(failing.api.getPact(WINDOW), failsWith("network"));

  const hanging = harness({
    timeoutMs: 20,
    respond: (call) => new Promise((_, reject) => call.init.signal.addEventListener("abort", () => reject(new Error("aborted")))),
  });
  await assert.rejects(hanging.api.getPact(WINDOW), failsWith("network"));
});

test("a struggling server reads as busy, which means try again later", async () => {
  for (const status of [500, 502, 503, 408, 425, 429]) {
    await assert.rejects(answering(status, null).clearNudge(), failsWith("busy"), `status ${status}`);
    await assert.rejects(harness({ respond: () => notJson(status) }).api.clearNudge(), failsWith("busy"), `status ${status}, not JSON`);
  }
  await assert.rejects(answering(400, { message: "wp_busy" }).clearNudge(), failsWith("busy"));
});

test("a function the server cannot find right now is tried again later, as during an update", async () => {
  await assert.rejects(answering(404, { code: "PGRST202", message: "Could not find the function" }).clearNudge(), failsWith("busy"));
  await assert.rejects(answering(404, null).clearNudge(), failsWith("busy"));
});

test("an answer that stalls halfway is given up on and reads as offline", async () => {
  const stalled = harness({
    timeoutMs: 20,
    respond: (call) => ({
      ok: true,
      status: 200,
      json: () => new Promise((_, reject) => call.init.signal.addEventListener("abort", () => reject(new Error("aborted")))),
    }),
  });
  await assert.rejects(stalled.api.getPact(WINDOW), failsWith("network"));
});

test("unexpected refusals are not retried, and say what the server said", async () => {
  await assert.rejects(answering(400, { message: 42 }).clearNudge(), failsWith("server"));
  await assert.rejects(answering(400, { message: "something else" }).clearNudge(), (e) => {
    assert.deepEqual([e.code, e.detail], ["server", "something else"]);
    return true;
  });
});

test("an ApiError carries its code and any detail", () => {
  const error = new ApiError("busy", "wp_busy");
  assert.ok(error instanceof Error);
  assert.deepEqual([error.name, error.code, error.message, error.detail], ["ApiError", "busy", "busy", "wp_busy"]);
  assert.equal(new ApiError("network").detail, "");
});

// ---------- the real thing ----------

describe("against the real schema, through the real login client", () => {
  const PASSWORD = "correct horse battery";
  const today = () => zonedNow(new Date(), deviceTimeZone()).key;
  const pactWindow = () => ({ since: shiftKey(today(), -70), recentFrom: shiftKey(today(), -2) });
  let supabase;

  before(async () => {
    supabase = createFakeSupabase(await createDatabase());
  });

  /** One phone: a login client and a database client sharing a saved login. */
  function phone() {
    const p = { saved: null, renewals: 0 };
    const auth = createAuth({ url: URL_BASE, key: "dev-key", fetchImpl: supabase.fetch });
    p.auth = auth;
    p.api = createApi({
      url: URL_BASE,
      key: "dev-key",
      auth: {
        refresh: (token) => {
          p.renewals += 1;
          return auth.refresh(token);
        },
      },
      getSession: () => p.saved,
      setSession: (next) => { p.saved = next; },
      fetchImpl: supabase.fetch,
    });
    return p;
  }

  async function newAccount(name, goalMl = 2000) {
    const p = phone();
    p.saved = await p.auth.signUp({ email: `${name.toLowerCase()}-${newId()}@example.test`, password: PASSWORD });
    await p.api.setup({ name, goalMl, tz: "Europe/Amsterdam" });
    return p;
  }

  test("two people sign up, one joins the other, and both see the same pact", async () => {
    const mars = phone();
    const email = `mars-${newId()}@example.test`;
    mars.saved = await mars.auth.signUp({ email, password: PASSWORD });
    assert.equal(mars.saved.email, email);
    assert.ok(mars.saved.expiresAt > Date.now());

    await assert.rejects(mars.api.getPact(pactWindow()), failsWith("wp_no_profile"));
    assert.deepEqual(await mars.api.setup({ name: "Mars", goalMl: 2000, tz: "Europe/Amsterdam" }), { ok: true });

    const alone = await mars.api.getPact(pactWindow());
    assert.equal(alone.unchanged, false);
    assert.equal(alone.recentFrom, pactWindow().recentFrom);
    assert.match(alone.inviteCode, /^[A-HJKMNP-Z2-9]{10}$/);
    assert.deepEqual(alone.members.map((m) => [m.id, m.name, m.goal_ml, m.tz]), [[alone.me, "Mars", 2000, "Europe/Amsterdam"]]);
    assert.deepEqual(
      await mars.api.getPact({ ...pactWindow(), pactId: alone.id, rev: alone.rev }),
      { unchanged: true, id: alone.id, rev: alone.rev },
    );

    // The invite can be read before Sam has an account, and again once logged in.
    const sam = phone();
    assert.deepEqual(await sam.api.peekInvite(alone.inviteCode), { names: ["Mars"], full: false, joined: false });
    sam.saved = await sam.auth.signUp({ email: `sam-${newId()}@example.test`, password: PASSWORD });
    await sam.api.setup({ name: "Sam", goalMl: 2500, tz: "America/New_York" });
    assert.deepEqual(await sam.api.peekInvite(alone.inviteCode), { names: ["Mars"], full: false, joined: false });
    assert.deepEqual(await sam.api.join(alone.inviteCode), { ok: true });
    assert.deepEqual(await sam.api.peekInvite(alone.inviteCode), { names: ["Mars", "Sam"], full: false, joined: true });

    const marsView = await mars.api.getPact({ ...pactWindow(), pactId: alone.id, rev: alone.rev });
    const samView = await sam.api.getPact(pactWindow());
    assert.equal(marsView.unchanged, false, "someone joining is a change");
    assert.equal(samView.id, marsView.id);
    assert.deepEqual(marsView.members.map((m) => m.name).sort(), ["Mars", "Sam"]);
    assert.deepEqual(samView.members, marsView.members);
    assert.equal(marsView.me, alone.me);
    assert.notEqual(samView.me, marsView.me);
    assert.notEqual(samView.inviteCode, marsView.inviteCode, "everyone has an invite of their own");
  });

  test("drinks, nudges and profile changes made on one phone show up on the other", async () => {
    const mars = await newAccount("Mars");
    const sam = await newAccount("Sam", 2500);
    const marsPact = await mars.api.getPact(pactWindow());
    await sam.api.join(marsPact.inviteCode);
    const samId = (await sam.api.getPact(pactWindow())).me;

    const drinkId = newId();
    await mars.api.logDrink({ id: drinkId, ml: 500, at: new Date().toISOString(), day: today() });
    await mars.api.sendNudge(samId);
    await sam.api.updateMember({ name: "Sammy", goalMl: 3000, tz: "America/New_York" });

    const seen = await mars.api.getPact(pactWindow());
    const samRow = seen.members.find((m) => m.id === samId);
    assert.deepEqual([samRow.name, samRow.goal_ml, samRow.nudged_by], ["Sammy", 3000, marsPact.me]);
    assert.deepEqual(seen.entries.map((e) => [e.id, e.member_id, e.ml]), [[drinkId, marsPact.me, 500]]);

    await sam.api.clearNudge();
    await mars.api.removeDrink(drinkId);
    const after = await sam.api.getPact(pactWindow());
    assert.deepEqual(after.entries, []);
    assert.equal(after.members.find((m) => m.id === samId).nudged_by, null);
  });

  test("leaving and being removed put a person back in a pact of their own", async () => {
    const mars = await newAccount("Mars");
    const sam = await newAccount("Sam");
    const shared = await mars.api.getPact(pactWindow());
    await sam.api.join(shared.inviteCode);
    const samId = (await sam.api.getPact(pactWindow())).me;

    await mars.api.removeMember(samId);
    const samAlone = await sam.api.getPact(pactWindow());
    assert.notEqual(samAlone.id, shared.id);
    assert.deepEqual(samAlone.members.map((m) => m.name), ["Sam"]);

    // Removing someone retires the invite they came in with; a new one lets them back.
    await assert.rejects(sam.api.join(shared.inviteCode), failsWith("wp_not_found"));
    const fresh = (await mars.api.getPact(pactWindow())).inviteCode;
    assert.notEqual(fresh, shared.inviteCode);
    await sam.api.join(fresh);
    await sam.api.leave();
    const after = await mars.api.getPact(pactWindow());
    assert.deepEqual(after.members.map((m) => m.name), ["Mars"]);
    assert.equal(after.inviteCode, fresh, "leaving does not change the invite");
  });

  test("the database's refusals arrive as their code", async () => {
    const mars = await newAccount("Mars");
    await assert.rejects(mars.api.join("ZZZZZZZZZZ"), failsWith("wp_not_found"));
    await assert.rejects(mars.api.peekInvite("ZZZZZZZZZZ"), failsWith("wp_not_found"));
    await assert.rejects(mars.api.updateMember({ name: "", goalMl: 2000, tz: "UTC" }), failsWith("wp_invalid"));
    await assert.rejects(mars.api.logDrink({ id: newId(), ml: 99999, at: new Date().toISOString(), day: today() }), failsWith("wp_invalid"));
    await assert.rejects(mars.api.sendNudge(newId()), failsWith("wp_invalid"));

    const stranger = phone();
    await assert.rejects(stranger.api.peekInvite("ZZZZZZZZZZ"), failsWith("wp_not_found"));
    await assert.rejects(stranger.api.leave(), failsWith("wp_auth"));
  });

  test("an access token that ran out is renewed behind the scenes and the call succeeds", async () => {
    const mars = await newAccount("Mars");
    const original = mars.saved;
    supabase.expireAccessTokens();

    const pact = await mars.api.getPact(pactWindow());
    assert.deepEqual(pact.members.map((m) => m.name), ["Mars"]);
    assert.equal(mars.renewals, 1);
    assert.equal(mars.saved.userId, original.userId);
    assert.notEqual(mars.saved.accessToken, original.accessToken);
    assert.notEqual(mars.saved.refreshToken, original.refreshToken);

    await mars.api.clearNudge();
    assert.equal(mars.renewals, 1, "the renewed login keeps working");
  });

  test("a login that was revoked cannot be renewed, and reads as logged out", async () => {
    const mars = await newAccount("Mars");
    supabase.revokeRefreshTokens();
    supabase.expireAccessTokens();
    await assert.rejects(mars.api.getPact(pactWindow()), failsWith("wp_auth"));
    assert.equal(mars.renewals, 1);

    // Logging in again is all it takes.
    mars.saved = await mars.auth.signIn({ email: mars.saved.email, password: PASSWORD });
    assert.deepEqual((await mars.api.getPact(pactWindow())).members.map((m) => m.name), ["Mars"]);
  });

  test("deleting the account removes the person and ends the login", async () => {
    const mars = await newAccount("Mars");
    const sam = await newAccount("Sam");
    const shared = await mars.api.getPact(pactWindow());
    await sam.api.join(shared.inviteCode);

    assert.deepEqual(await sam.api.deleteAccount(), { ok: true });
    assert.deepEqual((await mars.api.getPact(pactWindow())).members.map((m) => m.name), ["Mars"]);
    await assert.rejects(sam.auth.signIn({ email: sam.saved.email, password: PASSWORD }), (e) => e.code === "invalid_login");
  });
});
