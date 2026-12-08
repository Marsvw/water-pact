// Turns the pact data from the server, plus anything still waiting to sync,
// into exactly what the screens draw. Pure: same input, same output.
import {
  HISTORY_DAYS, expectedMl, fmtAmount, isGoalMet, paceStatus, streak, zonedNow,
} from "./logic.js";

const EMPTY_MODEL = Object.freeze({
  ready: false, todayKey: null, people: [], teamStreak: null, feed: [], pendingCount: 0,
});

/** Server entries with this device's unsent drinks added and unsent removals taken out. */
export function applyOutbox(entries, outbox, memberId) {
  return outbox.reduce((list, op) => {
    if (op.type === "remove") return list.filter((e) => e.id !== op.id);
    if (list.some((e) => e.id === op.id)) return list;
    return [...list, { id: op.id, member_id: memberId, ml: op.ml, goal_ml: op.goalMl, at: op.at, day: op.day, pending: true }];
  }, [...entries]);
}

/** "Sam", "Sam and Alex", "Sam, Alex and Jo". */
export function listNames(names) {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * What to tell someone when the people in their pact changed between two fetches,
 * or null when nothing worth saying happened.
 */
export function pactChangeNotice(prev, next) {
  if (!prev || !next || prev.me !== next.me) return null;
  const before = new Map(prev.members.map((m) => [m.id, m.name]));
  const after = new Map(next.members.map((m) => [m.id, m.name]));
  const others = [...after].filter(([id]) => id !== next.me).map(([, name]) => name);
  if (prev.id !== next.id) {
    // This person moved: they joined a friend, stepped out, or were taken out.
    return others.length
      ? `You're now in a pact with ${listNames(others)}.`
      : "You're on your own now. Your log came with you.";
  }
  const joined = [...after].filter(([id]) => id !== next.me && !before.has(id)).map(([, name]) => name);
  const left = [...before].filter(([id]) => id !== prev.me && !after.has(id)).map(([, name]) => name);
  if (joined.length) return `${listNames(joined)} joined your pact.`;
  // True whether they stepped out or someone took them out.
  if (left.length) return `${listNames(left)} ${left.length > 1 ? "are" : "is"} no longer in the pact.`;
  return null;
}

function indexDays(days) {
  return new Map(days.map((d) => [`${d.member_id}|${d.day}`, d]));
}

function orderMembers(members, memberId) {
  return [...members].sort((a, b) => {
    if (a.id === memberId) return -1;
    if (b.id === memberId) return 1;
    return String(a.joined_at).localeCompare(String(b.joined_at)) || a.id.localeCompare(b.id);
  });
}

export function buildModel({ pact, outbox, memberId, now, deviceTz }) {
  if (!pact) return EMPTY_MODEL;

  const entries = applyOutbox(pact.entries, outbox, memberId);
  const dayIndex = indexDays(pact.days);
  const entriesOn = (id, key) => entries.filter((e) => e.member_id === id && e.day === key);

  const members = orderMembers(pact.members, memberId).map((m) => {
    const clock = zonedNow(now, m.id === memberId ? deviceTz : m.tz);
    return { ...m, todayKey: clock.key, hours: clock.hours };
  });

  // Recent days are known drink by drink; older ones only as a total.
  const dayOf = (m, key) => {
    if (key >= pact.recentFrom) {
      const list = entriesOn(m.id, key);
      const totalMl = list.reduce((t, e) => t + e.ml, 0);
      const latest = list.reduce((a, b) => (a && a.at >= b.at ? a : b), null);
      // Today is measured against the current goal; past days keep the goal in force then.
      const goalMl = key === m.todayKey || !latest ? m.goal_ml : latest.goal_ml;
      return { totalMl, goalMl };
    }
    const row = dayIndex.get(`${m.id}|${key}`);
    return row ? { totalMl: row.total_ml, goalMl: row.goal_ml } : { totalMl: 0, goalMl: m.goal_ml };
  };
  const metOn = (m, key) => {
    const d = dayOf(m, key);
    return isGoalMet(d.totalMl, d.goalMl);
  };

  const people = members.map((m) => {
    const today = dayOf(m, m.todayKey);
    const todays = entriesOn(m.id, m.todayKey);
    return {
      id: m.id,
      name: m.name,
      isMe: m.id === memberId,
      goalMl: today.goalMl,
      todayKey: m.todayKey,
      totalMl: today.totalMl,
      expectedMl: expectedMl(today.goalMl, m.hours),
      status: paceStatus(today.totalMl, today.goalMl, m.hours),
      lastAt: todays.reduce((latest, e) => Math.max(latest, Date.parse(e.at)), 0),
      streak: streak((key) => metOn(m, key), m.todayKey, HISTORY_DAYS),
      nudgedBy: m.nudged_by,
      nudgedAt: m.nudged_at ? Date.parse(m.nudged_at) : null,
    };
  });

  const me = members.find((m) => m.id === memberId);
  const todayKey = me ? me.todayKey : zonedNow(now, deviceTz).key;

  const feed = members
    .flatMap((m) => entriesOn(m.id, m.todayKey))
    .map((e) => ({ id: e.id, memberId: e.member_id, ml: e.ml, at: Date.parse(e.at), pending: Boolean(e.pending) }))
    .sort((a, b) => b.at - a.at);

  // The shared day still open for someone is the earliest "today" in the pact: a friend
  // in a zone behind can still make a day that has already ended here.
  const sharedToday = members.reduce((k, m) => (m.todayKey < k ? m.todayKey : k), todayKey);

  return {
    ready: true,
    todayKey,
    people,
    teamStreak: members.length >= 2
      ? streak((key) => members.every((m) => metOn(m, key)), sharedToday, HISTORY_DAYS)
      : null,
    feed,
    pendingCount: outbox.length,
  };
}

export function statusLabel(status, unit, locale) {
  if (status.kind === "done") return "Goal hit";
  if (status.kind === "pace") return "On pace";
  if (status.kind === "idle") return "Not started";
  return `Behind ${fmtAmount(status.behindMl, unit, locale)}`;
}
