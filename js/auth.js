// Accounts: signing up, logging in and staying logged in, through Supabase Auth's
// REST API. Four requests, so no library is needed.
import { readJson } from "./http.js";

/**
 * @typedef {{ userId: string, email: string, accessToken: string, refreshToken: string, expiresAt: number }} Session
 *   expiresAt is when the access token stops working, in milliseconds since 1970.
 */

/**
 * code says what happened:
 *   "network"        no connection reached the server
 *   "busy"           the server answered but cannot help right now; try again later
 *   "rate_limited"   too many attempts; wait a little
 *   "invalid_login"  wrong email or password
 *   "email_taken"    an account with that email already exists
 *   "weak_password"  the server refused the password as too weak
 *   "invalid_email"  the server refused the email address
 *   "confirm_email"  the account exists but the address has not been confirmed yet
 *   "expired"        the saved login no longer works; log in again
 *   "server"         an answer the app does not understand
 */
export class AuthError extends Error {
  constructor(code, detail = "") {
    super(code);
    this.name = "AuthError";
    this.code = code;
    this.detail = detail;
  }
}

const DEFAULT_TIMEOUT_MS = 12000;
const isText = (v) => typeof v === "string" && v.length > 0;
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

const CODE_MEANS = Object.freeze({
  invalid_credentials: "invalid_login",
  user_already_exists: "email_taken",
  email_exists: "email_taken",
  weak_password: "weak_password",
  email_address_invalid: "invalid_email",
  email_not_confirmed: "confirm_email",
  over_request_rate_limit: "rate_limited",
  over_email_send_rate_limit: "rate_limited",
});

/** Works out what a refused request means. Supabase has used several answer shapes over time. */
function meaningOf(status, body) {
  const code = isObject(body) ? String(body.error_code || body.error || "") : "";
  const text = isObject(body) ? String(body.msg || body.error_description || body.message || "") : "";
  if (CODE_MEANS[code]) return CODE_MEANS[code];
  if (status === 429) return "rate_limited";
  if (status >= 500) return "busy";
  if (/invalid login/i.test(text)) return "invalid_login";
  if (/already registered/i.test(text)) return "email_taken";
  if (/password should/i.test(text)) return "weak_password";
  if (/not confirmed/i.test(text)) return "confirm_email";
  if (code === "validation_failed" && /email/i.test(text)) return "invalid_email";
  return "server";
}

function toSession(body, now) {
  const ok = isObject(body) && isText(body.access_token) && isText(body.refresh_token)
    && isObject(body.user) && isText(body.user.id);
  if (!ok) return null;
  // Counted on this device's clock, which is the one it is checked against later: a phone
  // set an hour fast would otherwise see every new login as already run out.
  const expiresAt = Number.isFinite(body.expires_in) ? now() + body.expires_in * 1000
    : Number.isFinite(body.expires_at) ? body.expires_at * 1000
      : now() + 3600 * 1000;
  return {
    userId: body.user.id,
    email: isText(body.user.email) ? body.user.email : "",
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    expiresAt,
  };
}

/**
 * @param {{ url: string, key: string, fetchImpl?: typeof fetch, timeoutMs?: number, now?: () => number }} options
 */
export function createAuth({ url, key, fetchImpl, timeoutMs = DEFAULT_TIMEOUT_MS, now = Date.now }) {
  const doFetch = fetchImpl ?? ((...args) => globalThis.fetch(...args));
  const base = `${url.replace(/\/+$/, "")}/auth/v1/`;

  async function post(path, payload, bearer = key) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await doFetch(base + path, {
        method: "POST",
        headers: { apikey: key, Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      // The time limit covers reading the answer too.
      return { ok: res.ok, status: res.status, body: await readJson(res, controller.signal) };
    } catch {
      throw new AuthError("network");
    } finally {
      clearTimeout(timer);
    }
  }

  async function sessionFrom(path, payload) {
    const res = await post(path, payload);
    if (!res.ok) throw new AuthError(meaningOf(res.status, res.body));
    const session = toSession(res.body, now);
    if (session) return session;
    // Signing up answers without a session when the project wants the address confirmed first.
    // For an address that already has an account, that answer is a stand-in with no identities.
    const user = isObject(res.body) && isObject(res.body.user) ? res.body.user : res.body;
    if (isObject(user) && Array.isArray(user.identities) && user.identities.length === 0) throw new AuthError("email_taken");
    if (isObject(res.body) && (isText(res.body.id) || isObject(res.body.user))) throw new AuthError("confirm_email");
    throw new AuthError("server");
  }

  return Object.freeze({
    /** @returns {Promise<Session>} */
    signUp: ({ email, password }) => sessionFrom("signup", { email, password }),

    /** @returns {Promise<Session>} */
    signIn: ({ email, password }) => sessionFrom("token?grant_type=password", { email, password }),

    /**
     * Swaps a refresh token for a fresh session. A refresh token works once.
     * @returns {Promise<Session>}
     */
    async refresh(refreshToken) {
      const res = await post("token?grant_type=refresh_token", { refresh_token: refreshToken });
      if (res.ok) {
        const session = toSession(res.body, now);
        if (!session) throw new AuthError("server");
        return session;
      }
      const meaning = meaningOf(res.status, res.body);
      // Any other refusal means this login is over: revoked, used up, or the account is gone.
      throw new AuthError(meaning === "busy" || meaning === "rate_limited" ? meaning : "expired");
    },

    /**
     * Ends this device's login on the server; other phones stay logged in.
     * Best effort: the device forgets it either way.
     */
    async signOut(accessToken) {
      try {
        await post("logout?scope=local", {}, accessToken);
      } catch {
        // Offline: the tokens are dropped locally and run out by themselves.
      }
    },
  });
}

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 72; // longer ones are cut off by the server's hashing

/** Tidies what was typed into an email field, or returns null when it cannot be an address. */
export function cleanEmail(raw) {
  const email = String(raw ?? "").trim().toLowerCase();
  return email.length <= 254 && EMAIL_SHAPE.test(email) ? email : null;
}

export const passwordOk = (password) =>
  typeof password === "string" && password.length >= PASSWORD_MIN && password.length <= PASSWORD_MAX;

const AUTH_TEXT = Object.freeze({
  network: "You're offline. Connect and try again.",
  busy: "The server is busy right now. Try again in a moment.",
  rate_limited: "Too many tries. Wait a minute, then try again.",
  invalid_login: "That email and password don't match.",
  email_taken: "There's already an account with that email. Log in instead.",
  weak_password: "Pick a stronger password.",
  invalid_email: "Check the email address.",
  confirm_email: "Check your email for a confirmation link, then log in.",
  expired: "Please log in again.",
  server: "Something went wrong. Try again in a moment.",
});
export const authText = (code) => AUTH_TEXT[code] || AUTH_TEXT.server;
