// Everything before the main screen: welcome, creating an account, logging in,
// and picking a name and goal the first time.
import { authText, cleanEmail, passwordOk, PASSWORD_MIN } from "../auth.js";
import { LIMITS, ML_PER_OZ, cleanName, fmtNumber } from "../logic.js";
import { listNames } from "../model.js";
import { field, h, passwordField, readAmount, setAmount, switchAmountUnit, toast } from "./dom.js";
import { goalHelper } from "./goal-helper.js";
import { brandMark, openInstall } from "./install.js";

const DEFAULT_GOAL_ML = Object.freeze({ ml: 2000, oz: Math.round(64 * ML_PER_OZ) });

/**
 * @param {HTMLElement} root
 * @param {{ api: object, auth: object, store: object, sync: object, platform: object, installPrompt: () => any }} ctx
 */
export function createAccount(root, ctx) {
  const { api, auth, store, sync, platform } = ctx;
  let view = "welcome";     // welcome | signup | login (the profile step is chosen by the state)
  let invite = null;        // { code, names } once the invite's owner is known; { code, dead: true } if it is gone
  let lookedUp = null;
  let mountedKey = "";
  let destroyed = false;

  const go = (next) => { view = next; mount(); };
  const inviters = () => (invite && invite.names && invite.names.length ? listNames(invite.names) : null);

  /** @param {{ existing?: boolean }} [options] existing: shown to someone logging in to an account they already have */
  function inviteBanner({ existing = wantedView() === "login" } = {}) {
    if (!invite) return null;
    if (invite.dead) {
      return h("p", { class: "callout is-quiet", text: "That invite doesn't work any more. You can still start, and add your friend after." });
    }
    const who = inviters();
    const then = existing
      ? " invited you. Log in and you'll be asked whether to join."
      : ` invited you. You'll join ${invite.names.length > 1 ? "them" : "their pact"} as soon as you're set up.`;
    return who && h("p", { class: "callout" }, h("strong", { text: who }), then);
  }

  function welcomeView() {
    const canInstall = platform.isMobile && !platform.isStandalone;
    return h("main", { class: "auth" },
      brandMark(),
      h("div", { class: "auth-hero" },
        h("h1", {}, "Drink enough water, ", h("em", { text: "together." })),
        h("p", { class: "lede", text: "You each log your water. You both see how the other is doing, and nudge when someone falls behind." })),
      inviteBanner(),
      store.get().notice && h("p", { class: "callout is-quiet", role: "status", text: store.get().notice }),
      h("div", { class: "stack" },
        h("button", { type: "button", class: "solid-btn", text: "Create account", onClick: () => go("signup") }),
        h("button", { type: "button", class: "ghost-btn", text: "Log in", onClick: () => go("login") })),
      canInstall && h("button", { type: "button", class: "text-btn", text: "Install as an app", onClick: () => openInstall(ctx) }));
  }

  /** The email and password form, shared by signing up and logging in. */
  function credentialsView({ isSignup }) {
    const email = field({ id: "account-email", label: "Email", type: "email", inputmode: "email", autocomplete: "email", autocapitalize: "none", spellcheck: "false", maxlength: 254 });
    const password = passwordField({ id: "account-password", label: "Password", autocomplete: isSignup ? "new-password" : "current-password" });
    const error = h("p", { class: "error", role: "alert", hidden: true });
    const submit = h("button", { type: "submit", class: "solid-btn", text: isSignup ? "Create account" : "Log in" });
    const fail = (message) => { error.textContent = message; error.hidden = false; };

    async function onSubmit(evt) {
      evt.preventDefault();
      const address = cleanEmail(email.input.value);
      if (!address) return fail("Enter your email address.");
      if (isSignup && !passwordOk(password.input.value)) return fail(`Pick a password with at least ${PASSWORD_MIN} characters.`);
      if (!password.input.value) return fail("Enter your password.");
      error.hidden = true;
      submit.disabled = true;
      try {
        const credentials = { email: address, password: password.input.value };
        const session = await (isSignup ? auth.signUp(credentials) : auth.signIn(credentials));
        await sync.adopt(session, { isNew: isSignup });
      } catch (e) {
        fail(authText(e.code));
        submit.disabled = false;
      }
    }

    return h("main", { class: "auth" },
      h("button", { type: "button", class: "back-btn", text: "Back", onClick: () => go("welcome") }),
      h("div", { class: "auth-hero" },
        h("h1", { text: isSignup ? "Create your account" : "Welcome back" }),
        h("p", { class: "lede", text: isSignup
          ? "Your log is saved to your account, so it follows you to any phone."
          : "Log in to pick up your log where you left it." })),
      inviteBanner(),
      h("form", { class: "form", novalidate: true, onSubmit },
        email.wrap,
        password.wrap,
        isSignup && h("p", { class: "hint", text: `At least ${PASSWORD_MIN} characters. Keep it somewhere safe: it can't be reset by email yet.` }),
        error,
        submit),
      h("button", {
        type: "button", class: "text-btn",
        text: isSignup ? "Already have an account? Log in" : "New here? Create an account",
        onClick: () => go(isSignup ? "login" : "signup"),
      }));
  }

  function explainFailedJoin(joined) {
    if (joined.ok) return;
    const gone = joined.code === "wp_auth" || joined.code === "wp_not_found";
    toast(gone ? joined.message : `${joined.message} You can add your friend from the main screen.`);
  }

  /** Name and daily goal: the last step of signing up. */
  function profileView() {
    const unit = store.get().unit;
    const who = inviters();
    const name = field({ id: "profile-name", label: "Your name", maxlength: LIMITS.nameMax, autocomplete: "given-name", placeholder: "What your friend calls you" });
    const goal = field({ id: "profile-goal", label: "Daily goal", type: "number", inputmode: "decimal", step: "any", suffix: unit });
    setAmount(goal.input, DEFAULT_GOAL_ML[unit], unit);
    const error = h("p", { class: "error", role: "alert", hidden: true });
    const submit = h("button", { type: "submit", class: "solid-btn", text: who ? `Join ${who}` : "Start tracking" });
    const fail = (message) => { error.textContent = message; error.hidden = false; };
    const helper = goalHelper({
      unit,
      onUse: (ml) => { setAmount(goal.input, ml, store.get().unit); goal.input.focus(); },
    });
    const unitButtons = ["ml", "oz"].map((u) => h("button", {
      type: "button", text: u, "aria-pressed": String(unit === u),
      onClick: () => {
        const from = store.get().unit;
        if (from === u) return;
        store.set({ unit: u });
        unitButtons.forEach((b) => b.setAttribute("aria-pressed", String(b.textContent === u)));
        switchAmountUnit(goal.input, from, u);
        goal.suffix.textContent = u;
        helper.switchUnit(from, u);
      },
    }));

    async function onSubmit(evt) {
      evt.preventDefault();
      const currentUnit = store.get().unit;
      const cleanedName = cleanName(name.input.value);
      const parsedGoal = readAmount(goal.input, currentUnit, LIMITS.goalMinMl, LIMITS.goalMaxMl);
      if (!cleanedName) return fail("Enter your name so your friend knows it's you.");
      if (!parsedGoal.ok) return fail(`Pick a goal between ${fmtNumber(LIMITS.goalMinMl, currentUnit)} and ${fmtNumber(LIMITS.goalMaxMl, currentUnit)} ${currentUnit}.`);
      error.hidden = true;
      submit.disabled = true;
      // They arrived through a friend's invite and saw who it is from, so put them together.
      // An invite that could not be looked up is asked about on the main screen instead.
      const code = store.get().pendingInvite;
      const autoJoin = Boolean(code && invite && !invite.dead && invite.code === code);
      store.set({ joiningInvite: autoJoin }); // keeps the main screen from asking about it too
      try {
        const result = await sync.setUpProfile({ name: cleanedName, goalMl: parsedGoal.ml });
        if (!result.ok) {
          fail(result.message);
          submit.disabled = false;
          return;
        }
        if (autoJoin) explainFailedJoin(await sync.joinFriend(code));
      } finally {
        store.set({ joiningInvite: false });
      }
    }

    return h("main", { class: "auth" },
      brandMark(),
      h("div", { class: "auth-hero" },
        h("h1", { text: "About you" }),
        h("p", { class: "lede", text: "Your friend sees your name next to your glass." })),
      inviteBanner(),
      h("form", { class: "form", novalidate: true, onSubmit },
        name.wrap,
        h("div", { class: "goal-row" }, goal.wrap, h("div", { class: "units", role: "group", "aria-label": "Units" }, unitButtons)),
        helper.root,
        error,
        submit),
      h("button", { type: "button", class: "text-btn", text: "Use a different account", onClick: () => sync.logOut() }));
  }

  async function lookUpInvite(code) {
    let next;
    try {
      next = { code, names: (await api.peekInvite(code)).names };
    } catch (e) {
      if (e.code !== "wp_not_found") return; // offline or busy: the main screen asks about it after sign-up
      next = { code, dead: true };
    }
    if (destroyed || store.get().pendingInvite !== code) return;
    invite = next;
    if (next.dead) store.set({ pendingInvite: null });
    // The banner sits above the forms and nothing typed is rebuilt: only it is swapped in.
    const banner = inviteBanner();
    const slot = root.querySelector(".callout:not([role])");
    const hero = root.querySelector(".auth-hero");
    if (slot) slot.replaceWith(...(banner ? [banner] : []));
    else if (banner && hero) hero.after(banner);
    const submit = root.querySelector("#profile-name") && root.querySelector("form .solid-btn");
    if (submit && inviters()) submit.textContent = `Join ${inviters()}`;
  }

  const wantedView = () => {
    const state = store.get();
    return state.session && state.needsProfile ? "profile" : view;
  };

  function mount() {
    if (destroyed) return;
    const wanted = wantedView();
    const node = wanted === "profile" ? profileView()
      : wanted === "signup" ? credentialsView({ isSignup: true })
      : wanted === "login" ? credentialsView({ isSignup: false })
      : welcomeView();
    root.replaceChildren(node);
    mountedKey = wanted;
    window.scrollTo(0, 0);
  }

  function update() {
    const code = store.get().pendingInvite;
    if (code !== lookedUp) {
      lookedUp = code;
      if (code) lookUpInvite(code);
      else if (invite && !invite.dead) invite = null;
    }
    // Forms hold what the person typed, so only rebuild when the screen itself changes.
    if (wantedView() !== mountedKey) mount();
  }

  update();
  return Object.freeze({ name: "account", update, destroy() { destroyed = true; } });
}
