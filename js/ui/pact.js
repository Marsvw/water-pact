// Who you're in a pact with: inviting, joining a friend, removing someone, stepping out.
import { fmtAmount, formatCode, normalizeCode } from "../logic.js";
import { listNames } from "../model.js";
import { avatar, field, h, sheet, shareLink, toast, twoTap } from "./dom.js";

/** Shares the person's own invite link. Returns the link when it has to be copied by hand. */
export async function shareInvite(ctx) {
  const { pact } = ctx.store.get();
  if (!pact) return null;
  const url = ctx.inviteUrl(pact.inviteCode);
  const result = await shareLink({
    title: "Water Pact",
    text: "Join my Water Pact so we both drink enough water.",
    url,
  });
  if (result === "copied") toast("Invite link copied. Paste it into a message.");
  return result === "failed" ? url : null;
}

function memberRow(ctx, member, isMe, unit, close) {
  const remove = !isMe && twoTap(
    h("button", { type: "button", class: "text-btn is-danger", text: "Remove", "aria-label": `Remove ${member.name} from the pact` }),
    "Tap again to remove",
    async () => {
      const removed = await ctx.sync.removeMember(member.id);
      if (removed) close();
      return removed;
    });
  return h("li", { class: "person" },
    avatar(member.name, isMe ? "me" : "friend"),
    h("span", { class: "person-text" },
      h("span", { class: "person-name", text: isMe ? `${member.name} (you)` : member.name }),
      h("span", { class: "person-sub", text: `Goal ${fmtAmount(member.goal_ml, unit)}` })),
    remove);
}

/**
 * @param {{ store: object, sync: object, inviteUrl: (code: string) => string }} ctx
 */
export function openPact(ctx) {
  const { store, sync } = ctx;
  const { pact, unit } = store.get();
  if (!pact) return;
  const others = pact.members.filter((m) => m.id !== pact.me);
  const ordered = [...pact.members.filter((m) => m.id === pact.me), ...others];
  let close = () => {};

  // ----- invite -----
  const linkOut = h("input", { class: "link-out", type: "text", readOnly: true, hidden: true, "aria-label": "Invite link" });
  const invite = h("section", { class: "sheet-section" },
    h("h3", { text: others.length ? "Add someone else" : "Add your friend" }),
    h("p", { class: "hint", text: "Send your link. When they open it and sign up, they land in this pact with you." }),
    h("button", {
      type: "button", class: "solid-btn", text: "Share invite link",
      onClick: async () => {
        const url = await shareInvite(ctx);
        if (!url) return;
        linkOut.value = url;
        linkOut.hidden = false;
        linkOut.select();
      },
    }),
    linkOut,
    h("p", { class: "code-line" }, "Or give them your code: ", h("strong", { class: "code", text: formatCode(pact.inviteCode) })));

  // ----- join a friend -----
  const codeField = field({ id: "join-code", label: "Friend's code", autocomplete: "off", autocapitalize: "characters", spellcheck: "false", placeholder: "ABCDE-FGHJK" });
  const joinError = h("p", { class: "error", role: "alert", hidden: true });
  const joinButton = h("button", { type: "submit", class: "ghost-btn", text: "Join their pact" });
  const failJoin = (message) => { joinError.textContent = message; joinError.hidden = false; };
  const join = h("section", { class: "sheet-section" },
    h("h3", { text: "Join a friend instead" }),
    h("p", { class: "hint", text: others.length
      ? `Enter a friend's code to move into their pact. You'd leave ${listNames(others.map((m) => m.name))}; your log comes with you.`
      : "Did your friend start first? Enter their code and you move into their pact. Your log comes with you." }),
    h("form", {
      class: "form", novalidate: true,
      onSubmit: async (evt) => {
        evt.preventDefault();
        const code = normalizeCode(codeField.input.value);
        if (!code) return failJoin("Codes are 10 letters and numbers, like ABCDE-FGHJK.");
        if (code === pact.inviteCode) return failJoin("That's your own code. Enter your friend's.");
        joinError.hidden = true;
        joinButton.disabled = true;
        const result = await sync.joinFriend(code);
        if (result.ok) return close();
        failJoin(result.message);
        joinButton.disabled = false;
      },
    }, codeField.wrap, joinError, joinButton));

  // ----- step out -----
  const leave = others.length > 0 && h("section", { class: "sheet-section" },
    h("h3", { text: "Leave" }),
    h("p", { class: "hint", text: "You go back to tracking on your own. Nothing is deleted and you can be invited back." }),
    twoTap(
      h("button", { type: "button", class: "ghost-btn is-danger", text: "Leave this pact" }),
      "Tap again to leave",
      async () => {
        const left = await sync.leavePact();
        if (left) close();
        return left;
      }));

  const opened = sheet({ title: others.length ? "Your pact" : "Just you so far", id: "pact-title" },
    h("ul", { class: "people" }, ordered.map((m) => memberRow(ctx, m, m.id === pact.me, unit, () => close()))),
    invite, join, leave);
  close = opened.close;

  // If someone joins or leaves while this is open, the list here is out of date:
  // close it, and the main screen says what changed.
  const memberIds = (p) => (p ? p.members.map((m) => m.id).sort().join() : "");
  const shown = memberIds(pact);
  const stopWatching = store.subscribe((state) => {
    if (memberIds(state.pact) !== shown) opened.close();
  });
  opened.dialog.addEventListener("close", stopWatching, { once: true });
}

/**
 * Asks whether to act on an invite that was opened while already signed in.
 * Resolves true once the question has been put (or the invite turned out to need none),
 * and false when the invite could not be looked up just now and should be tried again.
 * @param {{ api: object, store: object, sync: object }} ctx
 * @param {string} code
 */
export async function promptInvite(ctx, code) {
  const { api, store, sync } = ctx;
  const forget = () => {
    if (store.get().pendingInvite === code) store.set({ pendingInvite: null });
    return true;
  };
  const { pact } = store.get();
  if (!pact) return false;
  if (code === pact.inviteCode) return forget();

  let info;
  try {
    info = await api.peekInvite(code);
  } catch (e) {
    if (e.code === "wp_not_found") {
      toast("That invite doesn't work any more. Ask your friend for a new link.");
      return forget();
    }
    return false; // offline or busy
  }
  if (store.get().pendingInvite !== code) return true;
  if (info.joined) return forget();
  if (info.full) {
    toast("That pact is full (8 people).");
    return forget();
  }

  const who = listNames(info.names);
  const current = store.get().pact;
  const mates = current ? current.members.filter((m) => m.id !== current.me).map((m) => m.name) : [];
  const error = h("p", { class: "error", role: "alert", hidden: true });
  const joinButton = h("button", { type: "button", class: "solid-btn", text: `Join ${who}` });
  const later = h("button", { type: "button", class: "ghost-btn", text: "Not now" });
  const opened = sheet({ title: `Join ${who}?`, id: "invite-prompt-title" },
    h("p", { class: "sheet-lede", text: mates.length
      ? `You'd leave your pact with ${listNames(mates)}. Your log comes with you.`
      : "You'll see each other's water every day. Your log comes with you." }),
    error,
    h("div", { class: "stack" }, joinButton, later));
  // Closing the sheet any other way (Close, Escape, back) counts as "not now".
  opened.dialog.addEventListener("close", forget);
  later.addEventListener("click", () => { forget(); opened.close(); });
  joinButton.addEventListener("click", async () => {
    joinButton.disabled = true;
    const result = await sync.joinFriend(code);
    if (result.ok) return opened.close();
    error.textContent = result.message;
    error.hidden = false;
    joinButton.disabled = false;
  });
  return true;
}
