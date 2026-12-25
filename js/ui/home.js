// The main screen: everyone's glass, adding water, today's log and the last few days.
// Nothing above the add buttons changes height while the screen is open, so a tap
// never lands on a button that moved under the finger.
import { LIMITS, ML_PER_OZ, deviceTimeZone, fmtAmount, fmtNumber, fmtRange, fmtTotal, parseAmount } from "../logic.js";
import { buildModel, statusLabel } from "../model.js";
import { avatar, buzz, clearToast, closeSheets, countTo, field, fmtTime, h, svg, toast } from "./dom.js";
import { renderFeed, streakText } from "./history.js";
import { openInstall } from "./install.js";
import { openPact, promptInvite, shareInvite } from "./pact.js";
import { HOME_DAYS, openPastDays, pastChart, readHistory } from "./past-days.js";
import { openSettings } from "./settings.js";
import { createVessel } from "./vessel.js";

const NUDGE_TTL_MS = 18 * 3600 * 1000;
const CLOCK_MS = 60 * 1000;
const RENDER_FALLBACK_MS = 250;
// After the glasses gain or lose a row, the add buttons move: taps are ignored this long,
// so a tap meant for something else cannot land on them and log a drink.
const LAYOUT_SETTLE_MS = 700;
// A goal reached this soon after adding a drink was reached by that drink.
const JUST_ADDED_MS = 1500;

const icon = (d) => svg("svg", { class: "icon", viewBox: "0 0 24 24", "aria-hidden": "true" }, [svg("path", { d })]);
const chevronIcon = () => icon("M9 6l6 6-6 6");
const plusIcon = () => icon("M12 5v14M5 12h14");

/** "You & Sam", "You, Sam & Alex", "You & 3 friends": the pact in a few words. */
function pactTitle(people) {
  const others = people.filter((p) => !p.isMe).map((p) => p.name);
  const amp = () => h("em", { text: "&" });
  if (others.length === 0) return ["Your water"];
  if (others.length === 1) return ["You ", amp(), ` ${others[0]}`];
  if (others.length === 2) return [`You, ${others[0]} `, amp(), ` ${others[1]}`];
  return ["You ", amp(), ` ${others.length} friends`];
}

function presetSizes(unit, bottleMl) {
  const sizes = unit === "oz"
    ? [{ label: "Cup", ml: 8 * ML_PER_OZ }, { label: "Bottle", ml: 16.9 * ML_PER_OZ }]
    : [{ label: "Glass", ml: 250 }, { label: "Bottle", ml: 500 }];
  return [...sizes, { label: "My bottle", ml: bottleMl }];
}

/** One person's glass. Every line keeps its height, whatever it says. */
function createCard() {
  const vessel = createVessel();
  const parts = {
    vessel,
    name: h("h3", { class: "glass-name" }),
    pill: h("span", { class: "pill" }),
    num: h("span", { class: "num" }),
    of: h("p", { class: "of" }),
    actions: h("div", { class: "glass-actions" }),
    actionKey: "",
    total: null,
  };
  parts.el = h("article", { class: "glass-card" },
    parts.name, parts.pill,
    h("div", { class: "vessel-wrap" }, vessel.root),
    h("p", { class: "reading" }, parts.num), parts.of, parts.actions);
  return parts;
}

function setActions(card, key, build) {
  if (card.actionKey === key) return;
  card.actionKey = key;
  card.actions.replaceChildren(...build());
}

/**
 * @param {HTMLElement} root
 * @param {{ api: object, store: object, sync: object, platform: object, inviteUrl: (code: string) => string, installPrompt: () => any }} ctx
 */
export function createHome(root, ctx) {
  const { store, sync, platform } = ctx;
  const cards = new Map();      // member id -> card parts
  const metBefore = new Map();  // member id -> whether their goal was met at the last draw
  let titleKey = "";
  let glassRows = 0;
  let addedAt = 0;
  let settleTimer = 0;
  let presetKey = "";
  let feedKey = "";
  let pastKey = "";
  let promptedFor = null;       // the invite already asked about this session
  let queued = false;
  let destroyed = false;

  // ----- skeleton (built once, then updated in place) -----
  const dateLabel = h("p", { class: "eyebrow" });
  const titleText = h("span", { class: "pact-names", text: "Water Pact" });
  const titleButton = h("button", { type: "button", class: "pact-title", onClick: () => openPact(ctx) }, titleText, chevronIcon());
  const meButton = h("button", { type: "button", class: "avatar-btn", "aria-label": "Settings", onClick: () => openSettings(ctx) });
  const syncNote = h("p", { class: "sync-note", role: "status", hidden: true });
  const nudgeText = h("p");
  const nudgeBanner = h("div", { class: "banner", hidden: true }, nudgeText,
    h("button", { type: "button", class: "chip-btn", text: "Got it", onClick: () => sync.clearNudge() }));
  const glasses = h("section", { class: "glasses", "aria-label": "Today's progress" });
  const spoken = h("p", { class: "sr-only", role: "status" });

  const presets = h("div", { class: "presets" });
  const custom = field({ id: "custom-amount", label: "Another amount", type: "number", inputmode: "decimal", step: "any", suffix: "ml" });
  const customError = h("p", { class: "error", role: "alert", hidden: true });
  const customForm = h("form", { id: "custom-form", class: "custom-form", novalidate: true, hidden: true, onSubmit: submitCustom },
    h("div", { class: "row" }, custom.wrap, h("button", { type: "submit", class: "solid-btn", text: "Add" })),
    customError);
  const moreBtn = h("button", {
    type: "button", class: "preset is-more", "aria-label": "Another amount", "aria-expanded": "false", "aria-controls": "custom-form",
    onClick: () => {
      customForm.hidden = !customForm.hidden;
      moreBtn.setAttribute("aria-expanded", String(!customForm.hidden));
      if (!customForm.hidden) custom.input.focus();
    },
  }, plusIcon());

  const inviteLink = h("input", { class: "link-out", type: "text", readOnly: true, hidden: true, "aria-label": "Invite link" });
  const inviteCard = h("article", { class: "glass-card is-invite", "aria-labelledby": "invite-title" },
    h("h3", { id: "invite-title", text: "Add your friend" }),
    h("p", { text: "Send your link. Their glass shows up here." }),
    h("button", {
      type: "button", class: "solid-btn is-small", text: "Share invite",
      onClick: async () => {
        const url = await shareInvite(ctx);
        if (!url) return;
        inviteLink.value = url;
        inviteLink.hidden = false;
        inviteLink.select();
        toast("Copy the link and send it");
      },
    }),
    inviteLink,
    h("button", { type: "button", class: "text-btn", text: "Have their code?", onClick: () => openPact(ctx) }));
  const loadingCards = [0, 1].map(() => h("article", { class: "glass-card is-loading", "aria-hidden": "true" }));

  const feedList = h("ol", { class: "feed" });
  const feedEmpty = h("p", { class: "empty", text: "Nothing logged yet today." });
  const streakLine = h("p", { class: "streak-line" });
  const pastSum = h("p", { class: "past-line" });
  const pastWrap = h("div");
  const pastBlock = h("section", { class: "block", "aria-labelledby": "past-home-title", hidden: true },
    h("h2", { id: "past-home-title", text: `Last ${HOME_DAYS} days` }),
    h("div", { class: "past-card" }, pastSum, pastWrap,
      h("p", { class: "hint", text: "Faded bars are days that ended below the goal." }),
      h("button", { type: "button", class: "ghost-btn is-small", text: "See past days", onClick: () => openPastDays(ctx) })));
  const installLink = h("button", { type: "button", class: "text-btn", text: "Install the app", hidden: true, onClick: () => openInstall(ctx) });

  const addSection = h("section", { class: "add", "aria-label": "Add water" }, presets, customForm);

  root.replaceChildren(h("main", { class: "home" },
    h("header", { class: "top" },
      h("div", { class: "top-text" }, dateLabel, h("h1", {}, titleButton)),
      meButton),
    glasses,
    spoken,
    addSection,
    syncNote,
    nudgeBanner,
    h("section", { class: "block", "aria-labelledby": "feed-title" },
      h("h2", { id: "feed-title", text: "Today" }), feedList, feedEmpty, streakLine),
    pastBlock,
    installLink));

  // ----- actions -----
  function currentModel() {
    const state = store.get();
    return buildModel({
      pact: state.pact, outbox: state.outbox, memberId: state.pact ? state.pact.me : null,
      now: new Date(), deviceTz: deviceTimeZone(),
    });
  }

  function removeDrink(id, amount) {
    if (!sync.removeDrink(id)) return;
    spoken.textContent = `Removed ${amount}`;
    toast(`Removed ${amount}`);
  }

  /** Logs a drink and says so, with a way to take it straight back. */
  function addDrink(ml) {
    const id = sync.logDrink(ml);
    if (!id) return;
    buzz();
    const amount = fmtAmount(ml, store.get().unit);
    spoken.textContent = `Added ${amount}`;
    addedAt = Date.now();
    toast(`Added ${amount}`, { label: "Undo", run: () => removeDrink(id, amount) });
  }

  function submitCustom(evt) {
    evt.preventDefault();
    const { unit } = store.get();
    const parsed = parseAmount(custom.input.value, unit, LIMITS.drinkMinMl, LIMITS.drinkMaxMl);
    if (!parsed.ok) {
      customError.textContent = `Enter an amount between ${fmtRange(LIMITS.drinkMinMl, LIMITS.drinkMaxMl, unit)}.`;
      customError.hidden = false;
      return;
    }
    customError.hidden = true;
    custom.input.value = "";
    addDrink(parsed.ml);
  }

  // ----- drawing -----
  function nudgeAction(card, person, me) {
    const nudgedByMe = Boolean(me && person.nudgedBy === me.id && person.nudgedAt);
    const key = person.status.kind === "done" ? "none" : nudgedByMe ? `nudged-${person.nudgedAt}` : "nudge";
    setActions(card, key, () => {
      if (key === "none") return [];
      return [h("button", {
        type: "button", class: "chip-btn", disabled: nudgedByMe,
        text: nudgedByMe ? `Nudged ${fmtTime(person.nudgedAt)}` : "Nudge",
        "aria-label": nudgedByMe ? `You nudged ${person.name} at ${fmtTime(person.nudgedAt)}` : `Nudge ${person.name}`,
        onClick: async (evt) => {
          const button = evt.currentTarget;
          button.disabled = true;
          if (await sync.sendNudge(person.id)) toast(`Nudged ${person.name}`);
          else button.disabled = false; // let them try again
        },
      })];
    });
  }

  function paintPerson(card, person, me, unit) {
    card.el.classList.toggle("is-me", person.isMe);
    card.el.classList.toggle("is-friend", !person.isMe);
    card.name.textContent = person.isMe ? "You" : person.name;
    card.pill.dataset.kind = person.status.kind;
    card.pill.textContent = statusLabel(person.status, unit);
    countTo(card.num, person.totalMl, (value) => fmtNumber(value, unit));
    card.of.textContent = `of ${fmtAmount(person.goalMl, unit)}`;
    card.vessel.paint({
      totalMl: person.totalMl, goalMl: person.goalMl, expectedMl: person.expectedMl,
      showPace: person.status.kind !== "done",
    });
    if (card.total !== null && person.totalMl > card.total) card.vessel.slosh();
    card.total = person.totalMl;
    if (person.isMe) setActions(card, "none", () => []);
    else nudgeAction(card, person, me);
  }

  function renderGlasses(model, unit) {
    if (!model.ready) {
      if (glasses.firstChild !== loadingCards[0]) glasses.replaceChildren(...loadingCards);
      glassRows = 1;
      return;
    }
    loadingCards.forEach((el) => el.remove());
    const me = model.people.find((p) => p.isMe) || null;
    const wanted = new Set(model.people.map((p) => p.id));
    [...cards.keys()].filter((id) => !wanted.has(id)).forEach((id) => { cards.get(id).el.remove(); cards.delete(id); });

    model.people.forEach((person, i) => {
      if (!cards.has(person.id)) cards.set(person.id, createCard());
      const card = cards.get(person.id);
      if (glasses.children[i] !== card.el) glasses.insertBefore(card.el, glasses.children[i] || null);
      paintPerson(card, person, me, unit);
    });
    const alone = model.people.length < 2;
    if (alone && inviteCard.parentNode !== glasses) glasses.append(inviteCard);
    if (!alone) inviteCard.remove();
    holdAddWhileMoving(Math.ceil(glasses.children.length / 2));
  }

  function holdAddWhileMoving(rows) {
    const moved = glassRows !== 0 && rows !== glassRows;
    glassRows = rows;
    if (!moved) return;
    // Taps only: someone typing an amount keeps their keyboard and what they typed.
    addSection.classList.add("is-settling");
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => addSection.classList.remove("is-settling"), LAYOUT_SETTLE_MS);
  }

  /** A word when someone reaches their goal while the app is open. */
  function celebrate(model) {
    model.people.forEach((p) => {
      const met = p.status.kind === "done";
      const before = metBefore.get(p.id);
      metBefore.set(p.id, met);
      if (before !== false || !met) return; // only a change seen while the app is open
      if (p.isMe) buzz(30);
      // The drink just added reached the goal: its Undo stays beside the news.
      const byThatDrink = p.isMe && Date.now() - addedAt < JUST_ADDED_MS;
      toast(p.isMe ? "Goal hit. Nice work." : `${p.name} hit their goal`, undefined, { keepAction: byThatDrink });
    });
  }

  function renderHeader(model) {
    dateLabel.textContent = new Date().toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" });
    const me = model.people.find((p) => p.isMe);
    const key = JSON.stringify(model.people.map((p) => [p.id, p.name]));
    if (!model.ready || key === titleKey) return;
    titleKey = key;
    titleText.replaceChildren(...pactTitle(model.people));
    const others = model.people.filter((p) => !p.isMe).map((p) => p.name);
    titleButton.setAttribute("aria-label", others.length
      ? `Your pact: you and ${others.join(", ")}. Open to invite or change.`
      : "Just you so far. Open to add a friend.");
    meButton.replaceChildren(avatar(me ? me.name : "", "me"));
  }

  function renderPresets(model, state) {
    const { unit, bottleMl } = state;
    const key = `${unit}|${bottleMl}`;
    if (presetKey !== key) {
      presetKey = key;
      presets.replaceChildren(...presetSizes(unit, bottleMl).map((p) => h("button", {
        type: "button", class: "preset",
        "aria-label": `Add ${p.label.toLowerCase()}, ${fmtAmount(p.ml, unit)}`,
        onClick: () => addDrink(p.ml),
      }, h("span", { class: "preset-amt", text: fmtNumber(p.ml, unit) }, h("small", { text: ` ${unit}` })), h("span", { class: "preset-label", text: p.label }))), moreBtn);
      custom.suffix.textContent = unit;
      custom.input.placeholder = unit === "oz" ? "12" : "330";
    }
    const canLog = model.ready && model.people.some((p) => p.isMe);
    presets.querySelectorAll("button").forEach((b) => { b.disabled = !canLog; });
    customForm.querySelectorAll("input, button").forEach((el) => { el.disabled = !canLog; });
  }

  function syncText(model, state) {
    const pending = model.pendingCount;
    const changes = pending === 1 ? "1 change" : `${pending} changes`;
    if (!state.online && pending > 0) return `Offline. ${changes} will sync when you're back online.`;
    if (!state.online) return model.ready ? "Offline. Showing the last saved log." : "Offline. Connect to load your log.";
    if (pending > 0) return `The server isn't answering right now. ${changes} will sync when it does.`;
    return "The server isn't answering right now. Showing the last saved log.";
  }

  function renderNotes(model, state) {
    syncNote.hidden = state.online && !state.trouble;
    if (!syncNote.hidden) syncNote.textContent = syncText(model, state);

    const me = model.people.find((p) => p.isMe);
    const nudger = me && me.nudgedBy ? model.people.find((p) => p.id === me.nudgedBy) : null;
    const fresh = me && me.nudgedAt && Date.now() - me.nudgedAt < NUDGE_TTL_MS;
    nudgeBanner.hidden = !(nudger && fresh);
    if (nudger && fresh) nudgeText.textContent = `${nudger.name} nudged you at ${fmtTime(me.nudgedAt)}. Time for a glass of water.`;
  }

  /** An invite link opened while logged in: ask once whether to join. */
  function askAboutInvite(model, state) {
    const code = state.pendingInvite;
    // joiningInvite: the sign-up screen is already using this invite.
    if (!code || state.joiningInvite || !model.ready || promptedFor === code) return;
    promptedFor = code;
    promptInvite(ctx, code).then((asked) => {
      // Offline or busy: try again the next time the screen refreshes.
      if (!asked && promptedFor === code) promptedFor = null;
    });
  }

  function renderLog(model, state) {
    const { unit } = state;
    // Rebuilt only when what it shows changed, so a redraw (every poll, every minute)
    // does not pull keyboard or screen-reader focus off a row.
    const nextFeedKey = JSON.stringify([unit, model.people.map((p) => [p.id, p.name]), model.feed]);
    if (nextFeedKey !== feedKey) {
      feedKey = nextFeedKey;
      renderFeed({
        list: feedList, empty: feedEmpty, model, unit, memberId: state.pact ? state.pact.me : null,
        onRemove: (entry) => removeDrink(entry.id, fmtAmount(entry.ml, unit)),
      });
    }
    streakLine.textContent = streakText(model);
  }

  function renderPast(state) {
    const history = readHistory(state, HOME_DAYS);
    pastBlock.hidden = !history.ready;
    const nextPastKey = JSON.stringify([state.unit, history]);
    if (!history.ready || nextPastKey === pastKey) return;
    pastKey = nextPastKey;
    pastSum.replaceChildren(h("strong", { text: fmtTotal(history.togetherMl, state.unit) }), history.people.length > 1 ? " together" : " in total");
    pastWrap.replaceChildren(pastChart(history, state.unit));
  }

  function draw() {
    const state = store.get();
    if (destroyed || !state.session) return;
    const model = currentModel();
    renderHeader(model);
    renderGlasses(model, state.unit);
    renderPresets(model, state);
    renderNotes(model, state);
    renderLog(model, state);
    renderPast(state);
    celebrate(model);
    askAboutInvite(model, state);
    installLink.hidden = !(platform.isMobile && !platform.isStandalone);
  }

  function drawIfQueued() {
    if (!queued) return;
    queued = false;
    draw();
  }

  /** Coalesces bursts of changes into one draw. */
  function update() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(drawIfQueued);
    // Animation frames pause while the app is in the background; this keeps it current anyway.
    setTimeout(drawIfQueued, RENDER_FALLBACK_MS);
  }

  // Keep pace labels and the date moving while the app sits open.
  const clock = setInterval(update, CLOCK_MS);

  draw();
  return Object.freeze({
    name: "home",
    update,
    destroy() {
      destroyed = true;
      clearInterval(clock);
      // A sheet left open would sit on top of the next screen, and an Undo would act on a drink no longer shown.
      closeSheets();
      clearToast();
    },
  });
}
