// Settings sheet: your name and goal, units, bottle size, and your account.
import { LIMITS, cleanName, fmtNumber } from "../logic.js";
import { field, h, readAmount, setAmount, sheet, switchAmountUnit, toast, twoTap } from "./dom.js";
import { goalHelper } from "./goal-helper.js";
import { openInstall } from "./install.js";

const APP_VERSION = "3.0.0";

/**
 * @param {{ store: object, sync: object, platform: object, installPrompt: () => any }} ctx
 */
export function openSettings(ctx) {
  const { store, sync, platform } = ctx;
  const state = store.get();
  if (!state.session) return;
  const me = state.pact ? state.pact.members.find((m) => m.id === state.pact.me) : null;
  let close = () => {};

  // ----- profile, bottle size and units -----
  const name = field({ id: "settings-name", label: "Your name", maxlength: LIMITS.nameMax, autocomplete: "given-name", value: me ? me.name : "" });
  const goal = field({ id: "settings-goal", label: "Daily goal", type: "number", inputmode: "decimal", step: "any", suffix: state.unit });
  const bottle = field({ id: "settings-bottle", label: "My bottle size", type: "number", inputmode: "decimal", step: "any", suffix: state.unit });
  if (me) setAmount(goal.input, me.goal_ml, state.unit);
  setAmount(bottle.input, state.bottleMl, state.unit);
  const error = h("p", { class: "error", role: "alert", hidden: true });
  const save = h("button", { type: "submit", class: "solid-btn", text: "Save" });
  const fail = (message) => { error.textContent = message; error.hidden = false; };
  const helper = goalHelper({
    unit: state.unit,
    onUse: (ml) => { setAmount(goal.input, ml, store.get().unit); goal.input.focus(); },
  });

  const unitButtons = ["ml", "oz"].map((u) => h("button", {
    type: "button", text: u, "aria-pressed": String(state.unit === u),
    onClick: () => {
      const from = store.get().unit;
      if (from === u) return;
      // Keep what was typed, shown in the new unit.
      [goal, bottle].forEach((f) => {
        switchAmountUnit(f.input, from, u);
        f.suffix.textContent = u;
      });
      helper.switchUnit(from, u);
      unitButtons.forEach((b) => b.setAttribute("aria-pressed", String(b.textContent === u)));
      store.set({ unit: u });
    },
  }));

  const profileForm = h("form", {
    class: "form", novalidate: true,
    onSubmit: async (evt) => {
      evt.preventDefault();
      const unit = store.get().unit;
      const cleanedName = cleanName(name.input.value);
      const parsedGoal = readAmount(goal.input, unit, LIMITS.goalMinMl, LIMITS.goalMaxMl);
      const parsedBottle = readAmount(bottle.input, unit, LIMITS.drinkMinMl, LIMITS.drinkMaxMl);
      if (!cleanedName) return fail("Enter your name so your friend knows it's you.");
      if (!parsedGoal.ok) return fail(`Pick a goal between ${fmtNumber(LIMITS.goalMinMl, unit)} and ${fmtNumber(LIMITS.goalMaxMl, unit)} ${unit}.`);
      if (!parsedBottle.ok) return fail(`Pick a bottle size between ${fmtNumber(LIMITS.drinkMinMl, unit)} and ${fmtNumber(LIMITS.drinkMaxMl, unit)} ${unit}.`);
      error.hidden = true;
      store.set({ bottleMl: parsedBottle.ml });

      const profileChanged = !me || cleanedName !== me.name || parsedGoal.ml !== me.goal_ml;
      if (profileChanged) {
        save.disabled = true;
        const result = await sync.saveProfile({ name: cleanedName, goalMl: parsedGoal.ml });
        save.disabled = false;
        // Shown here in the sheet: a message behind it could go unseen.
        if (!result.ok) return fail(result.message);
      }
      toast("Saved");
      close();
    },
  },
  name.wrap,
  h("div", { class: "goal-row" }, goal.wrap, h("div", { class: "units", role: "group", "aria-label": "Units" }, unitButtons)),
  helper.root,
  bottle.wrap,
  error,
  save);

  // ----- install -----
  const install = platform.isMobile && !platform.isStandalone && h("section", { class: "sheet-section" },
    h("h3", { text: "Install the app" }),
    h("p", { class: "hint", text: "Put Water Pact on your home screen: one tap to open, full screen." }),
    h("button", { type: "button", class: "ghost-btn", text: "Show me how", onClick: () => openInstall(ctx) }));

  // ----- account -----
  const deleteError = h("p", { class: "error", role: "alert", hidden: true });
  const deleteButton = twoTap(
    h("button", { type: "button", class: "text-btn is-danger", text: "Delete my account" }),
    "Tap again to delete your account and log for good",
    async () => {
      const result = await sync.deleteAccount();
      if (result.ok) return true;
      deleteError.textContent = result.message;
      deleteError.hidden = false;
      return false;
    });
  const account = h("section", { class: "sheet-section" },
    h("h3", { text: "Account" }),
    h("p", { class: "hint" }, "Logged in as ", h("strong", { text: state.session.email || "your account" }), ". Log in with the same details on another phone to see the same log."),
    h("button", { type: "button", class: "ghost-btn", text: "Log out", onClick: () => sync.logOut() }),
    deleteButton,
    deleteError);

  const opened = sheet({ title: "Settings", id: "settings-title" },
    profileForm, install, account,
    h("p", { class: "hint version", text: `Water Pact ${APP_VERSION}` }));
  close = opened.close;
}
