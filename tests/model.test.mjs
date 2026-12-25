import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyOutbox, buildHistory, buildModel, listNames, pactChangeNotice, statusLabel,
} from "../js/model.js";

const ME = "me-id";
const SAM = "sam-id";
// Wednesday 11 Nov 2026, 15:00 in Amsterdam (14:00 UTC) and 09:00 in New York.
const NOW = new Date("2026-11-11T14:00:00Z");
const TZ = "Europe/Amsterdam";

function pactFixture(overrides = {}) {
  return {
    rev: 5,
    since: "2026-09-02",
    recentFrom: "2026-11-09",
    members: [
      { id: SAM, name: "Sam", goal_ml: 2500, tz: "America/New_York", joined_at: "2026-11-02T10:00:00Z", nudged_by: null, nudged_at: null },
      { id: ME, name: "Mars", goal_ml: 2000, tz: TZ, joined_at: "2026-11-01T10:00:00Z", nudged_by: null, nudged_at: null },
    ],
    days: [
      { member_id: ME, day: "2026-11-08", total_ml: 1800, goal_ml: 1500 },
      { member_id: SAM, day: "2026-11-08", total_ml: 2500, goal_ml: 2500 },
      { member_id: ME, day: "2026-11-06", total_ml: 2000, goal_ml: 2000 },
    ],
    entries: [
      { id: "e1", member_id: ME, ml: 2000, goal_ml: 2000, at: "2026-11-09T09:00:00Z", day: "2026-11-09" },
      { id: "s1", member_id: SAM, ml: 2500, goal_ml: 2500, at: "2026-11-09T15:00:00Z", day: "2026-11-09" },
      { id: "e2", member_id: ME, ml: 2100, goal_ml: 2000, at: "2026-11-10T09:00:00Z", day: "2026-11-10" },
      { id: "s2", member_id: SAM, ml: 1000, goal_ml: 2500, at: "2026-11-10T15:00:00Z", day: "2026-11-10" },
      { id: "e3", member_id: ME, ml: 500, goal_ml: 2000, at: "2026-11-11T08:00:00Z", day: "2026-11-11" },
      { id: "e4", member_id: ME, ml: 250, goal_ml: 2000, at: "2026-11-11T11:00:00Z", day: "2026-11-11" },
      { id: "s3", member_id: SAM, ml: 750, goal_ml: 2500, at: "2026-11-11T13:30:00Z", day: "2026-11-11" },
    ],
    ...overrides,
  };
}
const build = (extra = {}) => buildModel({ pact: pactFixture(), outbox: [], memberId: ME, now: NOW, deviceTz: TZ, ...extra });

test("without data the model is not ready", () => {
  const model = buildModel({ pact: null, outbox: [], memberId: ME, now: NOW, deviceTz: TZ });
  assert.equal(model.ready, false);
  assert.deepEqual(model.people, []);
});

test("you come first, then friends by join date", () => {
  const model = build();
  assert.deepEqual(model.people.map((p) => [p.name, p.isMe]), [["Mars", true], ["Sam", false]]);
});

test("today's totals, status and last drink come from the entries", () => {
  const [me, sam] = build().people;
  assert.equal(me.totalMl, 750);
  assert.equal(me.goalMl, 2000);
  assert.equal(me.todayKey, "2026-11-11");
  assert.deepEqual(me.status, { kind: "behind", behindMl: 250 });
  assert.equal(me.expectedMl, 1000);
  assert.equal(me.lastAt, Date.parse("2026-11-11T11:00:00Z"));
  assert.equal(sam.totalMl, 750);
  assert.equal(sam.status.kind, "pace", "09:00 in New York: Sam is ahead of pace");
});

test("a friend in another time zone is measured on their own day", () => {
  // 03:00 UTC on the 12th: already the 12th in Amsterdam, still the 11th in New York.
  const model = build({ now: new Date("2026-11-12T03:00:00Z") });
  const [me, sam] = model.people;
  assert.equal(me.todayKey, "2026-11-12");
  assert.equal(me.totalMl, 0);
  assert.equal(sam.todayKey, "2026-11-11");
  assert.equal(sam.totalMl, 750);
});

test("queued drinks count immediately and queued removals hide entries", () => {
  const outbox = [
    { opId: "o1", type: "log", id: "new1", ml: 500, at: "2026-11-11T13:55:00Z", day: "2026-11-11", goalMl: 2000 },
    { opId: "o2", type: "remove", id: "e4" },
  ];
  const model = build({ outbox });
  assert.equal(model.people[0].totalMl, 1000);
  assert.equal(model.pendingCount, 2);
  const mine = model.feed.filter((f) => f.memberId === ME);
  assert.deepEqual(mine.map((f) => [f.id, f.pending]), [["new1", true], ["e3", false]]);
});

test("applyOutbox does not duplicate a drink the server already has", () => {
  const entries = [{ id: "a", member_id: ME, ml: 250, goal_ml: 2000, at: "2026-11-11T08:00:00Z", day: "2026-11-11" }];
  const outbox = [{ opId: "o", type: "log", id: "a", ml: 250, at: "2026-11-11T08:00:00Z", day: "2026-11-11", goalMl: 2000 }];
  const merged = applyOutbox(entries, outbox, ME);
  assert.equal(merged.length, 1);
  assert.notEqual(merged, entries, "returns a new array");
});

test("a drink logged then removed while offline never appears", () => {
  const outbox = [
    { opId: "o1", type: "log", id: "tmp", ml: 500, at: "2026-11-11T13:55:00Z", day: "2026-11-11", goalMl: 2000 },
    { opId: "o2", type: "remove", id: "tmp" },
  ];
  assert.deepEqual(applyOutbox([], outbox, ME), []);
});

test("the feed lists everyone's drinks today, newest first", () => {
  const model = build();
  assert.deepEqual(model.feed.map((f) => f.id), ["s3", "e4", "e3"]);
  assert.equal(model.feed[0].memberId, SAM);
});

test("past days keep the goal they were logged under", () => {
  const model = build();
  const me = model.people[0];
  // Nov 8: 1800 against a 1500 goal counts as met even though the goal is 2000 now.
  // Nov 9 and 10 met from entries. Today (750) is still open, so the run is 8, 9, 10.
  assert.equal(me.streak, 3);
  // Sam: met Nov 8 and 9, missed Nov 10.
  assert.equal(model.people[1].streak, 0);
});

test("the team streak needs everyone to hit their goal on the same days", () => {
  const model = build();
  assert.equal(model.teamStreak, 0, "Sam missed yesterday");
  const solo = buildModel({
    pact: pactFixture({ members: pactFixture().members.filter((m) => m.id === ME) }),
    outbox: [], memberId: ME, now: NOW, deviceTz: TZ,
  });
  assert.equal(solo.teamStreak, null);
});

test("status labels read naturally", () => {
  assert.equal(statusLabel({ kind: "done", behindMl: 0 }, "ml", "en-US"), "Goal hit");
  assert.equal(statusLabel({ kind: "pace", behindMl: 0 }, "ml", "en-US"), "On pace");
  assert.equal(statusLabel({ kind: "idle", behindMl: 0 }, "ml", "en-US"), "Not started");
  assert.equal(statusLabel({ kind: "behind", behindMl: 500 }, "ml", "en-US"), "Behind 500 ml");
});

test("names are listed the way a person would say them", () => {
  assert.equal(listNames([]), "");
  assert.equal(listNames(["Sam"]), "Sam");
  assert.equal(listNames(["Sam", "Alex"]), "Sam and Alex");
  assert.equal(listNames(["Sam", "Alex", "Jo"]), "Sam, Alex and Jo");
  assert.equal(listNames(["Sam", "Alex", "Jo", "Ana"]), "Sam, Alex, Jo and Ana");
});

test("listing names leaves the list it was given alone", () => {
  const names = Object.freeze(["Sam", "Alex", "Jo"]);
  assert.equal(listNames(names), "Sam, Alex and Jo");
  assert.deepEqual(names, ["Sam", "Alex", "Jo"]);
});

// What two fetches in a row look like, as far as who is in the pact goes.
const MEMBER = Object.freeze({ me: { id: ME, name: "Mars" }, sam: { id: SAM, name: "Sam" }, ana: { id: "ana-id", name: "Ana" }, jo: { id: "jo-id", name: "Jo" } });
const roster = (id, ...who) => ({ id, me: ME, members: who.map((key) => MEMBER[key]) });

test("the first fetch on a device announces nothing", () => {
  assert.equal(pactChangeNotice(null, roster("pact-1", "me", "sam")), null);
  assert.equal(pactChangeNotice(undefined, roster("pact-1", "me")), null);
  assert.equal(pactChangeNotice(roster("pact-1", "me", "sam"), null), null);
});

test("a pact fetched for a different person is not compared with the last one", () => {
  const prev = roster("pact-1", "me", "sam");
  const next = { id: "pact-2", me: SAM, members: [MEMBER.sam, MEMBER.ana] };
  assert.equal(pactChangeNotice(prev, next), null);
  assert.equal(pactChangeNotice(prev, { ...prev, me: SAM }), null, "even in the same pact");
});

test("moving into a pact with other people names them", () => {
  assert.equal(pactChangeNotice(roster("pact-1", "me"), roster("pact-2", "sam", "me")), "You're now in a pact with Sam.");
  assert.equal(
    pactChangeNotice(roster("pact-1", "me"), roster("pact-2", "sam", "ana", "me", "jo")),
    "You're now in a pact with Sam, Ana and Jo.",
  );
  assert.equal(
    pactChangeNotice(roster("pact-1", "me", "sam"), roster("pact-2", "me", "ana")),
    "You're now in a pact with Ana.",
    "straight from one shared pact into another",
  );
});

test("moving into a pact alone says the log came along", () => {
  assert.equal(
    pactChangeNotice(roster("pact-1", "me", "sam"), roster("pact-2", "me")),
    "You're on your own now. Your log came with you.",
  );
});

test("someone joining the pact is announced by name", () => {
  assert.equal(pactChangeNotice(roster("pact-1", "me"), roster("pact-1", "me", "sam")), "Sam joined your pact.");
  assert.equal(
    pactChangeNotice(roster("pact-1", "me", "sam"), roster("pact-1", "me", "sam", "ana", "jo")),
    "Ana and Jo joined your pact.",
  );
});

test("someone leaving the pact is announced by the name they had", () => {
  assert.equal(pactChangeNotice(roster("pact-1", "me", "sam"), roster("pact-1", "me")), "Sam is no longer in the pact.");
  assert.equal(
    pactChangeNotice(roster("pact-1", "me", "sam", "ana", "jo"), roster("pact-1", "me", "jo")),
    "Sam and Ana are no longer in the pact.",
  );
});

test("when one person joins as another leaves, the arrival is what gets announced", () => {
  assert.equal(pactChangeNotice(roster("pact-1", "me", "sam"), roster("pact-1", "me", "ana")), "Ana joined your pact.");
});

test("the same people in the same pact is nothing to announce", () => {
  assert.equal(pactChangeNotice(roster("pact-1", "me", "sam"), roster("pact-1", "me", "sam")), null);
  assert.equal(pactChangeNotice(roster("pact-1", "me"), roster("pact-1", "me")), null);
  assert.equal(pactChangeNotice(roster("pact-1", "me", "sam"), roster("pact-1", "sam", "me")), null, "order does not matter");
});

test("a friend changing their name, or new drinks arriving, is not a change of people", () => {
  const prev = { ...pactFixture(), id: "pact-1", me: ME };
  const next = {
    ...prev,
    rev: prev.rev + 1,
    members: prev.members.map((m) => (m.id === SAM ? { ...m, name: "Sammy", goal_ml: 3000 } : m)),
    entries: [...prev.entries, { id: "s9", member_id: SAM, ml: 300, goal_ml: 3000, at: "2026-11-11T13:45:00Z", day: "2026-11-11" }],
  };
  assert.equal(pactChangeNotice(prev, next), null);
});

test("the shared streak waits for a friend whose day is still open in another time zone", () => {
  const goal = 2000;
  const members = [
    { id: ME, name: "Mars", goal_ml: goal, tz: "Australia/Sydney", joined_at: "1", nudged_by: null, nudged_at: null },
    { id: SAM, name: "Sam", goal_ml: goal, tz: "Europe/London", joined_at: "2", nudged_by: null, nudged_at: null },
  ];
  const days = [];
  for (let d = 1; d <= 6; d++) for (const id of [ME, SAM]) days.push({ member_id: id, day: `2026-12-0${d}`, total_ml: goal, goal_ml: goal });
  const drink = (id, member_id, ml, at, day) => ({ id, member_id, ml, goal_ml: goal, at, day });
  const entries = [
    drink("1", ME, 2000, "2026-12-07T05:00:00Z", "2026-12-07"), drink("2", SAM, 2000, "2026-12-07T15:00:00Z", "2026-12-07"),
    drink("3", ME, 2000, "2026-12-08T05:00:00Z", "2026-12-08"), drink("4", SAM, 1500, "2026-12-08T15:00:00Z", "2026-12-08"),
  ];
  // 08:00 on the 9th in Sydney is 21:00 on the 8th in London: Sam can still make the 8th.
  const model = buildModel({
    pact: pactFixture({ recentFrom: "2026-12-07", members, days, entries }),
    outbox: [], memberId: ME, now: new Date("2026-12-08T21:00:00Z"), deviceTz: "Australia/Sydney",
  });
  assert.equal(model.teamStreak, 7);
});

// ---------- past days ----------

const past = (extra = {}) => buildHistory({ pact: pactFixture(), outbox: [], memberId: ME, now: NOW, deviceTz: TZ, days: 7, ...extra });

test("without data there is no history", () => {
  const history = past({ pact: null });
  assert.equal(history.ready, false);
  assert.deepEqual(history.days, []);
});

test("history lists each day, oldest first, ending today", () => {
  const { days } = past();
  assert.deepEqual(days.map((d) => d.key), [
    "2026-11-05", "2026-11-06", "2026-11-07", "2026-11-08", "2026-11-09", "2026-11-10", "2026-11-11",
  ]);
  assert.deepEqual(days.map((d) => d.isToday), [false, false, false, false, false, false, true]);
  assert.deepEqual(days.map((d) => d.people[0].totalMl), [0, 2000, 0, 1800, 2000, 2100, 750]);
  assert.deepEqual(days.map((d) => d.people[1].totalMl), [0, 0, 0, 2500, 2500, 1000, 750]);
  assert.equal(days[3].totalMl, 4300);
});

test("a past day is judged against the goal it had", () => {
  assert.equal(past().days[3].people[0].met, true, "1800 against the 1500 goal in force then, though it is 2000 now");
});

test("history sums each person and the pact together", () => {
  const { people, togetherMl } = past();
  assert.deepEqual(people.map((p) => [p.name, p.isMe, p.totalMl]), [["Mars", true, 8650], ["Sam", false, 6750]]);
  assert.equal(togetherMl, 15400);
});

test("averages and goal counts start at the first drink and leave an unfinished today out", () => {
  const { people: [me, sam], firstKey } = past();
  assert.equal(firstKey, "2026-11-06");
  assert.equal(me.averageMl, 7900 / 5, "the 6th to the 10th, with the empty 7th counted");
  assert.deepEqual([me.metDays, me.countedDays], [4, 5]);
  assert.equal(sam.averageMl, 6000 / 3);
  assert.deepEqual([sam.metDays, sam.countedDays], [2, 3]);
});

test("today counts towards the goal once it is reached, with unsent drinks included", () => {
  const outbox = [{ opId: "o", type: "log", id: "n", ml: 1250, at: "2026-11-11T13:55:00Z", day: "2026-11-11", goalMl: 2000 }];
  const [me] = past({ outbox }).people;
  assert.equal(me.totalMl, 9900);
  assert.equal(me.averageMl, 7900 / 5, "still not part of the average");
  assert.deepEqual([me.metDays, me.countedDays], [5, 6]);
});

test("a shorter range still knows about the first drink before it", () => {
  const history = past({ days: 2 });
  assert.equal(history.days.length, 2);
  assert.equal(history.firstKey, "2026-11-06");
  assert.equal(history.people[0].averageMl, 2100);
});

test("ten weeks fit in what the phone is sent, and no more is shown", () => {
  assert.equal(past({ days: 70 }).days[0].key, "2026-09-03");
  assert.equal(past({ days: 500 }).days.length, 70);
});

test("someone who has not logged anything has no average", () => {
  const history = past({ pact: pactFixture({ days: [], entries: [] }) });
  assert.equal(history.firstKey, null);
  assert.equal(history.togetherMl, 0);
  assert.deepEqual(history.people.map((p) => [p.averageMl, p.countedDays]), [[null, 0], [null, 0]]);
});

test("a day that is not over yet for a friend in a zone behind is left out of their average", () => {
  // Already the 12th in Amsterdam, still the 11th in New York.
  const sam = past({ now: new Date("2026-11-12T03:00:00Z") }).people[1];
  assert.equal(sam.averageMl, 6000 / 3);
  assert.deepEqual([sam.metDays, sam.countedDays], [2, 3]);
});

test("friends on different dates: every drink is listed, and nobody's running day counts as missed", () => {
  // Already the 12th in Amsterdam, still the 11th in New York.
  const now = new Date("2026-11-12T03:00:00Z");
  const phases = (day) => day.people.map((p) => [p.id, p.phase]);
  const mine = past({ now });
  assert.deepEqual(phases(mine.days.at(-1)), [[ME, "open"], [SAM, "ahead"]]);
  assert.deepEqual(phases(mine.days.at(-2)), [[ME, "over"], [SAM, "open"]]);

  // Sam's phone sees the 12th too, though it is not the 12th there yet.
  const sams = past({ now, memberId: SAM, deviceTz: "America/New_York" });
  assert.equal(sams.days.at(-1).key, "2026-11-12");
  assert.deepEqual(sams.days.map((d) => d.isToday).slice(-2), [true, false]);
  assert.deepEqual(phases(sams.days.at(-1)), [[SAM, "ahead"], [ME, "open"]]);
});
