// A stand-in for the two Supabase services the app talks to, backed by the local database:
//   /auth/v1/*       sign up, log in, refresh, log out (answers shaped like Supabase Auth)
//   /rest/v1/rpc/*   the wp_* functions (answers shaped like Supabase's REST API)
// For tests and the dev server only: passwords are hashed without a salt and tokens
// live in memory.
import { createHash, randomBytes } from "node:crypto";
import { asOwner, rpc } from "./pg.mjs";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD = 6; // Supabase's default
const RPC_PREFIX = "/rest/v1/rpc/";

const hashPassword = (password) => createHash("sha256").update(String(password)).digest("hex");
const newToken = () => randomBytes(24).toString("hex");
const authError = (status, errorCode, msg) => ({ status, body: { code: status, error_code: errorCode, msg } });

/**
 * @param {import("@electric-sql/pglite").PGlite} db
 * @param {{ anonKey?: string, now?: () => number, ttlSeconds?: number }} [options]
 */
export function createFakeSupabase(db, { anonKey = "dev-key", now = Date.now, ttlSeconds = 3600 } = {}) {
  // One login (a "session" in Supabase's words) is one device signed in; renewing keeps it.
  const accessTokens = new Map();  // token -> { userId, loginId, expiresAt (ms) }
  const refreshTokens = new Map(); // token -> { userId, loginId }

  function issueSession(user, loginId = newToken()) {
    const accessToken = newToken();
    const refreshToken = newToken();
    const expiresAt = now() + ttlSeconds * 1000;
    accessTokens.set(accessToken, { userId: user.id, loginId, expiresAt });
    refreshTokens.set(refreshToken, { userId: user.id, loginId });
    return {
      access_token: accessToken,
      token_type: "bearer",
      expires_in: ttlSeconds,
      expires_at: Math.floor(expiresAt / 1000),
      refresh_token: refreshToken,
      user: { id: user.id, email: user.email },
    };
  }

  async function signUp({ email, password }) {
    const address = String(email ?? "").trim().toLowerCase();
    if (!EMAIL.test(address)) return authError(400, "validation_failed", "Unable to validate email address: invalid format");
    if (String(password ?? "").length < MIN_PASSWORD) return authError(422, "weak_password", "Password should be at least 6 characters.");
    const existing = await asOwner(db, "select 1 from auth.users where email = $1", [address]);
    if (existing.rows.length) return authError(422, "user_already_exists", "User already registered");
    const created = await asOwner(db,
      "insert into auth.users (email, password_hash) values ($1, $2) returning id, email",
      [address, hashPassword(password)]);
    return { status: 200, body: issueSession(created.rows[0]) };
  }

  async function signIn({ email, password }) {
    const found = await asOwner(db,
      "select id, email from auth.users where email = $1 and password_hash = $2",
      [String(email ?? "").trim().toLowerCase(), hashPassword(password)]);
    if (!found.rows.length) return authError(400, "invalid_credentials", "Invalid login credentials");
    return { status: 200, body: issueSession(found.rows[0]) };
  }

  async function refresh({ refresh_token: token }) {
    const login = refreshTokens.get(token);
    const found = login ? await asOwner(db, "select id, email from auth.users where id = $1", [login.userId]) : { rows: [] };
    if (!found.rows.length) return authError(400, "refresh_token_not_found", "Invalid Refresh Token: Refresh Token Not Found");
    refreshTokens.delete(token); // each refresh token works once
    return { status: 200, body: issueSession(found.rows[0], login.loginId) };
  }

  /** scope "local" ends the one login the token belongs to; anything else ends all of the account's. */
  function signOut(bearer, scope) {
    const session = accessTokens.get(bearer);
    if (!session) return authError(401, "bad_jwt", "invalid JWT");
    const ended = (entry) => entry.userId === session.userId && (scope !== "local" || entry.loginId === session.loginId);
    for (const [token, entry] of accessTokens) if (ended(entry)) accessTokens.delete(token);
    for (const [token, entry] of refreshTokens) if (ended(entry)) refreshTokens.delete(token);
    return { status: 204, body: null };
  }

  async function callFunction(fn, bearer, args) {
    let userId = null;
    // The key alone (or no Authorization header at all) is a call with no login.
    if (bearer !== anonKey && bearer !== "") {
      const session = accessTokens.get(bearer);
      if (!session || session.expiresAt <= now()) {
        return { status: 401, body: { code: "PGRST301", message: "JWT expired" } };
      }
      userId = session.userId;
    }
    try {
      return { status: 200, body: await rpc(db, fn, args, userId) };
    } catch (e) {
      // Same shapes Supabase returns: 401/403 when the role may not call the function,
      // 400 with the message when the function raises.
      if (e.code === "42501") return { status: userId ? 403 : 401, body: { code: "42501", message: String(e.message) } };
      return { status: 400, body: { code: "P0001", message: String(e.message || "error") } };
    }
  }

  /**
   * Answers one request.
   * @param {{ method: string, path: string, headers: Record<string, string>, body: string }} request
   *   path includes the query string; header names are lower case
   * @returns {Promise<{ status: number, body: any }>}
   */
  async function handle({ method, path, headers, body }) {
    if (method !== "POST") return { status: 405, body: { message: "Method not allowed" } };
    if (headers.apikey !== anonKey) return { status: 401, body: { message: "Invalid API key" } };
    let args;
    try {
      args = JSON.parse(body || "{}");
    } catch {
      return { status: 400, body: { code: "PGRST102", message: "invalid body" } };
    }
    const bearer = String(headers.authorization || "").replace(/^Bearer\s+/i, "");
    const url = new URL(path, "http://local");

    if (url.pathname === "/auth/v1/signup") return signUp(args);
    if (url.pathname === "/auth/v1/logout") return signOut(bearer, url.searchParams.get("scope"));
    if (url.pathname === "/auth/v1/token") {
      const grant = url.searchParams.get("grant_type");
      if (grant === "password") return signIn(args);
      if (grant === "refresh_token") return refresh(args);
      return authError(400, "invalid_request", "unsupported grant type");
    }
    if (url.pathname.startsWith(RPC_PREFIX)) return callFunction(url.pathname.slice(RPC_PREFIX.length), bearer, args);
    return { status: 404, body: { message: "Not found" } };
  }

  /** A fetch stand-in, so the app's own client code runs against this without a network. */
  async function fetchImpl(url, init = {}) {
    const target = new URL(url);
    const headers = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    const { status, body } = await handle({
      method: init.method || "GET", path: target.pathname + target.search, headers, body: init.body || "",
    });
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => {
        if (body === null) throw new SyntaxError("no body");
        return body;
      },
      text: async () => (body === null ? "" : JSON.stringify(body)),
    };
  }

  return Object.freeze({
    handle,
    fetch: fetchImpl,
    /** Makes every access token issued so far count as expired. */
    expireAccessTokens() {
      for (const entry of accessTokens.values()) entry.expiresAt = 0;
    },
    /** Forgets every refresh token, as if the login was revoked. */
    revokeRefreshTokens() {
      refreshTokens.clear();
    },
  });
}
