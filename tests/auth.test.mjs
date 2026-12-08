import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AuthError, PASSWORD_MAX, PASSWORD_MIN, authText, cleanEmail, createAuth, passwordOk,
} from "../js/auth.js";

const URL_BASE = "https://example.test";
const KEY = "pub-key";
const NOW = Date.UTC(2026, 10, 11, 12, 0, 0);
const CREDENTIALS = { email: "mars@example.test", password: "correct horse" };

const jsonResponse = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const notJson = (status) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => { throw new SyntaxError("Unexpected token <"); },
});

/** What Supabase Auth answers when it hands out a session. */
const sessionBody = (overrides = {}) => ({
  access_token: "access-1",
  token_type: "bearer",
  expires_in: 3600,
  expires_at: 1800000000,
  refresh_token: "refresh-1",
  user: { id: "user-1", email: "mars@example.test" },
  ...overrides,
});

/** An auth client whose every request gets the same answer; the requests are kept in `calls`. */
function authAnswering(respond, options = {}) {
  const calls = [];
  const auth = createAuth({
    url: URL_BASE,
    key: KEY,
    now: () => NOW,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return respond(url, init);
    },
    ...options,
  });
  return { auth, calls };
}

const refused = (status, body) => authAnswering(() => jsonResponse(status, body)).auth;
const failsWith = (code) => (e) => {
  assert.ok(e instanceof AuthError, `expected an AuthError, got ${e}`);
  assert.equal(e.code, code);
  return true;
};

// ---------- what is sent ----------

test("signing up posts the email and password to the signup endpoint with the project key", async () => {
  const { auth, calls } = authAnswering(() => jsonResponse(200, sessionBody()));
  await auth.signUp(CREDENTIALS);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://example.test/auth/v1/signup");
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(calls[0].init.headers, {
    apikey: KEY, Authorization: `Bearer ${KEY}`, "Content-Type": "application/json",
  });
  assert.deepEqual(JSON.parse(calls[0].init.body), CREDENTIALS);
});

test("logging in posts the email and password as a password grant", async () => {
  const { auth, calls } = authAnswering(() => jsonResponse(200, sessionBody()));
  await auth.signIn(CREDENTIALS);
  assert.equal(calls[0].url, "https://example.test/auth/v1/token?grant_type=password");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.apikey, KEY);
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${KEY}`);
  assert.deepEqual(JSON.parse(calls[0].init.body), CREDENTIALS);
});

test("renewing posts the refresh token as a refresh grant", async () => {
  const { auth, calls } = authAnswering(() => jsonResponse(200, sessionBody()));
  await auth.refresh("refresh-0");
  assert.equal(calls[0].url, "https://example.test/auth/v1/token?grant_type=refresh_token");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.apikey, KEY);
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${KEY}`);
  assert.deepEqual(JSON.parse(calls[0].init.body), { refresh_token: "refresh-0" });
});

test("logging out posts to the logout endpoint as the person, not as the project", async () => {
  const { auth, calls } = authAnswering(() => notJson(204));
  await auth.signOut("access-1");
  assert.equal(calls[0].url, "https://example.test/auth/v1/logout?scope=local");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.apikey, KEY);
  assert.equal(calls[0].init.headers.Authorization, "Bearer access-1");
  assert.deepEqual(JSON.parse(calls[0].init.body), {});
});

test("a project address with trailing slashes still makes a clean request address", async () => {
  const { auth, calls } = authAnswering(() => jsonResponse(200, sessionBody()), { url: "https://example.test//" });
  await auth.signUp(CREDENTIALS);
  assert.equal(calls[0].url, "https://example.test/auth/v1/signup");
});

test("the platform's own fetch is used when none is supplied", async (t) => {
  const seen = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    seen.push(url);
    return jsonResponse(200, sessionBody());
  });
  const session = await createAuth({ url: URL_BASE, key: KEY }).signIn(CREDENTIALS);
  assert.deepEqual(seen, ["https://example.test/auth/v1/token?grant_type=password"]);
  assert.equal(session.userId, "user-1");
});

// ---------- reading a session ----------

test("a session answer becomes the app's session, its lifetime counted on this device's clock", async () => {
  for (const call of [(a) => a.signUp(CREDENTIALS), (a) => a.signIn(CREDENTIALS), (a) => a.refresh("refresh-0")]) {
    const { auth } = authAnswering(() => jsonResponse(200, sessionBody()));
    assert.deepEqual(await call(auth), {
      userId: "user-1",
      email: "mars@example.test",
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: NOW + 3600 * 1000,
    });
  }
});

test("a phone whose clock is far off still sees a fresh login as fresh", async () => {
  // The server's own expiry time would already be past on a clock an hour fast.
  const { auth } = authAnswering(() => jsonResponse(200, sessionBody({ expires_at: Math.floor(NOW / 1000) - 60, expires_in: 3600 })));
  assert.equal((await auth.signIn(CREDENTIALS)).expiresAt, NOW + 3600 * 1000);
});

test("an answer with only an expiry time uses it", async () => {
  const { auth } = authAnswering(() => jsonResponse(200, sessionBody({ expires_in: undefined })));
  assert.equal((await auth.signIn(CREDENTIALS)).expiresAt, 1800000000 * 1000);
});

test("without an expiry time, the lifetime is counted from now", async () => {
  const { auth } = authAnswering(() => jsonResponse(200, sessionBody({ expires_at: undefined, expires_in: 900 })));
  assert.equal((await auth.signIn(CREDENTIALS)).expiresAt, NOW + 900 * 1000);
});

test("with no expiry information at all, a session is taken to last an hour", async () => {
  const { auth } = authAnswering(() => jsonResponse(200, sessionBody({ expires_at: "soon", expires_in: null })));
  assert.equal((await auth.signIn(CREDENTIALS)).expiresAt, NOW + 3600 * 1000);
});

test("a session without an email address is still a session", async () => {
  const { auth } = authAnswering(() => jsonResponse(200, sessionBody({ user: { id: "user-1" } })));
  assert.equal((await auth.signIn(CREDENTIALS)).email, "");
});

test("an accepted answer that holds no usable session is not trusted", async () => {
  const empty = [null, "text", [], {}, { access_token: "access-1", refresh_token: "refresh-1" }];
  for (const body of empty) {
    await assert.rejects(refused(200, body).signUp(CREDENTIALS), failsWith("server"), JSON.stringify(body));
    await assert.rejects(refused(200, body).signIn(CREDENTIALS), failsWith("server"), JSON.stringify(body));
    await assert.rejects(refused(200, body).refresh("refresh-0"), failsWith("server"), JSON.stringify(body));
  }
  await assert.rejects(authAnswering(() => notJson(200)).auth.signIn(CREDENTIALS), failsWith("server"));
});

test("a renewal answer with a token or the user's id missing is not trusted", async () => {
  const broken = [
    sessionBody({ access_token: "" }),
    sessionBody({ refresh_token: 7 }),
    sessionBody({ user: { email: "mars@example.test" } }),
    sessionBody({ user: null }),
  ];
  for (const body of broken) {
    await assert.rejects(refused(200, body).refresh("refresh-0"), failsWith("server"), JSON.stringify(body));
  }
});

test("signing up where addresses must be confirmed first says to check the inbox", async () => {
  // Supabase answers with the bare user, or with a user and no session, depending on its version.
  const bareUser = { id: "user-1", email: "mars@example.test", confirmation_sent_at: "2026-11-11T12:00:00Z" };
  await assert.rejects(refused(200, bareUser).signUp(CREDENTIALS), failsWith("confirm_email"));
  await assert.rejects(refused(200, { user: { id: "user-1" }, session: null }).signUp(CREDENTIALS), failsWith("confirm_email"));
});

// ---------- refusals ----------

test("each refusal code Supabase sends today maps to its meaning", async () => {
  const cases = [
    [400, "invalid_credentials", "invalid_login"],
    [422, "user_already_exists", "email_taken"],
    [422, "email_exists", "email_taken"],
    [422, "weak_password", "weak_password"],
    [400, "email_address_invalid", "invalid_email"],
    [400, "email_not_confirmed", "confirm_email"],
    [429, "over_request_rate_limit", "rate_limited"],
    [429, "over_email_send_rate_limit", "rate_limited"],
  ];
  for (const [status, errorCode, meaning] of cases) {
    const body = { code: status, error_code: errorCode, msg: "" };
    await assert.rejects(refused(status, body).signUp(CREDENTIALS), failsWith(meaning), errorCode);
    await assert.rejects(refused(status, body).signIn(CREDENTIALS), failsWith(meaning), errorCode);
  }
});

test("the older answer shapes are understood too", async () => {
  const cases = [
    [400, { error: "invalid_grant", error_description: "Invalid login credentials" }, "invalid_login"],
    [400, { error: "invalid_grant", error_description: "Email not confirmed" }, "confirm_email"],
    [400, { error: "invalid_credentials" }, "invalid_login"],
    [400, { code: 400, msg: "User already registered" }, "email_taken"],
    [422, { code: 422, msg: "Password should be at least 6 characters" }, "weak_password"],
    [422, { message: "Password should contain at least one digit" }, "weak_password"],
    [400, { code: 400, error_code: "validation_failed", msg: "Unable to validate email address: invalid format" }, "invalid_email"],
  ];
  for (const [status, body, meaning] of cases) {
    await assert.rejects(refused(status, body).signIn(CREDENTIALS), failsWith(meaning), JSON.stringify(body));
  }
});

test("too many tries and a struggling server are told apart from a wrong password", async () => {
  await assert.rejects(refused(429, { message: "slow down" }).signIn(CREDENTIALS), failsWith("rate_limited"));
  await assert.rejects(authAnswering(() => notJson(429)).auth.signIn(CREDENTIALS), failsWith("rate_limited"));
  for (const status of [500, 502, 503, 504]) {
    await assert.rejects(authAnswering(() => notJson(status)).auth.signIn(CREDENTIALS), failsWith("busy"), `status ${status}`);
  }
  // A failing server's wording is not read as a verdict on the password.
  await assert.rejects(refused(500, { msg: "Invalid login credentials" }).signIn(CREDENTIALS), failsWith("busy"));
});

test("a refusal the app does not recognise is reported as such, never as success", async () => {
  await assert.rejects(refused(400, { error_code: "something_new", msg: "A brand new rule" }).signUp(CREDENTIALS), failsWith("server"));
  await assert.rejects(refused(400, { error_code: "validation_failed", msg: "Password is required" }).signUp(CREDENTIALS), failsWith("server"));
  await assert.rejects(refused(404, null).signUp(CREDENTIALS), failsWith("server"));
  await assert.rejects(refused(400, "plain text").signUp(CREDENTIALS), failsWith("server"));
  await assert.rejects(authAnswering(() => notJson(400)).auth.signUp(CREDENTIALS), failsWith("server"));
});

test("a refused renewal means the saved login is over, whatever the reason given", async () => {
  const refusals = [
    [400, { code: 400, error_code: "refresh_token_not_found", msg: "Invalid Refresh Token: Refresh Token Not Found" }],
    [400, { error: "invalid_grant", error_description: "Invalid Refresh Token: Already Used" }],
    [400, { error_code: "invalid_credentials", msg: "Invalid login credentials" }],
    [401, { error_code: "session_not_found", msg: "Session not found" }],
    [403, { error_code: "user_banned", msg: "User is banned" }],
    [404, { error_code: "user_not_found", msg: "User not found" }],
    [422, null],
  ];
  for (const [status, body] of refusals) {
    await assert.rejects(refused(status, body).refresh("refresh-0"), failsWith("expired"), `status ${status}`);
  }
});

test("a renewal that hits a rate limit or a struggling server can be tried again", async () => {
  await assert.rejects(refused(429, { error_code: "over_request_rate_limit" }).refresh("refresh-0"), failsWith("rate_limited"));
  await assert.rejects(refused(429, null).refresh("refresh-0"), failsWith("rate_limited"));
  for (const status of [500, 502, 503]) {
    await assert.rejects(refused(status, null).refresh("refresh-0"), failsWith("busy"), `status ${status}`);
  }
});

// ---------- no connection ----------

test("a dropped connection reads as offline for every call", async () => {
  const { auth } = authAnswering(() => { throw new TypeError("Failed to fetch"); });
  await assert.rejects(auth.signUp(CREDENTIALS), failsWith("network"));
  await assert.rejects(auth.signIn(CREDENTIALS), failsWith("network"));
  await assert.rejects(auth.refresh("refresh-0"), failsWith("network"));
});

test("a request that takes too long is given up on and reads as offline", async () => {
  const { auth } = authAnswering(
    (_url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted")))),
    { timeoutMs: 20 },
  );
  await assert.rejects(auth.signIn(CREDENTIALS), failsWith("network"));
  await assert.rejects(auth.refresh("refresh-0"), failsWith("network"));
});

test("logging out never fails, online or not", async () => {
  const offline = authAnswering(() => { throw new TypeError("Failed to fetch"); });
  assert.equal(await offline.auth.signOut("access-1"), undefined);
  assert.equal(offline.calls.length, 1, "it did try");

  const alreadyOver = authAnswering(() => jsonResponse(401, { error_code: "bad_jwt", msg: "invalid JWT" }));
  assert.equal(await alreadyOver.auth.signOut("access-1"), undefined);

  const failing = authAnswering(() => notJson(500));
  assert.equal(await failing.auth.signOut("access-1"), undefined);
});

// ---------- what was typed ----------

test("an email address is trimmed and lower-cased", () => {
  assert.equal(cleanEmail("  Mars@Example.TEST \n"), "mars@example.test");
  assert.equal(cleanEmail("a@b.co"), "a@b.co");
});

test("text that cannot be an email address is refused", () => {
  const bad = ["", "   ", "mars", "mars@", "@example.test", "mars@example", "mars @example.test", "mars@exa mple.test", "a@b@c.test", null, undefined, 42];
  for (const raw of bad) assert.equal(cleanEmail(raw), null, JSON.stringify(raw));
});

test("an email address longer than the standard allows is refused", () => {
  const domain = "@example.test";
  assert.equal(cleanEmail("a".repeat(254 - domain.length) + domain).length, 254);
  assert.equal(cleanEmail("a".repeat(255 - domain.length) + domain), null);
});

test("a password must be 8 to 72 characters of text", () => {
  assert.deepEqual([PASSWORD_MIN, PASSWORD_MAX], [8, 72]);
  assert.equal(passwordOk("a".repeat(7)), false);
  assert.equal(passwordOk("a".repeat(8)), true);
  assert.equal(passwordOk("a".repeat(72)), true);
  assert.equal(passwordOk("a".repeat(73)), false);
  assert.equal(passwordOk(""), false);
  assert.equal(passwordOk(12345678), false);
  assert.equal(passwordOk(null), false);
  assert.equal(passwordOk(undefined), false);
});

test("every outcome has its own sentence, and an unknown one still says something", () => {
  const codes = [
    "network", "busy", "rate_limited", "invalid_login", "email_taken",
    "weak_password", "invalid_email", "confirm_email", "expired", "server",
  ];
  const sentences = codes.map(authText);
  sentences.forEach((text, i) => assert.ok(typeof text === "string" && text.length > 0, codes[i]));
  assert.equal(new Set(sentences).size, codes.length, "no two outcomes share a sentence");
  assert.equal(authText("something-new"), authText("server"));
  assert.equal(authText(undefined), authText("server"));
});

test("an AuthError carries its code and any detail", () => {
  const error = new AuthError("busy", "503 from the gateway");
  assert.ok(error instanceof Error);
  assert.deepEqual([error.name, error.code, error.message, error.detail], ["AuthError", "busy", "busy", "503 from the gateway"]);
  assert.equal(new AuthError("network").detail, "");
});

test("an answer that stalls halfway is given up on and reads as offline", async () => {
  const { auth } = authAnswering(
    (_url, init) => ({
      ok: true,
      status: 200,
      json: () => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted")))),
    }),
    { timeoutMs: 20 },
  );
  await assert.rejects(auth.signIn(CREDENTIALS), failsWith("network"));
});

test("signing up with an email that already has an account says so, even when the server hides it", async () => {
  // With email confirmation on, Supabase answers a taken address with a look-alike user and no session.
  const hidden = { id: "fake-user", email: CREDENTIALS.email, identities: [], user_metadata: {} };
  await assert.rejects(refused(200, hidden).signUp(CREDENTIALS), failsWith("email_taken"));
  await assert.rejects(refused(200, { user: hidden }).signUp(CREDENTIALS), failsWith("email_taken"));
  await assert.rejects(refused(422, { code: 422, error_code: "user_already_exists", msg: "User already registered" }).signUp(CREDENTIALS), failsWith("email_taken"));
  await assert.rejects(refused(200, { id: "new-user", identities: [{ id: "i" }] }).signUp(CREDENTIALS), failsWith("confirm_email"));
});
