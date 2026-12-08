import { test, before } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createDatabase, rpc, asOwner } from "../dev/pg.mjs";

// Most tests share one database: each makes its own accounts, so they do not meet.
let db;
before(async () => { db = await createDatabase(); });

const now = () => new Date().toISOString();
const today = () => now().slice(0, 10);
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const UNUSED_CODE = "ABCDEFGHJK";
const ROLES = ["anon", "authenticated"];
const TABLES = ["drinks", "goal_changes", "members", "pacts", "removed_drinks"];

// Every public function, with arguments it would accept from a signed-in person.
const CALLS = {
  wp_setup: { p_name: "Mars", p_goal_ml: 2000, p_tz: "UTC" },
  wp_get_pact: { p_since: null, p_recent_from: null },
  wp_peek_invite: { p_code: UNUSED_CODE },
  wp_join: { p_code: UNUSED_CODE },
  wp_leave: {},
  wp_remove_member: { p_member: randomUUID() },
  wp_log_drink: { p_id: randomUUID(), p_ml: 250, p_at: now(), p_day: today() },
  wp_remove_drink: { p_id: randomUUID() },
  wp_update_member: { p_name: "Mars", p_goal_ml: 2000, p_tz: "UTC", p_day: null },
  wp_send_nudge: { p_to: randomUUID() },
  wp_clear_nudge: {},
  wp_delete_account: {},
};
const V3_FUNCTIONS = Object.keys(CALLS).sort();
const NEEDS_PROFILE = V3_FUNCTIONS.filter((f) => !["wp_setup", "wp_peek_invite", "wp_delete_account"].includes(f));

let userCount = 0;
async function newUser(d) {
  const email = `user${++userCount}@example.test`;
  return (await asOwner(d, "insert into auth.users (email, password_hash) values ($1,'x') returning id", [email])).rows[0].id;
}
const getPact = (d, userId, extra = {}) =>
  rpc(d, "wp_get_pact", { p_since: daysAgo(70), p_recent_from: daysAgo(2), ...extra }, userId);
/** A new account with a profile. `pact` is what they saw right after setting up. */
async function setUp(d, name = "Mars", goal = 2000) {
  const userId = await newUser(d);
  await rpc(d, "wp_setup", { p_name: name, p_goal_ml: goal, p_tz: "Europe/Amsterdam" }, userId);
  const pact = await getPact(d, userId);
  return { userId, pact, me: pact.me, code: pact.invite_code };
}
const join = (d, person, code) => rpc(d, "wp_join", { p_code: code }, person.userId);
/** Several people in one pact: the first sets it up and the rest join with their invite. */
async function pactOf(d, ...names) {
  const people = [];
  for (const name of names) {
    const person = await setUp(d, name);
    if (people.length > 0) await join(d, person, people[0].code);
    people.push(person);
  }
  return people;
}
async function log(d, userId, { ml = 250, id = randomUUID(), day = today(), at = now() } = {}) {
  await rpc(d, "wp_log_drink", { p_id: id, p_ml: ml, p_at: at, p_day: day }, userId);
  return id;
}
const peek = (d, code, userId = null) => rpc(d, "wp_peek_invite", { p_code: code }, userId);
const nudge = (d, from, to) => rpc(d, "wp_send_nudge", { p_to: to.me }, from.userId);
const nudgeOn = (pact, person) => [member(pact, person).nudged_by, member(pact, person).nudged_at];
/** Sorted: members come in join order, and two joins can share a millisecond here. */
const names = (pact) => pact.members.map((m) => m.name).sort();
const member = (pact, person) => pact.members.find((m) => m.id === person.me);
const ids = (list) => list.map((x) => x.id);
const rows = async (d, sql, params) => (await asOwner(d, sql, params)).rows;
const count = async (d, table, where = "true", params = []) => (await rows(d, `select count(*)::int as n from ${table} where ${where}`, params))[0].n;
const rejects = (promise, message) => assert.rejects(promise, (e) => { assert.equal(e.message, message); return true; });
const denied = (promise) => assert.rejects(promise, (e) => { assert.equal(e.code, "42501"); return true; });
const asRole = (d, role, sql) => d.transaction(async (tx) => { await tx.exec(`set local role ${role}`); return tx.query(sql); });
const publicFunctions = async (d) => (await rows(d,
  "select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname like 'wp\\_%' order by 1",
)).map((r) => r.proname);

// ---------- access ----------
test("without a login every function except the invite peek is refused", async () => {
  assert.deepEqual(await publicFunctions(db), V3_FUNCTIONS, "this test must know every public function");
  for (const fn of V3_FUNCTIONS.filter((f) => f !== "wp_peek_invite")) await denied(rpc(db, fn, CALLS[fn], null));
  await rejects(peek(db, UNUSED_CODE), "wp_not_found");
});

test("neither API role can read the tables or call the private helpers directly", async () => {
  for (const role of ROLES) for (const table of TABLES) await denied(asRole(db, role, `select * from water_pact.${table}`));
  const helpers = await rows(db,
    "select p.proname, p.pronargs from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'water_pact'");
  assert.ok(helpers.length > 0);
  for (const role of ROLES) for (const h of helpers) await denied(asRole(db, role, `select water_pact.${h.proname}(${Array(h.pronargs).fill("null").join(", ")})`));
});

test("row level security is on for every table", async () => {
  const tables = await rows(db,
    "select c.relname, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'water_pact' and c.relkind = 'r' order by 1");
  assert.deepEqual(tables, TABLES.map((relname) => ({ relname, relrowsecurity: true })));
});

// ---------- wp_setup ----------
test("setting up gives the account exactly one member and one pact of its own", async () => {
  const fresh = await createDatabase();
  const mars = await setUp(fresh, "Mars", 2100);
  assert.deepEqual([await count(fresh, "water_pact.members"), await count(fresh, "water_pact.pacts")], [1, 1]);
  assert.match(mars.code, /^[A-HJKMNP-Z2-9]{10}$/);
  assert.deepEqual(mars.pact.members.map((m) => [m.id, m.name, m.goal_ml, m.tz]), [[mars.me, "Mars", 2100, "Europe/Amsterdam"]]);
});

test("setup trims the name, collapses white space and strips invisible characters", async () => {
  assert.deepEqual(names((await setUp(db, "  Mars \t\n  W  ")).pact), ["Mars W"]);
  assert.deepEqual(names((await setUp(db, "\uFEFFMa\u200Brs\u202E\u0007\u2060")).pact), ["Mars"]);
});

test("setup strips bidi isolates and soft hyphens from the name too", async () => {
  assert.deepEqual(names((await setUp(db, "Ma\u00ADrs\u2066\u2069")).pact), ["Mars"]);
});

test("setup rejects bad names and goals", async () => {
  const userId = await newUser(db);
  const bad = [[null, 2000], ["", 2000], ["   ", 2000], ["\u200B\u200B", 2000], ["x".repeat(25), 2000], ["x".repeat(5000), 2000],
    ["Mars", 499], ["Mars", 8001], ["Mars", null]];
  for (const [p_name, p_goal_ml] of bad) await rejects(rpc(db, "wp_setup", { p_name, p_goal_ml, p_tz: "UTC" }, userId), "wp_invalid");
  assert.equal(await count(db, "water_pact.members", "user_id = $1", [userId]), 0);
  await rpc(db, "wp_setup", { p_name: "x".repeat(24), p_goal_ml: 500, p_tz: "UTC" }, userId);
  await rpc(db, "wp_setup", { p_name: "Sam", p_goal_ml: 8000, p_tz: "UTC" }, await newUser(db));
});

test("a bad time zone becomes UTC", async () => {
  for (const p_tz of [null, "", "Not a zone!", "'; drop table x; --", "x".repeat(65), "Foo/Bar", "Mars/Olympus_Mons"]) {
    const userId = await newUser(db);
    await rpc(db, "wp_setup", { p_name: "Mars", p_goal_ml: 2000, p_tz }, userId);
    assert.equal((await getPact(db, userId)).members[0].tz, "UTC", `time zone ${JSON.stringify(p_tz)}`);
  }
});

test("calling setup twice changes nothing", async () => {
  const mars = await setUp(db, "Mars", 2000);
  await rpc(db, "wp_setup", { p_name: "Impostor", p_goal_ml: 3000, p_tz: "Asia/Tokyo" }, mars.userId);
  assert.deepEqual(await getPact(db, mars.userId), mars.pact);
  assert.equal(await count(db, "water_pact.members", "user_id = $1", [mars.userId]), 1);
});

test("a signed-in account with no profile is told so by everything that needs one", async () => {
  const userId = await newUser(db);
  for (const fn of NEEDS_PROFILE) await rejects(rpc(db, fn, CALLS[fn], userId), "wp_no_profile");
});

// ---------- wp_get_pact ----------
test("a pact answer has the agreed shape", async () => {
  const { pact } = await setUp(db);
  assert.deepEqual(Object.keys(pact).sort(), ["days", "entries", "invite_code", "me", "members", "pact_id", "recent_from", "rev", "since"]);
  assert.deepEqual(Object.keys(pact.members[0]).sort(), ["goal_ml", "id", "joined_at", "name", "nudged_at", "nudged_by", "tz"]);
  assert.deepEqual([pact.since, pact.recent_from, pact.days, pact.entries], [daysAgo(70), daysAgo(2), [], []]);
});

test("me is the caller's own member id and differs per caller", async () => {
  const [mars, sam] = await pactOf(db, "Mars", "Sam");
  const [asMars, asSam] = [await getPact(db, mars.userId), await getPact(db, sam.userId)];
  assert.deepEqual(await rows(db, "select id from water_pact.members where user_id = $1", [mars.userId]), [{ id: asMars.me }]);
  assert.notEqual(asMars.me, asSam.me);
  assert.deepEqual([asMars.invite_code, asSam.invite_code, asSam.pact_id, asSam.members], [mars.code, sam.code, asMars.pact_id, asMars.members]);
});

test("unchanged is answered only when both the pact id and the revision match", async () => {
  const mars = await setUp(db);
  const { pact_id, rev } = mars.pact;
  assert.deepEqual(await getPact(db, mars.userId, { p_pact: pact_id, p_rev: rev }), { pact_id, rev, unchanged: true });
  for (const known of [{ p_pact: randomUUID(), p_rev: rev }, { p_pact: pact_id, p_rev: rev + 1 }, { p_rev: rev }, { p_pact: pact_id }]) {
    assert.deepEqual(await getPact(db, mars.userId, known), mars.pact, JSON.stringify(known));
  }
});

test("recent days come back drink by drink and older days as totals", async () => {
  const mars = await setUp(db);
  await log(db, mars.userId, { ml: 500, day: daysAgo(5) });
  await log(db, mars.userId, { ml: 750, day: daysAgo(5) });
  const at = now();
  const id = await log(db, mars.userId, { ml: 300, day: daysAgo(1), at });
  const pact = await getPact(db, mars.userId);
  assert.ok(pact.rev > mars.pact.rev);
  assert.deepEqual(pact.days, [{ member_id: mars.me, day: daysAgo(5), total_ml: 1250, goal_ml: 2000 }]);
  assert.deepEqual(pact.entries.map((e) => ({ ...e, at: Date.parse(e.at) })),
    [{ id, member_id: mars.me, ml: 300, goal_ml: 2000, at: Date.parse(at), day: daysAgo(1) }]);
  const wider = await getPact(db, mars.userId, { p_recent_from: daysAgo(6) });
  assert.deepEqual([wider.days, wider.entries.map((e) => e.ml).sort()], [[], [300, 500, 750]]);
});

test("a member never sees another pact's data", async () => {
  const [mars, sam] = await pactOf(db, "Mars", "Sam");
  const stranger = await setUp(db, "Stranger");
  await log(db, stranger.userId);
  await log(db, stranger.userId, { day: daysAgo(5) });
  const mine = await log(db, sam.userId);
  const pact = await getPact(db, mars.userId);
  assert.deepEqual([names(pact), ids(pact.entries), pact.days], [["Mars", "Sam"], [mine], []]);
  assert.ok(!JSON.stringify(pact).includes(stranger.me));
});

// ---------- wp_peek_invite ----------
test("an invite can be peeked at without a login and names the inviter first", async () => {
  const [mars, sam, kim] = await pactOf(db, "Mars", "Sam", "Kim");
  const answer = await peek(db, kim.code);
  assert.deepEqual([Object.keys(answer).sort(), answer.full, answer.joined], [["full", "joined", "names"], false, false]);
  const firstThenRest = async (p) => { const [first, ...rest] = (await peek(db, p.code)).names; return [first, ...rest.sort()]; };
  assert.deepEqual([await firstThenRest(kim), await firstThenRest(sam), await firstThenRest(mars)],
    [["Kim", "Mars", "Sam"], ["Sam", "Kim", "Mars"], ["Mars", "Kim", "Sam"]]);
});

test("an unknown invite is not found, whether peeking or joining", async () => {
  const mars = await setUp(db);
  for (const code of [UNUSED_CODE, "nope", "", null, "Z".repeat(5000)]) {
    await rejects(peek(db, code), "wp_not_found");
    await rejects(join(db, mars, code), "wp_not_found");
  }
});

test("invite codes may be typed in lower case and with dashes or spaces", async () => {
  const [mars, sam] = [await setUp(db), await setUp(db, "Sam")];
  const typed = ` ${mars.code.toLowerCase().replace(/^(.{5})/, "$1-")} `;
  assert.deepEqual((await peek(db, typed)).names, ["Mars"]);
  await join(db, sam, typed);
  assert.equal((await getPact(db, sam.userId)).pact_id, mars.pact.pact_id);
});

test("joined is true only for a signed-in caller already in that pact", async () => {
  const [mars, sam] = await pactOf(db, "Mars", "Sam");
  const callers = [null, (await setUp(db, "Stranger")).userId, await newUser(db), sam.userId, mars.userId];
  const answers = [];
  for (const userId of callers) answers.push((await peek(db, mars.code, userId)).joined);
  assert.deepEqual(answers, [false, false, false, true, true]);
});

test("an invite shows as full at eight people", async () => {
  const [host] = await pactOf(db, "Host", "B", "C", "D", "E", "F", "G");
  assert.equal((await peek(db, host.code)).full, false);
  await join(db, await setUp(db, "H"), host.code);
  assert.equal((await peek(db, host.code)).full, true);
});

// ---------- wp_join ----------
test("joining moves you into the inviter's pact and your earlier drinks come with you", async () => {
  const [mars, sam] = [await setUp(db), await setUp(db, "Sam")];
  const drink = await log(db, sam.userId, { ml: 400 });
  await join(db, sam, mars.code);
  const [asMars, asSam] = [await getPact(db, mars.userId), await getPact(db, sam.userId)];
  assert.deepEqual([asSam.pact_id, asSam.me, asSam.invite_code], [mars.pact.pact_id, sam.me, sam.code]);
  assert.ok(asMars.rev > mars.pact.rev, "the inviter's phone must notice");
  assert.deepEqual(names(asMars), ["Mars", "Sam"]);
  assert.deepEqual(asMars.entries.map((e) => [e.id, e.member_id, e.ml]), [[drink, sam.me, 400]]);
});

test("the pact you leave behind is deleted when empty and kept, with a new revision, when others remain", async () => {
  const [mars, sam] = await pactOf(db, "Mars", "Sam");
  assert.equal(await count(db, "water_pact.pacts", "id = $1", [sam.pact.pact_id]), 0);
  const before = await getPact(db, mars.userId);
  await join(db, sam, (await setUp(db, "Kim")).code);
  const after = await getPact(db, mars.userId);
  assert.deepEqual([after.pact_id, names(after)], [before.pact_id, ["Mars"]]);
  assert.ok(after.rev > before.rev);
});

test("joining your own invite or a pact you are already in changes nothing", async () => {
  const [mars, sam] = await pactOf(db, "Mars", "Sam");
  const before = await getPact(db, sam.userId);
  await join(db, sam, sam.code);
  await join(db, sam, mars.code);
  assert.deepEqual(await getPact(db, sam.userId), before);
});

test("a ninth person is told the pact is full and stays where they were", async () => {
  const [host] = await pactOf(db, "Host", "B", "C", "D", "E", "F", "G", "H");
  const ninth = await setUp(db, "Ninth");
  await rejects(join(db, ninth, host.code), "wp_full");
  assert.deepEqual(await getPact(db, ninth.userId), ninth.pact);
  assert.equal((await getPact(db, host.userId)).members.length, 8);
});

test("the invite of someone who has since moved leads to the pact they are in now", async () => {
  const [mars, sam, kim] = [await setUp(db), await setUp(db, "Sam"), await setUp(db, "Kim")];
  await join(db, mars, sam.code);
  await join(db, kim, mars.code);
  const pact = await getPact(db, kim.userId);
  assert.deepEqual([pact.pact_id, names(pact)], [sam.pact.pact_id, ["Kim", "Mars", "Sam"]]);
});

test("moving clears nudges to and from the mover and leaves the others alone", async () => {
  const [a, b, c, e] = await pactOf(db, "A", "B", "C", "E");
  for (const [from, to] of [[a, b], [b, c], [a, e]]) await nudge(db, from, to);
  await join(db, b, (await setUp(db, "Elsewhere")).code);
  const stayed = await getPact(db, a.userId);
  assert.deepEqual([nudgeOn(await getPact(db, b.userId), b), nudgeOn(stayed, c)], [[null, null], [null, null]]);
  assert.equal(nudgeOn(stayed, e)[0], a.me);
});

test("one account never has two member rows", async () => {
  const [mars, sam] = [await setUp(db), await setUp(db, "Sam")];
  await join(db, mars, sam.code);
  await rpc(db, "wp_setup", CALLS.wp_setup, mars.userId);
  await rpc(db, "wp_leave", {}, mars.userId);
  await join(db, mars, sam.code);
  assert.equal(await count(db, "water_pact.members", "user_id = $1", [mars.userId]), 1);
  const twin = "insert into water_pact.members (user_id, pact_id, invite_code, name, goal_ml) values ($1, $2, $3, 'Twin', 2000)";
  await assert.rejects(asOwner(db, twin, [mars.userId, sam.pact.pact_id, UNUSED_CODE]),
    (e) => { assert.equal(e.code, "23505"); assert.match(e.message, /members_user_id_key/); return true; });
});

// ---------- wp_leave and wp_remove_member ----------
/** Sam, who has logged a drink, shares a pact with Mars; `move` takes Sam out of it. */
async function movedOut(move) {
  const [mars, sam] = await pactOf(db, "Mars", "Sam");
  const drink = await log(db, sam.userId);
  const shared = await getPact(db, mars.userId);
  await move(mars, sam);
  const [own, left] = [await getPact(db, sam.userId), await getPact(db, mars.userId)];
  assert.notEqual(own.pact_id, shared.pact_id);
  assert.deepEqual([own.me, own.invite_code, ids(own.members), ids(own.entries)], [sam.me, sam.code, [sam.me], [drink]]);
  assert.deepEqual([left.pact_id, names(left), left.entries], [shared.pact_id, ["Mars"], []]);
  assert.ok(left.rev > shared.rev, "the pact left behind must notice");
}

test("leaving a shared pact moves you to a pact of your own with your drinks", async () => {
  await movedOut((mars, sam) => rpc(db, "wp_leave", {}, sam.userId));
});

test("leaving when you are alone does nothing", async () => {
  const mars = await setUp(db);
  await rpc(db, "wp_leave", {}, mars.userId);
  assert.deepEqual(await getPact(db, mars.userId), mars.pact);
});

test("removing someone moves them to a pact of their own with their log", async () => {
  await movedOut((mars, sam) => rpc(db, "wp_remove_member", { p_member: sam.me }, mars.userId));
});

test("after a removal the old invite codes of those who stay stop working", async () => {
  const [mars, sam, kim] = await pactOf(db, "Mars", "Sam", "Kim");
  await rpc(db, "wp_remove_member", { p_member: kim.me }, mars.userId);
  const [marsNow, samNow, kimNow] = [await getPact(db, mars.userId), await getPact(db, sam.userId), await getPact(db, kim.userId)];
  assert.notEqual(marsNow.invite_code, mars.code);
  assert.notEqual(samNow.invite_code, sam.code);
  assert.match(marsNow.invite_code, /^[A-Z2-9]{10}$/);
  assert.equal(kimNow.invite_code, kim.code, "the removed person keeps their own code");
  for (const code of [mars.code, sam.code]) await rejects(join(db, kim, code), "wp_not_found");
  assert.deepEqual(names(marsNow), ["Mars", "Sam"]);
  // Being invited back with a new code still works.
  await join(db, kim, marsNow.invite_code);
  assert.deepEqual(names(await getPact(db, mars.userId)), ["Kim", "Mars", "Sam"]);
});

test("leaving does not change anyone's invite code", async () => {
  const [mars, sam] = await pactOf(db, "Mars", "Sam");
  await rpc(db, "wp_leave", {}, sam.userId);
  assert.equal((await getPact(db, mars.userId)).invite_code, mars.code);
  assert.equal((await getPact(db, sam.userId)).invite_code, sam.code);
});

test("you cannot remove yourself, a stranger, or nobody", async () => {
  const [mars] = await pactOf(db, "Mars", "Sam");
  const stranger = await setUp(db, "Stranger");
  for (const p_member of [mars.me, stranger.me, stranger.userId, null, randomUUID()]) {
    await rejects(rpc(db, "wp_remove_member", { p_member }, mars.userId), "wp_invalid");
  }
  assert.deepEqual(names(await getPact(db, mars.userId)), ["Mars", "Sam"]);
  assert.deepEqual(await getPact(db, stranger.userId), stranger.pact);
});

// ---------- drinks ----------
test("drink amounts, times and days are validated", async () => {
  const mars = await setUp(db);
  const hoursAhead = (h) => new Date(Date.now() + h * 3600000).toISOString();
  const bad = [{ ml: 9 }, { ml: 3001 }, { ml: null }, { id: null }, { at: null }, { day: null },
    { at: hoursAhead(-9 * 24 - 1) }, { at: hoursAhead(2 * 24 + 1) }, { day: daysAgo(9) }, { day: daysAgo(-3) }, { day: daysAgo(30) }];
  for (const drink of bad) await rejects(log(db, mars.userId, drink), "wp_invalid");
  const fine = [{ ml: 10 }, { ml: 3000 }, { day: daysAgo(8), at: hoursAhead(-8 * 24) }, { day: daysAgo(-2), at: hoursAhead(47) }];
  for (const drink of fine) await log(db, mars.userId, drink);
  assert.equal(await count(db, "water_pact.drinks", "member_id = $1", [mars.me]), fine.length);
});

test("logging the same drink id again, by anyone, stores it once and leaves it as it was", async () => {
  const [mars, sam] = await pactOf(db, "Mars", "Sam");
  const id = await log(db, mars.userId, { ml: 250 });
  await log(db, mars.userId, { ml: 900, id });
  await log(db, sam.userId, { ml: 900, id });
  assert.deepEqual((await getPact(db, mars.userId)).entries.map((e) => [e.id, e.member_id, e.ml]), [[id, mars.me, 250]]);
});

test("a day holds at most sixty drinks per person", async () => {
  const [mars, sam] = await pactOf(db, "Mars", "Sam");
  for (let i = 0; i < 60; i++) await log(db, mars.userId, { ml: 10 });
  await rejects(log(db, mars.userId, { ml: 10 }), "wp_limit");
  await log(db, mars.userId, { ml: 10, day: daysAgo(1) });
  await log(db, sam.userId, { ml: 10 });
});

test("retrying a drink that was already stored succeeds even on a full day", async () => {
  const mars = await setUp(db);
  let last;
  for (let i = 0; i < 60; i++) last = await log(db, mars.userId, { ml: 10 });
  await log(db, mars.userId, { ml: 10, id: last });
});

test("a past day keeps the goal in force then, while today follows a changed goal", async () => {
  const mars = await setUp(db, "Mars", 2000);
  const minutesAgo = (m) => new Date(Date.now() - m * 60000).toISOString();
  await log(db, mars.userId, { day: daysAgo(4), at: minutesAgo(4 * 1440) });
  await log(db, mars.userId, { ml: 100, at: minutesAgo(5) });
  await rpc(db, "wp_update_member", { p_name: "Mars", p_goal_ml: 3000, p_tz: "UTC" }, mars.userId);
  await log(db, mars.userId, { ml: 200 });
  await log(db, mars.userId, { day: daysAgo(4), at: minutesAgo(4 * 1440 - 1) });
  const pact = await getPact(db, mars.userId);
  assert.deepEqual(pact.entries.map((e) => [e.ml, e.goal_ml]), [[100, 3000], [200, 3000]]);
  assert.deepEqual(pact.days.map((d) => [d.total_ml, d.goal_ml]), [[500, 2000]], "a drink sent late keeps the goal that day already had");
});

test("logging a drink answers a nudge", async () => {
  const [mars, sam] = await pactOf(db, "Mars", "Sam");
  await nudge(db, mars, sam);
  await log(db, sam.userId);
  assert.deepEqual(nudgeOn(await getPact(db, mars.userId), sam), [null, null]);
});

test("only the owner of a drink can remove it", async () => {
  const [mars, sam] = await pactOf(db, "Mars", "Sam");
  const id = await log(db, mars.userId);
  await rpc(db, "wp_remove_drink", { p_id: id }, sam.userId);
  assert.deepEqual(ids((await getPact(db, mars.userId)).entries), [id]);
  await rpc(db, "wp_remove_drink", { p_id: id }, mars.userId);
  assert.deepEqual((await getPact(db, mars.userId)).entries, []);
});

test("a drink taken back stays gone when a late copy of it arrives", async () => {
  const mars = await setUp(db, "Mars");
  const at = now();
  const id = await log(db, mars.userId, { at });
  await rpc(db, "wp_remove_drink", { p_id: id }, mars.userId);
  // Another tab, or a retry, sends the same drink again after it was removed.
  assert.deepEqual(await rpc(db, "wp_log_drink", { p_id: id, p_ml: 250, p_at: at, p_day: today() }, mars.userId), { ok: true, removed: true });
  assert.deepEqual((await getPact(db, mars.userId)).entries, []);
});

test("only drinks that were really removed are remembered, and only for ten days", async () => {
  const [mars, sam] = await pactOf(db, "Mars", "Sam");
  const samsDrink = await log(db, sam.userId);
  await rpc(db, "wp_remove_drink", { p_id: samsDrink }, mars.userId); // not Mars's to remove
  await rpc(db, "wp_remove_drink", { p_id: randomUUID() }, mars.userId); // never logged
  assert.equal(await count(db, "water_pact.removed_drinks", "member_id = $1", [mars.me]), 0);
  assert.deepEqual(ids((await getPact(db, sam.userId)).entries), [samsDrink]);

  const old = await log(db, mars.userId);
  await rpc(db, "wp_remove_drink", { p_id: old }, mars.userId);
  await asOwner(db, "update water_pact.removed_drinks set drink_at = now() - interval '11 days' where id = $1", [old]);
  await rpc(db, "wp_remove_drink", { p_id: await log(db, mars.userId) }, mars.userId);
  assert.equal(await count(db, "water_pact.removed_drinks", "id = $1", [old]), 0, "pruned once a copy would be refused anyway");
  assert.equal(await count(db, "water_pact.removed_drinks", "member_id = $1", [mars.me]), 1);
});

test("a drink dated ahead by a fast clock is remembered for as long as a copy of it could be taken", async () => {
  const mars = await setUp(db, "Mars");
  const ahead = new Date(Date.now() + 36 * 3600 * 1000).toISOString();
  const id = await log(db, mars.userId, { at: ahead });
  await rpc(db, "wp_remove_drink", { p_id: id }, mars.userId);
  // Ten days after it was removed, but the drink's own time is under nine days ago.
  await asOwner(db, "update water_pact.removed_drinks set removed_at = now() - interval '10 days 1 hour' where id = $1", [id]);
  await rpc(db, "wp_remove_drink", { p_id: await log(db, mars.userId) }, mars.userId);
  assert.equal(await count(db, "water_pact.removed_drinks", "id = $1", [id]), 1);
});

// ---------- profile and nudges ----------
test("a profile update changes name, goal and time zone for everyone in the pact", async () => {
  const [mars, sam] = await pactOf(db, "Mars", "Sam");
  const before = await getPact(db, sam.userId);
  await rpc(db, "wp_update_member", { p_name: "  Mars \u200B W ", p_goal_ml: 3000, p_tz: "Asia/Tokyo" }, mars.userId);
  const after = await getPact(db, sam.userId);
  assert.ok(after.rev > before.rev);
  assert.deepEqual([mars, sam].map((p) => member(after, p)).map((m) => [m.name, m.goal_ml, m.tz]), [["Mars W", 3000, "Asia/Tokyo"], ["Sam", 2000, "Europe/Amsterdam"]]);
  for (const [p_name, p_goal_ml, p_tz] of [["  ", 2000, "UTC"], ["x".repeat(25), 2000, "UTC"], ["Mars", 499, "UTC"], ["Mars", null, "UTC"]]) {
    await rejects(rpc(db, "wp_update_member", { p_name, p_goal_ml, p_tz }, mars.userId), "wp_invalid");
  }
  assert.deepEqual(await getPact(db, sam.userId), after);
  await rpc(db, "wp_update_member", { p_name: "Mars", p_goal_ml: 3000, p_tz: "Not a zone!" }, mars.userId);
  assert.equal(member(await getPact(db, mars.userId), mars).tz, "UTC");
  // Looks like a zone but is not one: saved as UTC rather than failing the whole change.
  await rpc(db, "wp_update_member", { p_name: "Mars", p_goal_ml: 3100, p_tz: "Foo/Bar" }, mars.userId);
  assert.deepEqual([member(await getPact(db, mars.userId), mars)].map((m) => [m.goal_ml, m.tz]), [[3100, "UTC"]]);
});

test("a nudge lands on the friend with who sent it and when", async () => {
  const [mars, sam] = await pactOf(db, "Mars", "Sam");
  const before = await getPact(db, sam.userId);
  await nudge(db, mars, sam);
  const after = await getPact(db, sam.userId);
  assert.ok(after.rev > before.rev);
  assert.equal(nudgeOn(after, sam)[0], mars.me);
  assert.ok(Math.abs(Date.parse(nudgeOn(after, sam)[1]) - Date.now()) < 60000);
  assert.deepEqual(nudgeOn(after, mars), [null, null]);
});

test("a nudge can only go to someone else in the same pact", async () => {
  const [mars] = await pactOf(db, "Mars", "Sam");
  const stranger = await setUp(db, "Stranger");
  for (const p_to of [mars.me, stranger.me, null, randomUUID()]) await rejects(rpc(db, "wp_send_nudge", { p_to }, mars.userId), "wp_invalid");
  assert.deepEqual(await getPact(db, stranger.userId), stranger.pact);
});

test("clearing a nudge removes only your own", async () => {
  const [mars, sam, kim] = await pactOf(db, "Mars", "Sam", "Kim");
  await nudge(db, mars, sam);
  await nudge(db, mars, kim);
  await rpc(db, "wp_clear_nudge", {}, sam.userId);
  const pact = await getPact(db, mars.userId);
  assert.deepEqual([nudgeOn(pact, sam), nudgeOn(pact, kim)[0]], [[null, null], mars.me]);
});

// ---------- wp_delete_account ----------
test("deleting an account removes the member, their drinks and the login", async () => {
  const [mars, sam] = await pactOf(db, "Mars", "Sam");
  await log(db, sam.userId);
  await rpc(db, "wp_delete_account", {}, sam.userId);
  assert.equal(await count(db, "water_pact.members", "id = $1 or user_id = $2", [sam.me, sam.userId]), 0);
  assert.equal(await count(db, "water_pact.drinks", "member_id = $1", [sam.me]), 0);
  assert.equal(await count(db, "auth.users", "id = $1", [sam.userId]), 0);
  await rejects(getPact(db, sam.userId), "wp_no_profile");
  await rejects(peek(db, sam.code), "wp_not_found");
});

test("deleting an account keeps a pact others are still in and deletes one left empty", async () => {
  const [mars, sam] = await pactOf(db, "Mars", "Sam");
  const before = await getPact(db, mars.userId);
  await rpc(db, "wp_delete_account", {}, sam.userId);
  const after = await getPact(db, mars.userId);
  assert.deepEqual([after.pact_id, names(after)], [before.pact_id, ["Mars"]]);
  assert.ok(after.rev > before.rev, "the others' phones must notice");
  await rpc(db, "wp_delete_account", {}, mars.userId);
  assert.equal(await count(db, "water_pact.pacts", "id = $1", [before.pact_id]), 0);
});

test("a nudge from a deleted account is cleared completely", async () => {
  const [mars, sam] = await pactOf(db, "Mars", "Sam");
  await nudge(db, mars, sam);
  await rpc(db, "wp_delete_account", {}, mars.userId);
  assert.deepEqual(nudgeOn(await getPact(db, sam.userId), sam), [null, null]);
});

test("a login that outlived its deleted account cannot set up again", async () => {
  const mars = await setUp(db, "Mars");
  await rpc(db, "wp_delete_account", {}, mars.userId);
  await assert.rejects(
    rpc(db, "wp_setup", { p_name: "Mars", p_goal_ml: 2000, p_tz: "UTC" }, mars.userId),
    /wp_auth/);
  await assert.rejects(getPact(db, mars.userId), /wp_no_profile/);
});

// ---------- upgrade from version 2 ----------
// The last commit whose supabase/schema.sql is version 2 (device keys, no accounts).
const V2_COMMIT = "8070ff281957f4dd1f44bb1f237747fc1a15ab37";
const REPO = fileURLToPath(new URL("..", import.meta.url));
const v2Sql = () => execFileSync("git", ["show", `${V2_COMMIT}:supabase/schema.sql`], { cwd: REPO, encoding: "utf8" });
const v3Sql = () => readFile(new URL("../supabase/schema.sql", import.meta.url), "utf8");
const V2_TABLES = ["drinks", "link_codes", "member_keys", "members", "pacts"];
const tablesIn = async (d, schema) =>
  (await rows(d, "select tablename from pg_tables where schemaname = $1 order by 1", [schema])).map((r) => r.tablename);

/** A version 2 database with one pact, member, device key, drink and link code, upgraded to version 3. */
async function upgradedFromV2() {
  const d = await createDatabase({ schemaSql: v2Sql() });
  const old = await rpc(d, "wp_create_pact", { p_name: "Mars", p_goal_ml: 2000, p_tz: "UTC" });
  const who = { p_member_id: old.member_id, p_key: old.member_key };
  await rpc(d, "wp_log_drink", { ...who, p_id: randomUUID(), p_ml: 250, p_at: now(), p_day: today() });
  await rpc(d, "wp_create_link_code", who);
  await d.exec(await v3Sql());
  return d;
}

test("upgrading sets the version 2 tables aside with their rows, starts version 3 empty and drops the old functions", async () => {
  const d = await upgradedFromV2();
  assert.deepEqual([await tablesIn(d, "water_pact_v2"), await tablesIn(d, "water_pact")], [V2_TABLES, TABLES]);
  for (const table of V2_TABLES) assert.equal(await count(d, `water_pact_v2.${table}`), 1, table);
  for (const table of TABLES) assert.equal(await count(d, `water_pact.${table}`), 0, table);
  for (const role of ROLES) for (const table of V2_TABLES) await denied(asRole(d, role, `select * from water_pact_v2.${table}`));
  assert.deepEqual(await publicFunctions(d), V3_FUNCTIONS);
  for (const userId of [null, await newUser(d)]) {
    await assert.rejects(rpc(d, "wp_create_pact", CALLS.wp_setup, userId), (e) => { assert.equal(e.code, "42883"); return true; });
  }
});

test("the schema can be applied again after an upgrade and keeps the version 3 data", async () => {
  const d = await upgradedFromV2();
  const mars = await setUp(d);
  const drink = await log(d, mars.userId);
  await d.exec(await v3Sql());
  const pact = await getPact(d, mars.userId);
  assert.deepEqual([pact.me, pact.invite_code, names(pact), ids(pact.entries)], [mars.me, mars.code, ["Mars"], [drink]]);
  for (const table of V2_TABLES) assert.equal(await count(d, `water_pact_v2.${table}`), 1, table);
  assert.deepEqual(await publicFunctions(d), V3_FUNCTIONS);
  await denied(rpc(d, "wp_get_pact", CALLS.wp_get_pact, null));
});

// ---------- several callers at once ----------
test("calls from different people at the same time each get their own answer", async () => {
  const people = await Promise.all(["A", "B", "C", "D", "E", "F"].map((name) => setUp(db, name)));
  await Promise.all(people.map((p, i) => log(db, p.userId, { ml: 100 + i })));
  const answers = await Promise.all(people.map((p) => getPact(db, p.userId)));
  assert.deepEqual(answers.map((a) => [a.me, a.pact_id, a.invite_code, names(a)]), people.map((p) => [p.me, p.pact.pact_id, p.code, names(p.pact)]));
  assert.deepEqual(answers.map((a) => a.entries.map((e) => [e.member_id, e.ml])), people.map((p, i) => [[p.me, 100 + i]]));
  assert.equal(new Set(answers.map((a) => a.me)).size, people.length);
});

test("names keep the zero-width joiners inside emoji and words", async () => {
  const emoji = "Sam \u{1F469}‍\u{1F4BB}";
  const word = "مهر‌ناز";
  assert.deepEqual(names((await setUp(db, emoji)).pact), [emoji]);
  assert.deepEqual(names((await setUp(db, word)).pact), [word]);
});

test("no-break and other wide spaces are spaces in a name too, so they cannot make a blank name", async () => {
  assert.deepEqual(names((await setUp(db, "\u00A0Sam\u202F\u00A0Lee\u2007")).pact), ["Sam Lee"]);
  for (const blank of ["\u00A0", "\u2007\u202F", "\u1680"]) {
    await rejects(rpc(db, "wp_setup", { p_name: blank, p_goal_ml: 2000, p_tz: "UTC" }, await newUser(db)), "wp_invalid");
  }
});

test("joiners at either end of a name are dropped, so a name of nothing but joiners is refused", async () => {
  assert.deepEqual(names((await setUp(db, "\u200DSam\u200C ")).pact), ["Sam"]);
  await rejects(rpc(db, "wp_setup", { p_name: "\u200D\u200C \u200D", p_goal_ml: 2000, p_tz: "UTC" }, await newUser(db)), "wp_invalid");
});

test("changing the goal changes it for today, so today is judged the same tomorrow, and not for yesterday", async () => {
  const mars = await setUp(db, "Mars", 3000);
  const day = (await rows(db, "select (now() at time zone 'Europe/Amsterdam')::date::text as d"))[0].d;
  const yesterday = (await rows(db, "select ((now() at time zone 'Europe/Amsterdam')::date - 1)::text as d"))[0].d;
  await rpc(db, "wp_update_member", { p_name: "Mars", p_goal_ml: 3000, p_tz: "Europe/Amsterdam" }, mars.userId);
  await log(db, mars.userId, { ml: 2200, day });
  await log(db, mars.userId, { ml: 500, day: yesterday });
  await rpc(db, "wp_update_member", { p_name: "Mars", p_goal_ml: 2000, p_tz: "Europe/Amsterdam" }, mars.userId);
  assert.deepEqual([await goalOf(mars, yesterday), await goalOf(mars, day)], [[3000, [3000]], [2000, [2000]]]);
});

const dayIn = async (offset) => (await rows(db, `select ((now() at time zone 'Europe/Amsterdam')::date + ${offset})::text as d`))[0].d;
const hoursFromNow = (h) => new Date(Date.now() + h * 3600 * 1000).toISOString();
const update = (person, goal, day, name = "Mars", d = db) =>
  rpc(d, "wp_update_member", { p_name: name, p_goal_ml: goal, p_tz: "Europe/Amsterdam", ...(day === undefined ? {} : { p_day: day }) }, person.userId);
/** The goal a day is judged against, as the phone is told: [from the day totals, from each drink of a recent day]. */
async function goalOf(person, day, d = db) {
  const older = await getPact(d, person.userId, { p_since: day, p_recent_from: await dayIn(3) });
  const recent = await getPact(d, person.userId, { p_since: day, p_recent_from: day });
  const total = older.days.find((x) => x.member_id === person.me && x.day === day);
  const each = recent.entries.filter((e) => e.member_id === person.me && e.day === day).map((e) => e.goal_ml);
  return [total ? total.goal_ml : null, [...new Set(each)]];
}

test("a drink sent late for an earlier day cannot change the goal that day is judged against", async () => {
  const mars = await setUp(db, "Mars", 2000);
  const yesterday = await dayIn(-1);
  await log(db, mars.userId, { ml: 1500, day: yesterday, at: hoursFromNow(-20) });
  await update(mars, 3000);
  await log(db, mars.userId, { ml: 1000, day: yesterday, at: hoursFromNow(-19) });
  assert.deepEqual(await goalOf(mars, yesterday), [2000, [2000]]);
  assert.deepEqual(await goalOf(mars, await dayIn(0)), [null, []]);
});

test("today follows a changed goal, whatever goal the drinks were logged under", async () => {
  const mars = await setUp(db, "Mars", 2000);
  const today = await dayIn(0);
  await log(db, mars.userId, { ml: 1500, day: today, at: hoursFromNow(-2) });
  await update(mars, 3000);
  await log(db, mars.userId, { ml: 250, day: today, at: hoursFromNow(-1) });
  assert.deepEqual(await goalOf(mars, today), [3000, [3000]]);
});

test("a goal change counts from the phone's own today, even when the server's date has moved on", async () => {
  const mars = await setUp(db, "Mars", 3000);
  const phoneToday = await dayIn(-1);
  await log(db, mars.userId, { ml: 1000, day: await dayIn(-2), at: hoursFromNow(-30) });
  await log(db, mars.userId, { ml: 1000, day: phoneToday, at: hoursFromNow(-0.5) });
  await update(mars, 2000, phoneToday);
  assert.deepEqual(await goalOf(mars, phoneToday), [2000, [2000]]);
  assert.deepEqual(await goalOf(mars, await dayIn(-2)), [3000, [3000]], "the day before keeps its goal");
  // A date far from the server's is ignored: the change counts from the server's today.
  await update(mars, 2500, "2001-01-01");
  assert.deepEqual(await goalOf(mars, phoneToday), [2000, [2000]]);
});

test("a phone whose clock is days off cannot rewrite the goals of days already judged", async () => {
  const mars = await setUp(db, "Mars", 2000);
  await update(mars, 2500);
  const twoDaysAgo = await dayIn(-2);
  await log(db, mars.userId, { ml: 1000, day: twoDaysAgo, at: hoursFromNow(-48) });
  await update(mars, 3000, await dayIn(-5));
  assert.deepEqual(await goalOf(mars, twoDaysAgo), [2000, [2000]]);
  assert.deepEqual(await rows(db, "select goal_ml from water_pact.goal_changes where member_id = $1 order by from_day", [mars.me]).then((r) => r.map((x) => x.goal_ml)), [2000, 3000], "the change counts from the server's today instead");
});

test("after a move to a time zone where the date is earlier, today still follows the goal as it is now", async () => {
  const mars = await setUp(db, "Mars", 2000);
  const today = await dayIn(0);
  // Changed to 3000 where it was already tomorrow.
  await asOwner(db, "update water_pact.members set goal_ml = 3000 where id = $1", [mars.me]);
  await asOwner(db, "insert into water_pact.goal_changes (member_id, from_day, goal_ml) values ($1, $2::date + 1, 3000)", [mars.me, today]);
  await log(db, mars.userId, { ml: 250, day: today });
  await update(mars, 3000, today);
  assert.deepEqual(await goalOf(mars, today), [3000, [3000]]);
  assert.deepEqual(await goalOf(mars, await dayIn(-1)), [null, []]);
});
test("a change from a phone dated ahead still counts for the server's today, for the person's other phones", async () => {
  const mars = await setUp(db, "Mars", 4000);
  const today = await dayIn(0);
  await log(db, mars.userId, { ml: 2000, day: today });
  await update(mars, 3000, await dayIn(2));
  await log(db, mars.userId, { ml: 250, day: today });
  assert.deepEqual(await goalOf(mars, today), [3000, [3000]]);
  assert.deepEqual(await goalOf(mars, await dayIn(-1)), [null, []]);
});

test("a rename or time-zone move with the same goal changes no day's goal, whatever date the phone is on", async () => {
  const mars = await setUp(db, "Mars", 3000);
  const twoDaysAgo = await dayIn(-2);
  await log(db, mars.userId, { ml: 1600, day: twoDaysAgo, at: hoursFromNow(-48) });
  await update(mars, 4000);
  await update(mars, 4000, twoDaysAgo, "Marsha");
  assert.deepEqual(await goalOf(mars, twoDaysAgo), [3000, [3000]]);
});

test("the latest change wins for every day from where it counts, and old history is pruned", async () => {
  const mars = await setUp(db, "Mars", 2000);
  await update(mars, 3000, await dayIn(1));
  await update(mars, 2500, await dayIn(-1));
  const today = await dayIn(0);
  await log(db, mars.userId, { ml: 250, day: today });
  assert.deepEqual(await goalOf(mars, today), [2500, [2500]]);
  await asOwner(db, "insert into water_pact.goal_changes (member_id, from_day, goal_ml) values ($1, current_date - 300, 1000), ($1, current_date - 200, 1100)", [mars.me]);
  await update(mars, 2600);
  const left = await rows(db, "select goal_ml from water_pact.goal_changes where member_id = $1 and from_day < current_date - 120", [mars.me]);
  assert.deepEqual(left.map((r) => r.goal_ml), [1100], "only the change in force at the edge of the history is kept");
});

test("changes that wait on a move refresh the pact the person is in by then", async () => {
  for (const fn of ["wp_update_member(text,integer,text,date)", "wp_remove_drink(uuid)", "wp_send_nudge(uuid)", "wp_clear_nudge()", "wp_log_drink(uuid,integer,timestamptz,date)"]) {
    const src = (await rows(db, `select pg_get_functiondef('public.${fn}'::regprocedure) as d`))[0].d;
    assert.ok(!src.includes("touch(v_member.pact_id)"), `${fn} touches the pact read before it waited`);
  }
});

test("a nudge and deleting an account take people's rows lowest id first, like removing someone", async () => {
  const nudge = (await rows(db, "select pg_get_functiondef('public.wp_send_nudge(uuid)'::regprocedure) as d"))[0].d;
  const hold = (await rows(db, "select pg_get_functiondef('water_pact.hold_sender(uuid)'::regprocedure) as d"))[0].d;
  assert.ok(hold.includes("for key share"), "the sender's row is held only as the nudged_by check needs");
  assert.ok(nudge.indexOf("hold_sender") > 0 && nudge.lastIndexOf("hold_sender") < nudge.indexOf("update water_pact.members"), "both rows are held before the nudge is saved");
  const del = (await rows(db, "select pg_get_functiondef('public.wp_delete_account()'::regprocedure) as d"))[0].d;
  assert.ok(del.indexOf("order by id for update") > 0 && del.indexOf("order by id for update") < del.indexOf("update water_pact.members"));
});

test("upgrading from version 3.0 keeps each earlier day's goal and has today follow the goal as it is now", async () => {
  const v30 = execFileSync("git", ["show", "a177436bf6ecc7f43b05fb2bd788d5195f2543fc:supabase/schema.sql"], { cwd: REPO, encoding: "utf8" });
  const d = await createDatabase({ schemaSql: v30 });
  const mars = await setUp(d, "Mars", 2000);
  const yesterday = await dayIn(-1);
  await rpc(d, "wp_log_drink", { p_id: randomUUID(), p_ml: 1000, p_at: hoursFromNow(-20), p_day: yesterday }, mars.userId);
  await rpc(d, "wp_update_member", { p_name: "Mars", p_goal_ml: 3000, p_tz: "Europe/Amsterdam" }, mars.userId);
  await d.exec(await v3Sql());
  await d.exec(await v3Sql());
  assert.equal(await count(d, "water_pact.goal_changes", "member_id = $1", [mars.me]), 1, "applied twice, recorded once");
  assert.deepEqual(await goalOf(mars, yesterday, d), [2000, [2000]]);
  await log(d, mars.userId, { ml: 250 });
  assert.deepEqual(await goalOf(mars, await dayIn(0), d), [3000, [3000]]);
});

test("removing someone takes the members' rows before the pact's, the same order every other change uses", async () => {
  const src = (await rows(db, "select pg_get_functiondef('public.wp_remove_member(uuid)'::regprocedure) as d"))[0].d;
  const lockAt = src.indexOf("for update");
  assert.ok(lockAt > 0 && lockAt < src.indexOf("water_pact.move_member("), "member rows are locked before anything touches the pact");
});
