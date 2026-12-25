// Past days: a small bar chart, and the sheet with longer ranges, totals and every day.
import { deviceTimeZone, fmtAmount, fmtTotal, keyToDate } from "../logic.js";
import { buildHistory } from "../model.js";
import { h, sheet } from "./dom.js";

export const HOME_DAYS = 7;
// Ten weeks is all the phone is sent, so there is nothing further back to offer.
const RANGES = Object.freeze([
  { days: 7, label: "7 days", bucketDays: 1, labelEvery: 1 },
  { days: 30, label: "30 days", bucketDays: 1, labelEvery: 7 },
  { days: 70, label: "10 weeks", bucketDays: 7, labelEvery: 3 },
]);
const MIN_BAR_PERCENT = 2; // a sip still shows

const displayName = (person) => (person.isMe ? "You" : person.name);
const tone = (person) => (person.isMe ? "is-me" : "is-friend");
const shortDate = (key) => keyToDate(key).toLocaleDateString([], { day: "numeric", month: "short" });
const weekday = (key) => keyToDate(key).toLocaleDateString([], { weekday: "short" });
const fullDate = (key) => keyToDate(key).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });

export function readHistory(state, days) {
  return buildHistory({
    pact: state.pact, outbox: state.outbox, memberId: state.pact ? state.pact.me : null,
    now: new Date(), deviceTz: deviceTimeZone(), days,
  });
}

/** Days joined into bars: one day each, or a week each when there are too many to tell apart. */
function toBuckets(history, bucketDays) {
  const buckets = [];
  for (let i = 0; i < history.days.length; i += bucketDays) {
    const days = history.days.slice(i, i + bucketDays);
    buckets.push({
      key: days[0].key,
      people: history.people.map((person, p) => ({
        person,
        totalMl: days.reduce((sum, d) => sum + d.people[p].totalMl, 0),
        // A week has no goal of its own, and a day still running can yet reach its goal.
        missed: bucketDays === 1 && days[0].people[p].phase === "over" && !days[0].people[p].met,
      })),
    });
  }
  return buckets;
}

/**
 * The chart. Everything it shows is also in words: in its label here, and day by day in the sheet.
 * @param {object} history from readHistory
 * @param {string} unit
 */
export function pastChart(history, unit, { bucketDays, labelEvery } = RANGES[0]) {
  const buckets = toBuckets(history, bucketDays);
  const maxMl = Math.max(0, ...buckets.flatMap((b) => b.people.map((p) => p.totalMl)));
  const words = history.people.map((p) => `${displayName(p)} ${fmtTotal(p.totalMl, unit)}`).join(", ");
  const last = buckets.length - 1;
  return h("div", { class: "past-chart", role: "img", "aria-label": `Water over the last ${history.days.length} days: ${words}.` },
    h("span", { class: "past-max", text: maxMl > 0 ? fmtAmount(maxMl, unit) : "" }),
    h("div", { class: "past-bars" }, buckets.map((bucket, i) => h("div", { class: "past-col" },
      h("div", { class: "past-pair" }, bucket.people.map(({ person, totalMl, missed }) => {
        const bar = h("span", { class: `past-bar ${tone(person)}${missed ? " is-missed" : ""}` });
        bar.style.height = totalMl > 0 ? `${Math.max(MIN_BAR_PERCENT, (totalMl / maxMl) * 100)}%` : "0";
        return bar;
      })),
      // Counted back from the newest bar, so that one always has its label.
      h("span", { class: "past-label", text: (last - i) % labelEvery !== 0 ? "" : history.days.length <= 7 ? weekday(bucket.key) : shortDate(bucket.key) })))));
}

function personSummary(person, unit) {
  const goal = person.countedDays > 0 ? `Goal hit ${person.metDays} of ${person.countedDays} ${person.countedDays === 1 ? "day" : "days"}` : "No full days yet";
  const average = person.averageMl === null ? "" : `${fmtAmount(person.averageMl, unit)} a day · `;
  return h("li", {},
    h("span", { class: `dot ${tone(person)}`, "aria-hidden": "true" }),
    h("span", { class: "past-person" },
      h("span", { class: "who", text: displayName(person) }),
      h("span", { class: "person-sub", text: `${average}${goal}` })),
    h("span", { class: "amt", text: fmtTotal(person.totalMl, unit) }));
}

/** A word beside someone's amount: goal reached, or why a day is not finished for them. */
function dayTag({ met, phase }, isToday) {
  if (met) return h("span", { class: "past-met", text: "Goal hit" });
  if (phase === "ahead") return h("span", { class: "past-tag", text: "Not this date there yet" });
  // On today's own row this goes without saying.
  return phase === "open" && !isToday ? h("span", { class: "past-tag", text: "Day still going" }) : null;
}

function dayRow(day, history, unit) {
  return h("li", {},
    h("p", { class: "past-date" },
      h("span", { text: day.isToday ? "Today so far" : fullDate(day.key) }),
      history.people.length > 1 && h("span", { class: "past-sum", text: `${fmtAmount(day.totalMl, unit)} together` })),
    h("ul", { class: "past-amounts" }, history.people.map((person, i) => {
      const theirs = day.people[i];
      return h("li", {},
        h("span", { class: `dot ${tone(person)}`, "aria-hidden": "true" }),
        h("span", { class: "who", text: displayName(person) }),
        dayTag(theirs, day.isToday),
        h("span", { class: "amt", text: theirs.phase === "ahead" ? "–" : fmtAmount(theirs.totalMl, unit) }));
    })));
}

/** @param {{ store: object }} ctx */
export function openPastDays(ctx) {
  const total = h("p", { class: "past-total" });
  const totalNote = h("p", { class: "hint" });
  const chart = h("div");
  const legend = h("p", { class: "hint" });
  const people = h("ul", { class: "past-people" });
  const days = h("ol", { class: "past-days" });

  const buttons = RANGES.map((range) => h("button", { type: "button", text: range.label, onClick: () => show(range) }));

  function show(range) {
    const state = ctx.store.get();
    const history = readHistory(state, range.days);
    if (!history.ready) return;
    const { unit } = state;
    buttons.forEach((b, i) => b.setAttribute("aria-pressed", String(RANGES[i] === range)));
    total.textContent = fmtTotal(history.togetherMl, unit);
    totalNote.textContent = `${history.people.length > 1 ? "Together" : "In total"}, over the last ${range.label}`;
    chart.replaceChildren(pastChart(history, unit, range));
    legend.textContent = range.bucketDays === 1 ? "Faded bars are days that ended below the goal." : "Each bar is one week.";
    people.replaceChildren(...history.people.map((p) => personSummary(p, unit)));
    // Newest first, and nothing from before anyone had logged a drink.
    const known = history.days.filter((d) => d.isToday || (history.firstKey !== null && d.key >= history.firstKey));
    days.replaceChildren(...known.reverse().map((d) => dayRow(d, history, unit)));
  }

  show(RANGES[0]);
  sheet({ title: "Past days", id: "past-title" },
    h("div", { class: "units past-ranges", role: "group", "aria-label": "How far back" }, buttons),
    h("div", {}, total, totalNote),
    h("div", { class: "stack" }, chart, legend),
    people,
    h("section", { class: "sheet-section" }, h("h3", { text: "Day by day" }), days));
}
