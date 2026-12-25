// Entry point: wires storage, accounts, the database client and the screens together.
import { CONFIG } from "../config.js";
import { createApi } from "./api.js";
import { createAuth } from "./auth.js";
import { parseJoinHash } from "./logic.js";
import { STORAGE_KEY_NAME, createStore, loadSaved, persist, persistedChanged } from "./store.js";
import { createSync } from "./sync.js";
import { createAccount } from "./ui/account.js";
import { detectPlatform, h, toast } from "./ui/dom.js";
import { createHome } from "./ui/home.js";
import { brandMark } from "./ui/install.js";
import { isMidTask, keepUpToDate } from "./updates.js";

const root = document.getElementById("app");
const platform = detectPlatform();
// The last invite that was joined or turned down on this device. An installed iPhone app
// reopens at the invite link it was added from, and must not ask about it every time.
const HANDLED_INVITE_KEY = "waterpact.handledInvite";

// iPhones launch a home-screen app at the address it was added from, which is how an
// invite survives installation. A manifest would override that address, so it is left out there.
if (!platform.isIOS) {
  document.head.append(h("link", { rel: "manifest", href: "manifest.webmanifest" }));
}

function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  const local = ["localhost", "127.0.0.1"].includes(location.hostname);
  // Local development skips the offline cache unless asked for with ?sw.
  if (local && !new URLSearchParams(location.search).has("sw")) return;
  keepUpToDate({
    workers: navigator.serviceWorker, page: document,
    reload: () => location.reload(), isBusy: () => isMidTask(document),
  });
}

function showSetupNeeded() {
  root.replaceChildren(h("main", { class: "auth" },
    brandMark(),
    h("div", { class: "auth-hero" },
      h("h1", { text: "Almost there" }),
      h("p", { class: "lede", text: "This copy of Water Pact isn't connected to its database yet. Add the project URL and publishable key to config.js, then reload." }))));
}

function readHandledInvite() {
  try {
    return localStorage.getItem(HANDLED_INVITE_KEY);
  } catch {
    return null;
  }
}

function rememberHandledInvite(code) {
  try {
    localStorage.setItem(HANDLED_INVITE_KEY, code);
  } catch {
    // Storage is blocked: the worst case is being asked about the same invite again.
  }
}

function start() {
  if (!CONFIG.supabaseUrl || !CONFIG.supabaseKey) {
    showSetupNeeded();
    return;
  }
  // Only a connected copy is worth keeping offline; caching an unconnected one would
  // leave phones stuck on the setup screen after the database details are added.
  registerServiceWorker();

  const store = createStore(loadSaved());
  let storageWarned = false;
  store.subscribe((state, prev) => {
    if (!persistedChanged(state, prev) || persist(state, localStorage, prev) || storageWarned) return;
    storageWarned = true;
    toast("This browser is blocking storage, so you'll need to log in again next time.");
  });

  const auth = createAuth({ url: CONFIG.supabaseUrl, key: CONFIG.supabaseKey });
  const api = createApi({
    url: CONFIG.supabaseUrl, key: CONFIG.supabaseKey, auth,
    getSession: () => store.get().session,
    setSession: (session) => store.set({ session }),
  });
  const sync = createSync({ api, auth, store, notify: toast });

  let installPrompt = null;
  const ctx = Object.freeze({
    api, auth, store, sync, platform,
    installPrompt: () => installPrompt,
    // Chrome's install question can be asked only once.
    usedInstallPrompt: () => { installPrompt = null; },
    inviteUrl: (code) => `${location.origin}${location.pathname}#join=${code}`,
  });

  /**
   * An invite link in the address is kept until it has been acted on.
   * At startup, an invite already dealt with is skipped: phones reopen the app at the
   * address it was last on. A link tapped while the app is open always counts.
   */
  function noteInviteInAddress({ atStartup = false } = {}) {
    const code = parseJoinHash(location.hash);
    if (!code || code === store.get().pendingInvite) return;
    if (atStartup && code === readHandledInvite()) return;
    store.set({ pendingInvite: code });
  }

  let screen = null;
  function route() {
    const state = store.get();
    const wanted = state.session && !state.needsProfile ? "home" : "account";
    if (!screen || screen.name !== wanted) {
      if (screen) screen.destroy();
      screen = wanted === "home" ? createHome(root, ctx) : createAccount(root, ctx);
      window.scrollTo(0, 0);
      return;
    }
    screen.update();
  }

  // Once an invite is used or turned down, remember it and take it out of the address.
  store.subscribe((state, prev) => {
    if (!prev.pendingInvite || state.pendingInvite) return;
    rememberHandledInvite(prev.pendingInvite);
    if (parseJoinHash(location.hash) === prev.pendingInvite) {
      history.replaceState(null, "", location.pathname + location.search);
    }
  });
  store.subscribe(route);

  // Another tab (or the installed app) logged in or out, renewed the login, or queued a drink.
  window.addEventListener("storage", (evt) => {
    if (evt.key !== STORAGE_KEY_NAME) return;
    const before = store.get().session;
    sync.takeSaved(loadSaved());
    const after = store.get().session;
    if (before && after && before.userId !== after.userId) toast("You logged in to another account in a different tab.");
  });
  window.addEventListener("hashchange", () => noteInviteInAddress());
  // Coming back to the app: show the right date and pace at once, not at the next minute tick.
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) route();
  });
  window.addEventListener("beforeinstallprompt", (evt) => {
    evt.preventDefault();
    installPrompt = evt;
    route();
  });
  window.addEventListener("appinstalled", () => {
    installPrompt = null;
    route();
  });

  noteInviteInAddress({ atStartup: true });
  route();
  sync.start();
}

start();
