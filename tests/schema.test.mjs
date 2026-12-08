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
const TABLES = ["drinks", "members", "pacts"];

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
  wp_update_member: { p_name: "Mars", p_goal_ml: 2000, p_tz: "UTC" },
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

test("row level security is on for all three tables", async () => {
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
  for (const p_tz of [null, "", "Not a zone!", "'; drop table x; --", "x".repeat(65)]) {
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

test("a drink records the goal in force when it was logged", async () => {
  const mars = await setUp(db, "Mars", 2000);
  const minutesAgo = (m) => new Date(Date.now() - m * 60000).toISOString();
  await log(db, mars.userId, { day: daysAgo(4), at: minutesAgo(4 * 1440) });
  await log(db, mars.userId, { ml: 100, at: minutesAgo(5) });
  await rpc(db, "wp_update_member", { p_name: "Mars", p_goal_ml: 3000, p_tz: "UTC" }, mars.userId);
  await log(db, mars.userId, { ml: 200 });
  await log(db, mars.userId, { day: daysAgo(4), at: minutesAgo(4 * 1440 - 1) });
  const pact = await getPact(db, mars.userId);
  assert.deepEqual(pact.entries.map((e) => [e.ml, e.goal_ml]), [[100, 2000], [200, 3000]]);
  assert.deepEqual(pact.days.map((d) => [d.total_ml, d.goal_ml]), [[500, 3000]], "a day's goal is the one on its latest drink");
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
