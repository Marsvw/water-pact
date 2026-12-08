// "Add to home screen" instructions, worded for the phone in hand.
import { h, sheet, svg, toast } from "./dom.js";
import { glassIcon } from "./vessel.js";

const LAST_STEP = "Open Water Pact from your home screen.";

function shareGlyph() {
  return svg("svg", { class: "inline-icon", viewBox: "0 0 24 24", "aria-hidden": "true" }, [
    svg("path", { d: "M12 3v12M12 3l-4 4M12 3l4 4M6 11H5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1h-1" }),
  ]);
}

export function brandMark() {
  return h("div", { class: "brand" }, glassIcon(), h("span", { text: "Water Pact" }));
}

const steps = (items) => h("ol", { class: "steps" }, items.filter(Boolean).map((item) => h("li", {}, item)));

/** A button that copies this page's address, for opening it in the phone's own browser. */
function copyLinkButton() {
  return h("button", {
    type: "button", class: "ghost-btn", text: "Copy the link",
    onClick: async () => {
      try {
        await navigator.clipboard.writeText(location.href); // keeps an invite in the address
        toast("Link copied. Paste it into Safari or Chrome.");
      } catch {
        toast("Copy the address from the top of the screen instead.");
      }
    },
  });
}

/** Opened inside Instagram, WhatsApp and the like: their browsers cannot install apps. */
function inAppSteps() {
  return h("div", { class: "install" },
    h("p", { class: "callout", text: "This page is open inside another app, which can't add it to your home screen." }),
    steps([
      "Tap ⋯ or the compass icon and choose “Open in Safari” (or “Open in Chrome”).",
      "Then come back to these steps there.",
    ]),
    copyLinkButton());
}

function iosSteps(afterInstallNote) {
  return h("div", { class: "install" },
    steps([
      h("span", {}, "Tap Share ", shareGlyph(), ". No Share button? Tap ⋯ first, then Share."),
      "Tap “Add to Home Screen”. Scroll down or tap “View More” if it's hidden.",
      `Tap Add. ${LAST_STEP}`,
      afterInstallNote,
    ]));
}

function menuSteps() {
  return h("div", { class: "install" },
    steps([
      "Open the browser menu (⋮ at the top right).",
      "Tap “Install app” or “Add to Home screen”.",
      LAST_STEP,
    ]));
}

/**
 * Chrome's own install question. It can be asked once; after that the menu steps are shown.
 * @param {{ prompt: () => Promise<void>, userChoice: Promise<{ outcome: string }> }} prompt
 */
function promptButton(prompt, { onUsed, onDone }) {
  const button = h("button", {
    type: "button", class: "solid-btn", text: "Install Water Pact",
    onClick: async () => {
      button.disabled = true;
      onUsed();
      try {
        await prompt.prompt();
        const choice = await prompt.userChoice;
        onDone(choice && choice.outcome === "accepted");
      } catch {
        onDone(false);
      }
    },
  });
  return h("div", { class: "install" }, button, h("p", { class: "hint", text: `Then: ${LAST_STEP.toLowerCase()}` }));
}

/**
 * @param {{ platform: object, installPrompt: () => any, usedInstallPrompt?: () => void, afterInstallNote?: string, onInstalled?: () => void }} options
 * @returns {HTMLElement}
 */
export function installSteps({ platform, installPrompt, usedInstallPrompt = () => {}, afterInstallNote = "", onInstalled = () => {} }) {
  if (platform.isInApp) return inAppSteps();
  if (platform.isIOS) return iosSteps(afterInstallNote);
  const prompt = installPrompt();
  if (!prompt) return menuSteps();
  const holder = h("div", {});
  holder.append(promptButton(prompt, {
    onUsed: usedInstallPrompt,
    onDone: (installed) => {
      if (installed) {
        onInstalled();
        return;
      }
      // Turned down, or the question could not be shown: the browser menu still works.
      holder.replaceChildren(menuSteps());
    },
  }));
  return holder;
}

/** Opens the install steps in a sheet. On iPhones the installed app starts logged out. */
export function openInstall({ platform, installPrompt, usedInstallPrompt }) {
  const note = platform.isIOS ? "Log in there with the same email and password." : "";
  let close = () => {};
  const opened = sheet({ title: "Install Water Pact", id: "install-sheet-title" },
    h("p", { class: "sheet-lede", text: "One tap to open, full screen, its own icon." }),
    installSteps({
      platform, installPrompt, usedInstallPrompt, afterInstallNote: note,
      onInstalled: () => { close(); toast(LAST_STEP); },
    }));
  close = opened.close;
}
