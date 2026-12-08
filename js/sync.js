// Keeps this device and the shared database in step: fetches the pact,
// queues changes made offline, and sends them when a connection is back.
import { HISTORY_DAYS, RECENT_DAYS, deviceTimeZone, newId, shiftKey, zonedNow } from "./logic.js";
import { applyOutbox, pactChangeNotice } from "./model.js";

const POLL_MS = 20000;
const MIN_EVENT_GAP_MS = 3000;
const MAX_ENTRIES_PER_DAY = 60;
// How many times one queued change may hit a busy server before it is let go,
// so a change the server can never take does not block everything behind it.
const MAX_BUSY_TRIES = 8;
const LOGGED_OUT = "Please log in again.";

const REFUSAL_TEXT = Object.freeze({
  wp_invalid: "That change couldn't be saved, so it was skipped.",
  wp_limit: "That's the most drinks one day can hold. Remove a few to add more.",
  wp_full: "That pact is full (8 people).",
  wp_not_found: "That invite doesn't work any more. Ask your friend for a new link.",
  busy: "The server is busy right now. Try again in a moment.",
  server: "Something went wrong on the server. Try again in a moment.",
  network: "You're offline. Try again when you're connected.",
});
export const refusalText = (code) => REFUSAL_TEXT[code] || REFUSAL_TEXT.server;

/**
 * @param {{ api: object, auth: object, store: object, notify: (message: string) => void }} deps
 */
export function createSync({ api, auth, store, notify }) {
  let timer = 0;
  let lastTickAt = 0;
  let refreshRun = null;     // the fetch in progress, if any
  let refreshAgain = false;  // a newer fetch was asked for while one was running
  let flushRun = null;       // the flush in progress, if any
  let flushAgain = false;    // something asked for a flush while one was running
  let zonePushed = "";       // member and time zone already reported this session
  const busyTries = new Map(); // opId -> times the server was too busy for it

  // Who is logged in. Compared by id, because the saved login is replaced every time it renews.
  const user = () => (store.get().session ? store.get().session.userId : null);
  const me = () => {
    const { pact } = store.get();
    return pact ? pact.members.find((m) => m.id === pact.me) || null : null;
  };

  /** Records how the connection is doing, without waking listeners when nothing changed. */
  function setLink(online, trouble) {
    const state = store.get();
    if (state.online !== online || state.trouble !== trouble) store.set({ online, trouble });
  }

  /** Forget the login on this device. The account and its log stay on the server. */
  function signOut(notice = null) {
    busyTries.clear();
    store.set({ session: null, pact: null, outbox: [], needsProfile: false, notice });
  }

  /** A phone that travelled reports its new zone, so friends see the right "today" for it. */
  function reportTimeZone(pact) {
    const tz = deviceTimeZone();
    const mine = pact.members.find((m) => m.id === pact.me);
    const marker = `${pact.me}|${tz}`;
    if (!mine || mine.tz === tz || zonePushed === marker) return;
    zonePushed = marker; // once per session, so a refusal cannot loop
    api.updateMember({ name: mine.name, goalMl: mine.goal_ml, tz })
      .then(() => refresh({ force: true }), () => { /* not urgent; the next session tries again */ });
  }

  async function refreshOnce(force) {
    const uid = user();
    if (!uid || store.get().needsProfile) return;
    const outboxAtStart = store.get().outbox;
    const todayKey = zonedNow(new Date(), deviceTimeZone()).key;
    const since = shiftKey(todayKey, -HISTORY_DAYS);
    const recentFrom = shiftKey(todayKey, -RECENT_DAYS);
    const prev = store.get().pact;
    const reuse = !force && prev && prev.recentFrom === recentFrom;

    let data;
    try {
      data = await api.getPact({ since, recentFrom, pactId: reuse ? prev.id : null, rev: reuse ? prev.rev : null });
    } catch (e) {
      if (user() !== uid) return; // logged out or switched account while waiting
      if (e.code === "wp_auth") signOut(LOGGED_OUT);
      else if (e.code === "wp_no_profile") store.set({ needsProfile: true, pact: null, outbox: [] });
      else if (e.code === "network") setLink(false, false);
      else if (e.code === "busy") setLink(true, true);
      return;
    }
    if (user() !== uid) return;
    // A change was queued or saved while this answer was on its way, so it may
    // be older than what the screen shows. Ask again rather than step backwards.
    if (store.get().outbox !== outboxAtStart) {
      refreshAgain = true;
      return;
    }
    if (data.unchanged) {
      setLink(true, false);
      return;
    }
    const { unchanged, ...pact } = data;
    const notice = pactChangeNotice(store.get().pact, pact);
    store.set({ pact, online: true, trouble: false });
    if (notice) notify(notice);
    reportTimeZone(pact);
  }

  /**
   * Fetches the pact. A call made while a fetch is running joins it; a forced one
   * also makes it fetch once more afterwards, so its caller never gets an older answer.
   */
  function refresh({ force = false } = {}) {
    if (refreshRun) {
      if (force) refreshAgain = true;
      return refreshRun;
    }
    refreshRun = (async () => {
      let forceNext = force;
      do {
        refreshAgain = false;
        await refreshOnce(forceNext);
        forceNext = true;
      } while (refreshAgain);
    })().finally(() => { refreshRun = null; });
    return refreshRun;
  }

  function send(op) {
    if (op.type === "remove") return api.removeDrink(op.id);
    return api.logDrink({ id: op.id, ml: op.ml, at: op.at, day: op.day });
  }

  /**
   * Decides what a failed send means for the queue.
   * @returns {"wait" | "stop" | "drop"}
   */
  function afterFailure(error, op) {
    if (error.code === "network") {
      setLink(false, false);
      return "wait";
    }
    if (error.code === "wp_auth") {
      signOut(LOGGED_OUT);
      return "stop";
    }
    if (error.code === "wp_no_profile") {
      store.set({ needsProfile: true, pact: null, outbox: [] });
      return "stop";
    }
    if (error.code === "busy") {
      const tries = (busyTries.get(op.opId) || 0) + 1;
      busyTries.set(op.opId, tries);
      if (tries < MAX_BUSY_TRIES) {
        setLink(true, true);
        return "wait";
      }
    }
    notify(refusalText(error.code === "busy" ? "wp_invalid" : error.code));
    return "drop";
  }

  /** One pass over the queue, oldest first. Stops at the first failure worth retrying and keeps the rest. */
  async function flushOnce() {
    let settledAny = false;
    while (true) {
      const uid = user();
      const op = store.get().outbox[0];
      if (!uid || !op) break;
      let accepted = true;
      try {
        await send(op);
      } catch (e) {
        const verdict = afterFailure(e, op);
        if (verdict !== "drop") break;
        accepted = false;
      }
      if (user() !== uid) break;
      busyTries.delete(op.opId);
      const { outbox, pact } = store.get();
      // Fold an accepted change into the local copy so it doesn't flicker before the next fetch.
      const settled = accepted && pact
        ? { ...pact, entries: applyOutbox(pact.entries, [op], pact.me).map(({ pending, ...entry }) => entry) }
        : pact;
      store.set({ outbox: outbox.filter((o) => o.opId !== op.opId), pact: settled, online: true, trouble: false });
      settledAny = true;
    }
    if (settledAny) await refresh({ force: true });
    return settledAny;
  }

  /**
   * Sends queued changes. A call made while a flush is running joins it and makes it
   * take one more pass, so a change queued (or a connection regained) mid-flush is not missed.
   * @returns {Promise<boolean>} whether the pact was fetched again afterwards
   */
  function flush() {
    if (flushRun) {
      flushAgain = true;
      return flushRun;
    }
    flushRun = (async () => {
      let refreshed = false;
      do {
        flushAgain = false;
        refreshed = (await flushOnce()) || refreshed;
      } while (flushAgain);
      return refreshed;
    })().finally(() => { flushRun = null; });
    return flushRun;
  }

  async function tick() {
    lastTickAt = Date.now();
    if (!(await flush())) await refresh();
  }

  /** For focus and visibility events, which often fire together. */
  function tickIfDue() {
    if (!document.hidden && Date.now() - lastTickAt >= MIN_EVENT_GAP_MS) tick();
  }

  function enqueue(op) {
    store.set({ outbox: [...store.get().outbox, op] });
    flush();
  }

  /** @returns {boolean} whether the drink was accepted locally */
  function logDrink(ml) {
    const member = me();
    if (!user() || !member) return false;
    const day = zonedNow(new Date(), deviceTimeZone()).key;
    const { pact, outbox } = store.get();
    const todays = applyOutbox(pact.entries, outbox, member.id)
      .filter((e) => e.member_id === member.id && e.day === day);
    if (todays.length >= MAX_ENTRIES_PER_DAY) {
      notify(REFUSAL_TEXT.wp_limit);
      return false;
    }
    enqueue({
      opId: newId(), type: "log", id: newId(), ml: Math.round(ml),
      goalMl: member.goal_ml, at: new Date().toISOString(), day,
    });
    return true;
  }

  function removeDrink(drinkId) {
    if (!user()) return;
    enqueue({ opId: newId(), type: "remove", id: drinkId });
  }

  /**
   * Runs a change that needs the server now (it is not queued).
   * @returns {Promise<{ ok: true } | { ok: false, code: string, message: string }>}
   */
  async function direct(action) {
    const uid = user();
    if (!uid) return { ok: false, code: "wp_auth", message: LOGGED_OUT };
    try {
      await action();
    } catch (e) {
      if (e.code === "wp_auth" && user() === uid) signOut(LOGGED_OUT);
      return { ok: false, code: e.code, message: e.code === "wp_auth" ? LOGGED_OUT : refusalText(e.code) };
    }
    await refresh({ force: true });
    return { ok: true };
  }

  /** Like direct(), for actions with no form of their own: failure shows as a message. */
  async function directOrNotify(action) {
    const result = await direct(action);
    if (!result.ok) notify(result.message);
    return result.ok;
  }

  const saveProfile = ({ name, goalMl }) =>
    direct(() => api.updateMember({ name, goalMl, tz: deviceTimeZone() }));
  const sendNudge = (toMemberId) => directOrNotify(() => api.sendNudge(toMemberId));
  const clearNudge = () => directOrNotify(() => api.clearNudge());
  const removeMember = (memberId) => directOrNotify(() => api.removeMember(memberId));
  const leavePact = () => directOrNotify(() => api.leave());

  /** Gives a new account its name and goal, which also creates its own pact. */
  async function setUpProfile({ name, goalMl }) {
    const uid = user();
    if (!uid) return { ok: false, code: "wp_auth", message: LOGGED_OUT };
    try {
      await api.setup({ name, goalMl, tz: deviceTimeZone() });
    } catch (e) {
      if (e.code === "wp_auth" && user() === uid) signOut(LOGGED_OUT);
      return { ok: false, code: e.code, message: e.code === "wp_auth" ? LOGGED_OUT : refusalText(e.code) };
    }
    if (user() !== uid) return { ok: false, code: "wp_auth", message: LOGGED_OUT };
    store.set({ needsProfile: false });
    await refresh({ force: true });
    return { ok: true };
  }

  /**
   * Moves into a friend's pact using their invite. The invite is forgotten once it has
   * been used or has turned out to be dead; a failure worth retrying keeps it.
   */
  async function joinFriend(code) {
    const result = await direct(() => api.join(code));
    const settled = result.ok || ["wp_not_found", "wp_full", "wp_invalid"].includes(result.code);
    if (settled && store.get().pendingInvite === code) store.set({ pendingInvite: null });
    return result;
  }

  /** Start using a login on this device. A brand-new account goes straight to picking a name and goal. */
  function adopt(session, { isNew = false } = {}) {
    busyTries.clear();
    zonePushed = "";
    store.set({ session, pact: null, outbox: [], needsProfile: isNew, notice: null });
    return isNew ? Promise.resolve() : refresh({ force: true });
  }

  async function logOut() {
    const { session } = store.get();
    signOut(null);
    if (session) await auth.signOut(session.accessToken);
  }

  /** Deletes the account and its log on the server, then forgets the login here. */
  async function deleteAccount() {
    const uid = user();
    if (!uid) return { ok: false, code: "wp_auth", message: LOGGED_OUT };
    try {
      await api.deleteAccount();
    } catch (e) {
      // The login was over before the request got through, so nothing was deleted:
      // say so, and let them log in and try again.
      if (e.code === "wp_auth" && user() === uid) signOut(LOGGED_OUT);
      return { ok: false, code: e.code, message: e.code === "wp_auth" ? LOGGED_OUT : refusalText(e.code) };
    }
    if (user() === uid) signOut("Your account and log were deleted.");
    return { ok: true };
  }

  function start() {
    tick();
    timer = setInterval(() => { if (!document.hidden) tick(); }, POLL_MS);
    document.addEventListener("visibilitychange", tickIfDue);
    window.addEventListener("online", tick);
    window.addEventListener("focus", tickIfDue);
  }

  function stop() {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", tickIfDue);
    window.removeEventListener("online", tick);
    window.removeEventListener("focus", tickIfDue);
  }

  return Object.freeze({
    start, stop, refresh, flush, adopt, signOut, logOut, deleteAccount,
    setUpProfile, joinFriend, leavePact, removeMember,
    logDrink, removeDrink, saveProfile, sendNudge, clearNudge,
  });
}
