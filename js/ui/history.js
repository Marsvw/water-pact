// Today's shared log, and the streak in one line.
import { fmtAmount } from "../logic.js";
import { fmtTime, h } from "./dom.js";

const displayName = (person) => (person.isMe ? "You" : person.name);
const days = (n) => (n === 1 ? "1 day" : `${n} days`);

/**
 * @param {{ list: HTMLElement, empty: HTMLElement, model: object, unit: string, memberId: string, onRemove: (entry: object) => void }} args
 */
export function renderFeed({ list, empty, model, unit, memberId, onRemove }) {
  const people = new Map(model.people.map((p) => [p.id, p]));
  const rows = model.feed.map((entry) => {
    const person = people.get(entry.memberId);
    const mine = entry.memberId === memberId;
    const amount = fmtAmount(entry.ml, unit);
    return h("li", {},
      h("span", { class: `dot ${mine ? "is-me" : "is-friend"}`, "aria-hidden": "true" }),
      h("span", { class: "who", text: person ? displayName(person) : "Someone" }),
      h("span", { class: "amt", text: amount }),
      h("span", { class: "time", text: entry.pending ? "Saving…" : fmtTime(entry.at) }),
      // Only your own drinks can be taken back; the space keeps the columns lined up.
      mine
        ? h("button", {
          type: "button", class: "remove", text: "×",
          "aria-label": `Remove ${amount} at ${fmtTime(entry.at)}`,
          onClick: () => onRemove(entry),
        })
        : h("span", { "aria-hidden": "true" }));
  });
  list.replaceChildren(...rows);
  empty.hidden = rows.length > 0;
}

/** "3 days in a row together", or your own streak when you're on your own. Empty when there is none. */
export function streakText(model) {
  if (!model.ready) return "";
  if (model.teamStreak !== null) {
    return model.teamStreak > 0 ? `Goal hit together ${days(model.teamStreak)} in a row` : "";
  }
  const me = model.people.find((p) => p.isMe);
  return me && me.streak > 0 ? `Goal hit ${days(me.streak)} in a row` : "";
}
