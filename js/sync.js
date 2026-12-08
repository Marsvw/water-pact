// Keeps this device and the shared database in step: fetches the pact,
// queues changes made offline, and sends them when a connection is back.
import { HISTORY_DAYS, RECENT_DAYS, deviceTimeZone, newId, shiftKey, zonedNow } from "./logic.js";
import { applyOutbox, pactChangeNotice } from "./model.js";
import { mergeOutbox, mergeSent } from "./store.js";

const POLL_MS = 20000;
const MIN_EVENT_GAP_MS = 3000;
const MAX_ENTRIES_PER_DAY = 60;
// How long one queued change may keep meeting a busy server before it is let go, so a
// change the server can never take does not block everything behind it for ever.
// Long enough that an outage, however many retries it takes, never costs a drink.
const MAX_BUSY_MS = 24 * 3600 * 1000;
const LOGGED_OUT = "Please log in again.";

const REFUSAL_TEXT = Object.freeze({
  wp_invalid: "That change couldn't be saved, so it was skipped.",
  wp_limit: "That's the most drinks one day can hold. Remove a few to add more.",
  wp_full: "That pact is full (8 people).",
  wp_not_found: "That invite doesn't work any more. Ask your friend for a new link.",
  wp_no_profile: "Your name and goal are gone. Set them up again.",
  busy: "The server is busy right now. Try again in a moment.",
  server: "Something went wrong on the server. Try again in a moment.",
  network: "You're offline. Try again when you're connected.",
});
export const refusalText = (code) => REFUSAL_TEXT[code] || REFUSAL_TEXT.server;

/**
 * @param {{ api: object, auth: object, store: object, notify: (message: string) => void, now?: () => number }} deps
 */
export function createSync({ api, auth, store, notify, now = Date.now }) {
  let timer = 0;
  let lastTickAt = 0;
  let refreshRun = null;     // the fetch in progress, if any
  let refreshAgain = false;  // a newer fetch was asked for while one was running
  let flushRun = null;       // the flush in progress, if any
  let flushAgain = false;    // something asked for a flush while one was running
  let zonePushed = "";       // member and time zone already reported this session
  const busySince = new Map(); // opId -> when the server first said it was too busy for it

  // Who is logged in. Compared by id, because the saved login is replaced every time it renews.
  const user = () => (store.get().session ? store.get().session.userId : null);
  const me = () => {
    const { pact } = store.get();
    return pact ? pact.members.find((m) => m.id === pact.me) || null : null;
  };

  /**
   * The state change that takes changes off the queue and remembers them as settled,
   * so another tab holding an older copy of the queue does not send them again.
   */
  function settledPatch(opIds) {
    const { outbox, sentOps } = store.get();
    const gone = new Set(opIds);
    const at = now();
    return {
      outbox: outbox.filter((o) => !gone.has(o.opId)),
      sentOps: mergeSent(opIds.map((id) => ({ id, at })), sentOps, at),
    };
  }
  const dropQueue = () => settledPatch(store.get().outbox.map((o) => o.opId));

  /** Records how the connection is doing, without waking listeners when nothing changed. */
  function setLink(online, trouble) {
    const state = store.get();
    if (state.online !== online || state.trouble !== trouble) store.set({ online, trouble });
  }

  /**
   * Forget the login on this device. The account and its log stay on the server.
   * Drinks not sent yet stay too, for when the same person logs in again.
   */
  function signOut(notice = null) {
    busySince.clear();
    store.set({ session: null, pact: null, needsProfile: false, notice });
  }

  /** A phone that travelled reports its new zone, so friends see the right "today" for it. */
  function reportTimeZone(pact) {
    const tz = deviceTimeZone();
    const mine = pact.members.find((m) => m.id === pact.me);
    const marker = `${pact.me}|${tz}`;
    if (!mine || mine.tz === tz || zonePushed === marker) return;
    zonePushed = marker; // once per session, so a refusal cannot loop
    api.updateMember({ name: mine.name, goalMl: mine.goal_ml, tz, day: zonedNow(new Date(), tz).key })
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
      else if (e.code === "wp_no_profile") store.set({ needsProfile: true, pact: null, ...dropQueue() });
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
      store.set({ needsProfile: true, pact: null, ...dropQueue() });
      return "stop";
    }
    if (error.code === "busy") {
      if (!busySince.has(op.opId)) busySince.set(op.opId, now());
      if (now() - busySince.get(op.opId) < MAX_BUSY_MS) {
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
      if (!uid || !op || store.get().outboxOwner !== uid) break;
      let accepted = true;
      try {
        const answer = await send(op);
        // The server had this drink as taken back already, so it is not shown again.
        if (answer && answer.removed === true) accepted = false;
      } catch (e) {
        if (user() !== uid) break; // an answer about a login that is gone says nothing about this one
        const verdict = afterFailure(e, op);
        if (verdict !== "drop") break;
        accepted = false;
      }
      if (user() !== uid) {
        // Logged out or switched while this was on its way. The server has it, so it is
        // not waiting any more, and the same person's next login must not send it again.
        if (accepted && store.get().outboxOwner === uid) store.set(settledPatch([op.opId]));
        break;
      }
      busySince.delete(op.opId);
      const { pact } = store.get();
      // Fold an accepted change into the local copy so it doesn't flicker before the next fetch.
      const settled = accepted && pact
        ? { ...pact, entries: applyOutbox(pact.entries, [op], pact.me).map(({ pending, ...entry }) => entry) }
        : pact;
      store.set({ ...settledPatch([op.opId]), pact: settled, online: true, trouble: false });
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
    store.set({ outbox: [...store.get().outbox, op], outboxOwner: user() });
    flush();
  }

  /** @returns {string | null} the new drink's id, so it can be undone, or null when it was not taken */
  function logDrink(ml) {
    const member = me();
    if (!user() || !member) return null;
    const day = zonedNow(new Date(), deviceTimeZone()).key;
    const { pact, outbox } = store.get();
    const todays = applyOutbox(pact.entries, outbox, member.id)
      .filter((e) => e.member_id === member.id && e.day === day);
    if (todays.length >= MAX_ENTRIES_PER_DAY) {
      notify(REFUSAL_TEXT.wp_limit);
      return null;
    }
    const id = newId();
    enqueue({
      opId: newId(), type: "log", id, ml: Math.round(ml),
      goalMl: member.goal_ml, at: new Date().toISOString(), day,
    });
    return id;
  }

  /** @returns {boolean} whether the removal was queued (nobody logged in: it was not) */
  function removeDrink(drinkId) {
    if (!user()) return false;
    enqueue({ opId: newId(), type: "remove", id: drinkId });
    return true;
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
      // The account was deleted on another phone meanwhile: back to the set-up screen.
      if (e.code === "wp_no_profile" && user() === uid) store.set({ needsProfile: true, pact: null, ...dropQueue() });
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
    direct(() => {
      const tz = deviceTimeZone();
      return api.updateMember({ name, goalMl, tz, day: zonedNow(new Date(), tz).key });
    });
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

  /**
   * Start using a login on this device. A brand-new account goes straight to picking a name
   * and goal. Drinks left waiting by the same person are sent; anyone else's are dropped.
   */
  function adopt(session, { isNew = false } = {}) {
    busySince.clear();
    zonePushed = "";
    const mine = store.get().outboxOwner === session.userId;
    store.set({
      session, pact: null, needsProfile: isNew, notice: null,
      outbox: mine ? store.get().outbox : [], outboxOwner: session.userId,
    });
    if (isNew) return Promise.resolve();
    if (!mine || !store.get().outbox.length) return refresh({ force: true });
    return flush().then((fetched) => (fetched ? undefined : refresh({ force: true })));
  }

  /**
   * The queue after hearing what another tab saved. The same person's queues are merged;
   * otherwise the other tab's wins, as it holds the newer login.
   */
  function followQueue(saved) {
    const local = store.get();
    const savedSent = Array.isArray(saved.sentOps) ? saved.sentOps : [];
    const mine = saved.outboxOwner === local.outboxOwner ? local.outbox : [];
    // Everything either tab settled, before the list is cut, decides what stays queued.
    const settled = new Set([...savedSent, ...local.sentOps].map((e) => e.id));
    const outbox = mergeOutbox(saved.outbox, mine, settled);
    return { outbox, outboxOwner: saved.outboxOwner, sentOps: mergeSent(savedSent, local.sentOps, now()) };
  }

  /** Applies only what differs, so two tabs settle instead of answering each other for ever. */
  function setQueue(next) {
    const held = store.get();
    const same = held.outboxOwner === next.outboxOwner
      && JSON.stringify(held.outbox) === JSON.stringify(next.outbox)
      && JSON.stringify(held.sentOps) === JSON.stringify(next.sentOps);
    if (!same) store.set(next);
    return !same;
  }

  /**
   * Another tab of the app saved a change. Follow it: the same login, and the two tabs'
   * queues joined, so neither overwrites the other's waiting drinks.
   * @param {{ session: object|null, outbox: object[], outboxOwner: string|null, sentOps?: string[], pact?: object|null }} saved
   */
  function takeSaved(saved) {
    const current = store.get().session;
    const next = saved.session;
    const queueChanged = setQueue(followQueue(saved));
    if (!next) {
      if (current) signOut(null);
      return;
    }
    if (!current || next.userId !== current.userId) {
      adopt(next);
      return;
    }
    if (next.refreshToken !== current.refreshToken) store.set({ session: next });
    // The other tab has a pact, so the name and goal were picked there.
    if (store.get().needsProfile && saved.pact) {
      store.set({ needsProfile: false });
      refresh({ force: true });
    }
    if (queueChanged) flush();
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
    if (user() === uid) {
      signOut("Your account and log were deleted.");
      store.set({ outbox: [], outboxOwner: null });
    }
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
    start, stop, refresh, flush, adopt, takeSaved, signOut, logOut, deleteAccount,
    setUpProfile, joinFriend, leavePact, removeMember,
    logDrink, removeDrink, saveProfile, sendNudge, clearNudge,
  });
}
