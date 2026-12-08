// Today's shared log, the streak tiles and the four-week calendar.
import { fmtAmount, keyToDate } from "../logic.js";
import { fmtTime, h } from "./dom.js";

const displayName = (person) => (person.isMe ? "You" : person.name);

/**
 * @param {{ list: HTMLElement, empty: HTMLElement, model: object, unit: string, memberId: string, onRemove: (id: string) => void }} args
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
      mine
        ? h("button", {
          type: "button", class: "remove", text: "×",
          "aria-label": `Remove ${amount} at ${fmtTime(entry.at)}`,
          onClick: () => onRemove(entry.id),
        })
        : h("span", { "aria-hidden": "true" })); // keeps the columns lined up
  });
  list.replaceChildren(...rows);
  empty.hidden = rows.length > 0;
}

function streakTile(count, label, isTeam = false) {
  return h("div", { class: `tile${isTeam ? " is-team" : ""}` },
    h("span", { class: "tile-num", text: String(count) }),
    h("span", { class: "tile-label", text: label }));
}

function dayCell(day, names) {
  if (day.isFuture) return h("div", { class: "day is-future", "aria-hidden": "true" });
  const date = keyToDate(day.key);
  const when = date.toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" });
  // Colour alone carries "goal hit" on screen, so the same thing is said in words.
  const who = day.bars.map((bar, i) => `${names[i]} ${bar.met ? "hit the goal" : `${Math.round(bar.ratio * 100)}%`}`);
  return h("div", {
    class: `day${day.isToday ? " is-today" : ""}`,
    role: "img",
    title: when,
    "aria-label": `${when}: ${who.join(", ")}`,
  },
  h("span", { class: "day-num", text: String(date.getDate()) }),
  h("span", { class: "bars" }, day.bars.map((bar, i) =>
    h("span", { class: `bar${bar.met ? " is-met" : ""}${i === 0 ? " is-me" : ""}` },
      h("span", { class: "bar-fill", style: `height: ${Math.round(bar.ratio * 100)}%` })))));
}

/**
 * @param {{ container: HTMLElement, model: object }} args
 */
export function renderHistory({ container, model }) {
  if (!model.ready) {
    container.replaceChildren(h("p", { class: "hint", text: "Your history shows up here once the log loads." }));
    return;
  }
  const tiles = model.people.map((p) => streakTile(p.streak, p.isMe ? "You" : p.name));
  if (model.teamStreak !== null) tiles.unshift(streakTile(model.teamStreak, "Together", true));

  const weekdayHeads = model.weeks[0].map((day) =>
    h("span", { class: "weekday", text: keyToDate(day.key).toLocaleDateString([], { weekday: "narrow" }) }));

  const order = model.people.map(displayName);
  const legend = order.length > 1
    ? `Each day shows one bar per person: ${order.join(", ")}. A solid bar means the goal was hit.`
    : "One bar per day. A solid bar means the goal was hit.";
  const streakNote = model.teamStreak === null
    ? "Streaks count days in a row."
    : "Streaks count days in a row; \u201CTogether\u201D needs everyone on the same day.";

  container.replaceChildren(
    h("p", { class: "tiles-label", text: "Day streaks" }),
    h("div", { class: "tiles" }, tiles),
    h("div", { class: "calendar" }, weekdayHeads, model.weeks.flat().map((day) => dayCell(day, order))),
    h("p", { class: "hint", text: `${legend} ${streakNote}` }));
}
