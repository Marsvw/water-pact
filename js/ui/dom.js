// Small DOM helpers shared by every screen.
import { fmtInput, parseAmount } from "../logic.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const TOAST_MS = 3200;
const TOAST_ACTION_MS = 6000; // longer when there is a button to reach
// Apps that open links in their own built-in browser, where "Add to Home Screen" is missing.
const IN_APP_BROWSER = /FBAN|FBAV|FB_IAB|Instagram|Line\/|Snapchat|TikTok|musical_ly|WhatsApp|Twitter|LinkedInApp|GSA\//i;
const COUNT_MS = 700;

export const reducedMotion = () =>
  typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Builds an element. Props: `class`, `text`, `on<Event>` handlers, `dataset`,
 * DOM properties (value, disabled, hidden…) and anything else as an attribute.
 * Text only ever goes in through textContent, never as markup.
 */
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") el.className = value;
    else if (key === "text") el.textContent = value;
    else if (key === "dataset") Object.assign(el.dataset, value);
    else if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key in el && !key.startsWith("aria") && key !== "list" && key !== "form") el[key] = value;
    else el.setAttribute(key, value === true ? "" : String(value));
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

export function svg(tag, attrs = {}, children = []) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
  el.append(...children);
  return el;
}

export function detectPlatform(nav = navigator, win = window) {
  const ua = nav.userAgent || "";
  const isAndroid = /Android/i.test(ua);
  // iPads report themselves as Macs; a touch screen gives them away.
  const isIOS = !isAndroid && (/iPad|iPhone|iPod/.test(ua) || (nav.platform === "MacIntel" && nav.maxTouchPoints > 1));
  const isStandalone = win.matchMedia("(display-mode: standalone)").matches || nav.standalone === true;
  const isInApp = IN_APP_BROWSER.test(ua);
  return Object.freeze({ isIOS, isAndroid, isMobile: isIOS || isAndroid, isStandalone, isInApp });
}

// Where each counting number stands: the value it is heading to, the value on screen, and its frame.
const counters = new WeakMap();

/**
 * Shows a number, counting up or down from the one already there.
 * @param {HTMLElement} el
 * @param {number} value
 * @param {(value: number) => string} format
 */
export function countTo(el, value, format) {
  const before = counters.get(el);
  if (before && before.frame) cancelAnimationFrame(before.frame);
  const from = before ? before.shown : null;
  if (from === null || from === value || reducedMotion() || document.hidden) {
    el.textContent = format(value);
    counters.set(el, { shown: value, frame: 0 });
    return;
  }
  const start = performance.now();
  const step = (time) => {
    const progress = Math.min(1, (time - start) / COUNT_MS);
    const shown = from + (value - from) * (1 - (1 - progress) ** 3);
    el.textContent = format(progress < 1 ? shown : value);
    counters.set(el, { shown: progress < 1 ? shown : value, frame: progress < 1 ? requestAnimationFrame(step) : 0 });
  };
  counters.set(el, { shown: from, frame: requestAnimationFrame(step) });
}

/** A round badge with someone's initial. `tone` is "me" or "friend". */
export function avatar(name, tone = "friend") {
  const initial = [...String(name || "?").trim()][0] || "?";
  return h("span", { class: `avatar is-${tone}`, "aria-hidden": "true", text: initial.toUpperCase() });
}

/** A short buzz on phones that support it, to confirm a tap that changed something. */
export function buzz(ms = 12) {
  try {
    if (typeof navigator.vibrate === "function") navigator.vibrate(ms);
  } catch {
    // Not allowed here; the screen already shows the change.
  }
}

/**
 * Builds a bottom sheet with a title and a Close button, and opens it.
 * @returns {{ dialog: HTMLDialogElement, close: () => void }}
 */
export function sheet({ title, id }, ...children) {
  let dismiss = () => {};
  const dialog = h("dialog", { class: "sheet", "aria-labelledby": id },
    h("div", { class: "sheet-head" },
      h("h2", { id, text: title }),
      h("button", { type: "button", class: "text-btn", text: "Close", onClick: () => dismiss() })),
    ...children);
  dismiss = openSheet(dialog);
  return { dialog, close: dismiss };
}

/**
 * Opens a bottom sheet and returns the function that closes it. The sheet is removed
 * as soon as it closes, whether by that function or by Escape or the back gesture;
 * the browser's own "close" event can arrive late when the app is in the background.
 */
export function openSheet(dialog) {
  const dismiss = () => {
    if (dialog.open) dialog.close();
    dialog.remove();
  };
  dialog.addEventListener("close", dismiss);
  // A tap on the dimmed page around the sheet closes it. Such taps land on the dialog
  // itself, outside its box; taps on its own padding land inside the box. The press must
  // start outside too, so a finger that slips off a field mid-typing does not close it.
  const outside = (evt) => {
    if (evt.target !== dialog) return false;
    const box = dialog.getBoundingClientRect();
    return evt.clientX < box.left || evt.clientX > box.right || evt.clientY < box.top || evt.clientY > box.bottom;
  };
  let pressedOutside = false;
  dialog.addEventListener("pointerdown", (evt) => { pressedOutside = outside(evt); });
  dialog.addEventListener("click", (evt) => {
    if (pressedOutside && outside(evt)) dismiss();
    pressedOutside = false;
  });
  document.body.append(dialog);
  dialog.showModal();
  return dismiss;
}

/** Closes every open sheet, for when the screen underneath goes away. */
export function closeSheets() {
  document.querySelectorAll("dialog.sheet").forEach((dialog) => {
    if (dialog.open) dialog.close();
    dialog.remove();
  });
}

let toastTimer = 0;
let toastAction = null; // the button showing right now, and until when it stays

function hideToast(el) {
  clearTimeout(toastTimer);
  toastAction = null;
  if (typeof el.hidePopover === "function" && el.matches(":popover-open")) el.hidePopover();
  el.hidden = true;
}

/** Takes any message, and its button, off the screen. */
export function clearToast() {
  const el = document.getElementById("toast");
  if (el) hideToast(el);
}

/**
 * A short message at the bottom of the screen, optionally with one button (like Undo).
 * @param {string} message
 * @param {{ label: string, run: () => void }} [action]
 * @param {{ keepAction?: boolean }} [options] keepAction: news about the same moment (the goal
 *   reached by the drink just added) keeps the button still showing, rather than taking it away.
 *   Anything else replaces it, so a button never sits under a message it does not belong to.
 */
export function toast(message, action, { keepAction = false } = {}) {
  const el = document.getElementById("toast");
  if (!el) return;
  const kept = !action && keepAction && toastAction && toastAction.until > Date.now() ? toastAction : null;
  const shown = action || (kept && kept.action);
  const button = shown && h("button", {
    type: "button", class: "toast-btn", text: shown.label,
    onClick: () => { hideToast(el); shown.run(); },
  });
  el.replaceChildren(h("span", { text: message }), button || "");
  el.hidden = false;
  // Shown as a popover where supported, so it sits above an open settings sheet.
  if (typeof el.showPopover === "function") {
    if (el.matches(":popover-open")) el.hidePopover();
    el.showPopover();
  }
  clearTimeout(toastTimer);
  const showFor = action ? TOAST_ACTION_MS : Math.max(TOAST_MS, kept ? kept.until - Date.now() : 0);
  toastAction = shown ? { action: shown, until: Date.now() + showFor } : null;
  toastTimer = setTimeout(() => hideToast(el), showFor);
}

/**
 * Hands a link to the phone's share sheet, or copies it where there is none.
 * @returns {Promise<"shared" | "copied" | "cancelled" | "failed">}
 */
export async function shareLink({ title, text, url }) {
  if (typeof navigator.share === "function") {
    try {
      await navigator.share({ title, text, url });
      return "shared";
    } catch (e) {
      if (e && e.name === "AbortError") return "cancelled";
      // Fall through to copying.
    }
  }
  try {
    await navigator.clipboard.writeText(url);
    return "copied";
  } catch {
    return "failed";
  }
}

// What each amount field was last filled with, so a unit switch converts the
// exact value instead of the rounded one on screen.
const amountMemory = new WeakMap();

export function setAmount(input, ml, unit) {
  const shown = fmtInput(ml, unit);
  input.value = shown;
  amountMemory.set(input, { ml, shown, unit });
}

/**
 * Reads an amount field. An untouched field gives back the exact amount it was
 * filled with, so 2000 ml shown as 67.6 oz saves as 2000 ml, not 1999.
 */
export function readAmount(input, unit, minMl, maxMl) {
  const memory = amountMemory.get(input);
  if (memory && memory.shown === input.value && memory.unit === unit) {
    const ml = Math.round(memory.ml);
    return ml >= minMl && ml <= maxMl ? { ok: true, ml } : { ok: false, reason: "range" };
  }
  return parseAmount(input.value, unit, minMl, maxMl);
}

export function switchAmountUnit(input, from, to) {
  const memory = amountMemory.get(input);
  if (memory && memory.shown === input.value) {
    setAmount(input, memory.ml, to);
    return;
  }
  const typed = parseAmount(input.value, from, 0, Infinity);
  if (typed.ok) setAmount(input, typed.ml, to);
}

export const fmtTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

const DISARM_MS = 4000;
/**
 * Makes a button ask for a second tap before it does something that cannot be undone.
 * The first tap changes its label; without a second tap soon after, it goes back.
 * @param {HTMLButtonElement} button
 * @param {string} armedText what the button says while waiting for the second tap
 * @param {() => Promise<boolean>} run resolves true when it worked (the button then stays off)
 */
export function twoTap(button, armedText, run) {
  const label = button.textContent;
  let timer = 0;
  const disarm = () => {
    clearTimeout(timer);
    timer = 0;
    button.textContent = label;
  };
  button.addEventListener("click", async () => {
    if (!timer) {
      button.textContent = armedText;
      timer = setTimeout(disarm, DISARM_MS);
      return;
    }
    disarm();
    button.disabled = true;
    if (!(await run())) button.disabled = false;
  });
  return button;
}

/** A password field with a Show/Hide switch. */
export function passwordField({ id, label, autocomplete }) {
  const input = h("input", { id, type: "password", autocomplete, autocapitalize: "none", spellcheck: "false", maxlength: 72 });
  const toggle = h("button", {
    type: "button", class: "suffix-btn", text: "Show", "aria-label": "Show password",
    onClick: () => {
      const hidden = input.type === "password";
      input.type = hidden ? "text" : "password";
      toggle.textContent = hidden ? "Hide" : "Show";
      toggle.setAttribute("aria-label", hidden ? "Hide password" : "Show password");
    },
  });
  const wrap = h("div", { class: "field" },
    h("label", { for: id, text: label }),
    h("div", { class: "input-wrap" }, input, toggle));
  return { wrap, input };
}

/** A labelled input with an optional unit suffix. Returns the wrapper and the input. */
export function field({ id, label, type = "text", suffix = null, ...inputProps }) {
  const input = h("input", { id, type, ...inputProps });
  const wrap = h("div", { class: "field" },
    h("label", { for: id, text: label }),
    h("div", { class: "input-wrap" }, input, suffix && h("span", { class: "suffix", text: suffix })));
  return { wrap, input, suffix: wrap.querySelector(".suffix") };
}
