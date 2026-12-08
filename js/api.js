// Talks to the shared database through its wp_* functions (Supabase REST), as the
// logged-in person. Every answer is checked before the app uses it.
import { readJson } from "./http.js";

/**
 * @typedef {{ id: string, ml: number, at: string, day: string }} Drink
 */

/**
 * code says what to do about it:
 *   "network"  no connection reached the server; keep the change and retry
 *   "busy"     the server answered but cannot take it right now; keep and retry
 *   "server"   an answer the app does not understand; do not retry
 *   "wp_*"     the database refused, for the stated reason; do not retry
 *              (wp_auth: the login no longer works; wp_no_profile: no name and goal yet)
 */
export class ApiError extends Error {
  constructor(code, detail = "") {
    super(code);
    this.name = "ApiError";
    this.code = code;
    this.detail = detail;
  }
}

const REFUSALS = new Set(["wp_auth", "wp_no_profile", "wp_not_found", "wp_full", "wp_invalid", "wp_limit"]);
const RETRY_LATER_STATUS = new Set([408, 425, 429]);
const DEFAULT_TIMEOUT_MS = 12000;
// A token this close to running out is renewed before use.
const EXPIRY_MARGIN_MS = 60 * 1000;

const isText = (v) => typeof v === "string" && v.length > 0;
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function toMember(m) {
  if (!isObject(m) || !isText(m.id) || !isText(m.name) || !Number.isFinite(m.goal_ml)) return null;
  return {
    id: m.id,
    name: m.name,
    goal_ml: m.goal_ml,
    tz: isText(m.tz) ? m.tz : "UTC",
    joined_at: isText(m.joined_at) ? m.joined_at : "",
    nudged_by: isText(m.nudged_by) ? m.nudged_by : null,
    nudged_at: isText(m.nudged_at) ? m.nudged_at : null,
  };
}

function toDay(d) {
  const ok = isObject(d) && isText(d.member_id) && isText(d.day) && Number.isFinite(d.total_ml) && Number.isFinite(d.goal_ml);
  return ok ? { member_id: d.member_id, day: d.day, total_ml: d.total_ml, goal_ml: d.goal_ml } : null;
}

function toEntry(e) {
  const ok = isObject(e) && isText(e.id) && isText(e.member_id) && isText(e.day) && isText(e.at)
    && Number.isFinite(e.ml) && Number.isFinite(e.goal_ml) && Number.isFinite(Date.parse(e.at));
  return ok ? { id: e.id, member_id: e.member_id, ml: e.ml, goal_ml: e.goal_ml, at: e.at, day: e.day } : null;
}

/**
 * Whether a failed call is worth sending again later. 404: the function is missing for a
 * moment, as while a new version of the database functions is being installed.
 */
const retryLater = (status, message) =>
  message === "wp_busy" || status >= 500 || status === 404 || RETRY_LATER_STATUS.has(status);

const keep = (list, convert) => (Array.isArray(list) ? list.map(convert).filter(Boolean) : []);

function toPact(body) {
  if (!isObject(body) || !isText(body.pact_id) || !Number.isFinite(body.rev)) throw new ApiError("server");
  if (body.unchanged === true) return { unchanged: true, id: body.pact_id, rev: body.rev };
  const ok = isText(body.me) && isText(body.invite_code) && isText(body.since) && isText(body.recent_from);
  if (!ok) throw new ApiError("server");
  return {
    unchanged: false,
    id: body.pact_id,
    rev: body.rev,
    me: body.me,
    inviteCode: body.invite_code,
    since: body.since,
    recentFrom: body.recent_from,
    members: keep(body.members, toMember),
    days: keep(body.days, toDay),
    entries: keep(body.entries, toEntry),
  };
}

function toInvite(body) {
  if (!isObject(body) || !Array.isArray(body.names)) throw new ApiError("server");
  return { names: body.names.filter(isText), full: body.full === true, joined: body.joined === true };
}

/**
 * @param {{
 *   url: string, key: string,
 *   auth: { refresh: (refreshToken: string) => Promise<object> },
 *   getSession: () => object|null, setSession: (session: object) => void,
 *   fetchImpl?: typeof fetch, timeoutMs?: number, now?: () => number,
 * }} options
 *   getSession and setSession read and replace the saved login; the client renews it when it runs out.
 */
export function createApi({ url, key, auth, getSession, setSession, fetchImpl, timeoutMs = DEFAULT_TIMEOUT_MS, now = Date.now }) {
  const doFetch = fetchImpl ?? ((...args) => globalThis.fetch(...args));
  const endpoint = `${url.replace(/\/+$/, "")}/rest/v1/rpc/`;
  const renewing = new Map(); // userId -> the renewal in progress, shared by every call for that login

  async function renewOnce(session) {
    try {
      const next = await auth.refresh(session.refreshToken);
      const current = getSession();
      // Logged out or switched account while waiting: leave the saved login alone.
      if (current && current.userId === session.userId) {
        // Renewed, or logged in again, elsewhere meanwhile: that newer login stands.
        if (current.refreshToken !== session.refreshToken) return current;
        setSession(next);
      }
      return next;
    } catch (e) {
      const current = getSession();
      // Another tab renewed first and used the token up: its newer login is already saved.
      if (e.code === "expired" && current && current.userId === session.userId
          && current.refreshToken !== session.refreshToken) return current;
      if (e.code === "expired") throw new ApiError("wp_auth");
      throw new ApiError(e.code === "network" ? "network" : "busy");
    }
  }

  function renew(session) {
    if (!renewing.has(session.userId)) {
      renewing.set(session.userId, renewOnce(session).finally(() => renewing.delete(session.userId)));
    }
    return renewing.get(session.userId);
  }

  async function bearer() {
    const session = getSession();
    if (!session) throw new ApiError("wp_auth");
    if (session.expiresAt - now() > EXPIRY_MARGIN_MS) return session.accessToken;
    return (await renew(session)).accessToken;
  }

  /**
   * Sends one call and reads its answer. The time limit covers the whole answer, so one
   * that stalls halfway cannot hold up everything queued behind it.
   * @returns {Promise<{ res: Response, body: any }>} body is null when the answer is not JSON
   */
  async function request(fn, args, token) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await doFetch(endpoint + fn, {
        method: "POST",
        headers: { apikey: key, Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(args),
        signal: controller.signal,
      });
      return { res, body: await readJson(res, controller.signal) };
    } catch {
      throw new ApiError("network");
    } finally {
      clearTimeout(timer);
    }
  }

  /** @param {{ signedIn?: boolean }} [options] signedIn false calls with no login (the invite peek) */
  async function rpc(fn, args, { signedIn = true } = {}) {
    const caller = signedIn ? getSession() : null;
    let { res, body } = await request(fn, args, signedIn ? await bearer() : key);
    if (res.status === 401 && signedIn) {
      // The server says the token ran out before the clock here did. Renew once and retry.
      const session = getSession();
      if (!session) throw new ApiError("wp_auth");
      // Someone else logged in meanwhile: this call was theirs to make, not the new person's.
      if (!caller || session.userId !== caller.userId) throw new ApiError("network");
      ({ res, body } = await request(fn, args, (await renew(session)).accessToken));
    }
    if (res.status === 401 || res.status === 403) throw new ApiError("wp_auth");
    if (res.ok) return body;

    const message = isObject(body) && typeof body.message === "string" ? body.message : "";
    if (REFUSALS.has(message)) throw new ApiError(message);
    throw new ApiError(retryLater(res.status, message) ? "busy" : "server", message);
  }

  return Object.freeze({
    /** Gives a new account its name, goal and a pact of its own. */
    setup: ({ name, goalMl, tz }) => rpc("wp_setup", { p_name: name, p_goal_ml: goalMl, p_tz: tz }),

    getPact: async ({ since, recentFrom, pactId, rev }) =>
      toPact(await rpc("wp_get_pact", {
        p_since: since, p_recent_from: recentFrom, p_pact: pactId ?? null, p_rev: rev ?? null,
      })),

    /** @returns {Promise<{ names: string[], full: boolean, joined: boolean }>} */
    peekInvite: async (code) =>
      toInvite(await rpc("wp_peek_invite", { p_code: code }, { signedIn: Boolean(getSession()) })),

    join: (code) => rpc("wp_join", { p_code: code }),

    leave: () => rpc("wp_leave", {}),

    removeMember: (memberId) => rpc("wp_remove_member", { p_member: memberId }),

    /** @param {Drink} drink */
    logDrink: (drink) =>
      rpc("wp_log_drink", { p_id: drink.id, p_ml: drink.ml, p_at: drink.at, p_day: drink.day }),

    removeDrink: (id) => rpc("wp_remove_drink", { p_id: id }),

    /** day: today's date on this phone, so a changed goal applies to the day the phone shows. */
    updateMember: ({ name, goalMl, tz, day = null }) =>
      rpc("wp_update_member", { p_name: name, p_goal_ml: goalMl, p_tz: tz, p_day: day }),

    sendNudge: (toMemberId) => rpc("wp_send_nudge", { p_to: toMemberId }),

    clearNudge: () => rpc("wp_clear_nudge", {}),

    deleteAccount: () => rpc("wp_delete_account", {}),
  });
}
