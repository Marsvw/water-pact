// The sync layer run against the real schema: logging drinks, fetching, friends, and
// running in a page. Accounts and logins are in sync-account.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { deviceTimeZone, newId, zonedNow } from "../js/logic.js";
import { refusalText } from "../js/sync.js";
import { asOwner, rpc } from "../dev/pg.mjs";
import {
  CLEARED, LOGGED_OUT, answerHeld, db, device, friends, holdAnswers, joinedDevice, loggedOutState,
  memberNames, myEntries, myId, newEmail, requests, revokeLogins, settle, signedUpDevice, today, until,
} from "./helpers/sync-device.mjs";

const ON_YOUR_OWN = "You're on your own now. Your log came with you.";

// ---------- logging drinks ----------

test("nothing is logged before the pact has loaded, or while logged out", async () => {
  const loggedOut = device();
  assert.equal(loggedOut.sync.logDrink(250), null);
  loggedOut.sync.removeDrink(newId());
  assert.deepEqual(loggedOut.store.get().outbox, []);

  const loading = await signedUpDevice();
  assert.equal(loading.sync.logDrink(250), null);
  assert.deepEqual(loading.store.get().outbox, []);
  assert.deepEqual([loggedOut.network.calls.length, requests(loading, "wp_log_drink").length], [0, 0]);
});

test("a drink is queued, sent, and then part of the pact", async () => {
  const dev = await joinedDevice();
  const id = dev.sync.logDrink(249.6);
  assert.equal(dev.store.get().outbox.length, 1, "queued at once so the screen can show it");
  assert.equal(id, dev.store.get().outbox[0].id, "the new drink's id comes back, so it can be undone");
  await settle(dev);
  assert.deepEqual(dev.store.get().outbox, []);
  assert.deepEqual(myEntries(dev).map((e) => [e.ml, e.goal_ml, e.day]), [[250, 2000, today()]]);
  assert.equal(dev.store.get().online, true);
});

test("offline changes wait in order and sync when the connection returns", async () => {
  const dev = await joinedDevice();
  dev.network.up = false;
  dev.sync.logDrink(250);
  dev.sync.logDrink(500);
  await settle(dev);
  assert.equal(dev.store.get().online, false);
  assert.equal(dev.store.get().outbox.length, 2);
  assert.deepEqual(myEntries(dev), [], "the server copy is untouched while offline");

  const firstQueued = dev.store.get().outbox[0].id;
  dev.sync.removeDrink(firstQueued);
  assert.equal(dev.store.get().outbox.length, 3);

  dev.network.up = true;
  await dev.sync.flush();
  assert.deepEqual(dev.store.get().outbox, []);
  assert.deepEqual(myEntries(dev).map((e) => e.ml), [500]);
  assert.equal(dev.store.get().online, true);
});

test("a retry after a dropped reply does not double-log", async () => {
  const dev = await joinedDevice();
  dev.sync.logDrink(250);
  await settle(dev);
  const [sent] = myEntries(dev);
  // The same change arriving twice, as it would if the first reply never came back.
  dev.store.set({ outbox: [{ opId: "retry", type: "log", id: sent.id, ml: 250, goalMl: 2000, at: sent.at, day: sent.day }] });
  await dev.sync.flush();
  assert.equal(myEntries(dev).length, 1);
});

test("a change the server refuses is dropped with a message and never shown as saved", async () => {
  const dev = await joinedDevice();
  dev.store.set({ outbox: [{ opId: "bad", type: "log", id: newId(), ml: 99999, goalMl: 2000, at: new Date().toISOString(), day: today() }] });
  await dev.sync.flush();
  assert.deepEqual(dev.store.get().outbox, []);
  assert.deepEqual(myEntries(dev), []);
  assert.deepEqual(dev.messages, [refusalText("wp_invalid")]);
});

test("the daily cap is enforced before queueing", async () => {
  const dev = await joinedDevice();
  // "Today" as the app sees it, in this device's time zone; UTC's date differs around midnight.
  const entries = Array.from({ length: 60 }, (_, i) => ({ id: `e${i}`, member_id: myId(dev), ml: 10, goal_ml: 2000, at: new Date().toISOString(), day: today() }));
  dev.store.set({ pact: { ...dev.store.get().pact, entries } });
  assert.equal(dev.sync.logDrink(250), null);
  assert.deepEqual(dev.store.get().outbox, []);
  assert.deepEqual(dev.messages, [refusalText("wp_limit")]);
});

test("a drink the server has no room for, though this device thought it had, is dropped with the reason", async () => {
  const dev = await joinedDevice();
  // Sixty drinks logged from another device that this one has not heard about yet.
  await asOwner(db,
    `insert into water_pact.drinks (id, member_id, ml, goal_ml, at, day)
     select gen_random_uuid(), $1, 10, 2000, now(), $2::date from generate_series(1, 60)`,
    [myId(dev), today()]);
  assert.ok(dev.sync.logDrink(250));
  await settle(dev);
  assert.deepEqual(dev.store.get().outbox, []);
  assert.deepEqual(dev.messages, [refusalText("wp_limit")]);
  assert.equal(myEntries(dev).length, 60, "the pact was fetched again, without the refused drink");
});

test("a busy server keeps the change queued and is not reported as offline", async () => {
  const dev = await joinedDevice();
  dev.network.busy.add("wp_log_drink");
  dev.sync.logDrink(250);
  await settle(dev);
  await dev.sync.flush();
  const state = dev.store.get();
  assert.equal(state.outbox.length, 1, "kept for a later try");
  assert.equal(state.online, true);
  assert.equal(state.trouble, true);
  assert.deepEqual(dev.messages, []);

  dev.network.busy.clear();
  await dev.sync.flush();
  assert.deepEqual(dev.store.get().outbox, []);
  assert.equal(dev.store.get().trouble, false);
  assert.deepEqual(myEntries(dev).map((e) => e.ml), [250]);
});

test("a server outage, however many tries it lasts, never throws a drink away", async () => {
  const dev = await joinedDevice();
  dev.network.busy.add("wp_log_drink");
  dev.sync.logDrink(250);
  for (let i = 0; i < 20; i++) await dev.sync.flush();
  assert.equal(dev.store.get().outbox.length, 1);
  assert.deepEqual(dev.messages, []);

  dev.network.busy.clear();
  await dev.sync.flush();
  assert.deepEqual(myEntries(dev).map((e) => e.ml), [250]);
});

test("a change the server has refused as busy for over a day stops blocking the queue", async () => {
  const dev = await joinedDevice();
  dev.network.busy.add("wp_remove_drink");
  dev.sync.removeDrink(newId());
  dev.sync.logDrink(500);
  await dev.sync.flush();
  assert.equal(dev.store.get().outbox.length, 2, "still waiting after the first busy answer");
  dev.clock.offset = 25 * 3600 * 1000;
  await dev.sync.flush();
  assert.deepEqual(dev.store.get().outbox, []);
  assert.deepEqual(myEntries(dev).map((e) => e.ml), [500], "the drink queued behind it went through");
  assert.equal(dev.messages.length, 1);
});
test("an older answer still in flight cannot undo a drink that was just saved", async () => {
  const dev = await joinedDevice();
  const release = holdAnswers(dev, "wp_get_pact");
  const poll = dev.sync.refresh({ force: true }); // computed now, before the drink exists; delivered later
  await answerHeld(dev, "wp_get_pact");

  const lost = [];
  let saved = false;
  dev.store.subscribe((state) => {
    if (!state.pact) return;
    const present = state.pact.entries.some((e) => e.ml === 750);
    if (present) saved = true;
    if (saved && !present && state.outbox.length === 0) lost.push(state.pact.rev);
  });

  dev.sync.logDrink(750);
  await until(() => saved, "the accepted drink to be folded into the local copy");

  release();
  await poll;
  await settle(dev);
  assert.deepEqual(lost, [], "the drink never disappears from the screen");
  assert.deepEqual(myEntries(dev).map((e) => e.ml), [750]);
});

// ---------- fetching ----------

test("a friend's changes arrive on the next refresh, and an unchanged pact is not re-sent", async () => {
  const { mars, sam } = await friends();
  sam.sync.logDrink(750);
  await settle(sam);

  await mars.sync.refresh();
  const pact = mars.store.get().pact;
  assert.deepEqual(memberNames(mars), ["Mars", "Sam"]);
  assert.deepEqual(pact.entries.map((e) => [e.member_id, e.ml]), [[myId(sam), 750]]);

  mars.network.calls.length = 0;
  await mars.sync.refresh();
  assert.equal(mars.store.get().pact, pact, "same object: nothing was replaced");
  assert.deepEqual([mars.network.calls[0].body.p_pact, mars.network.calls[0].body.p_rev], [pact.id, pact.rev]);
  assert.deepEqual(mars.messages, []);
});

test("someone joining is announced to the people already in the pact, once", async () => {
  const mars = await joinedDevice("Mars");
  const sam = await joinedDevice("Sam");
  await sam.sync.joinFriend(mars.store.get().pact.inviteCode);
  assert.deepEqual(mars.messages, []);

  await mars.sync.refresh();
  assert.deepEqual(memberNames(mars), ["Mars", "Sam"]);
  assert.deepEqual(mars.messages, ["Sam joined your pact."]);

  await mars.sync.refresh({ force: true });
  assert.deepEqual(mars.messages, ["Sam joined your pact."]);
});

test("a dropped connection or a struggling server during a fetch shows in the link state, and clears", async () => {
  const dev = await joinedDevice();
  const pact = dev.store.get().pact;

  dev.network.up = false;
  await dev.sync.refresh();
  assert.deepEqual([dev.store.get().online, dev.store.get().trouble], [false, false]);

  dev.network.up = true;
  dev.network.busy.add("wp_get_pact");
  await dev.sync.refresh();
  assert.deepEqual([dev.store.get().online, dev.store.get().trouble], [true, true]);

  dev.network.busy.clear();
  await dev.sync.refresh();
  assert.deepEqual([dev.store.get().online, dev.store.get().trouble], [true, false]);
  assert.equal(dev.store.get().pact, pact, "the copy on screen was kept throughout");
  assert.ok(dev.store.get().session);
  assert.deepEqual(dev.messages, []);
});

test("fetches asked for while one is running share it, and a forced one fetches once more", async () => {
  const dev = await joinedDevice();
  dev.network.calls.length = 0;
  const release = holdAnswers(dev, "wp_get_pact");
  const first = dev.sync.refresh();
  const joined = dev.sync.refresh();
  await answerHeld(dev, "wp_get_pact");
  release();
  await Promise.all([first, joined]);
  assert.equal(requests(dev, "wp_get_pact").length, 1);

  const hold = holdAnswers(dev, "wp_get_pact");
  const running = dev.sync.refresh();
  const forced = dev.sync.refresh({ force: true });
  await answerHeld(dev, "wp_get_pact");
  hold();
  await Promise.all([running, forced]);
  const sent = requests(dev, "wp_get_pact").slice(1);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].body.p_rev, null, "the forced fetch asks for everything");
});

test("a phone that changed time zone tells the pact, once", async () => {
  const dev = await joinedDevice();
  // The account was last used somewhere else.
  const elsewhere = deviceTimeZone() === "Asia/Tokyo" ? "Europe/Paris" : "Asia/Tokyo";
  await dev.api.updateMember({ name: "Mars", goalMl: 2000, tz: elsewhere });
  dev.network.calls.length = 0;

  await dev.sync.refresh({ force: true });
  await until(() => dev.store.get().pact.members[0].tz === deviceTimeZone(), "the new time zone to arrive");
  await dev.sync.refresh({ force: true });
  await settle(dev);
  assert.deepEqual(requests(dev, "wp_update_member").map((c) => c.body), [{ p_name: "Mars", p_goal_ml: 2000, p_tz: deviceTimeZone(), p_day: zonedNow(new Date(), deviceTimeZone()).key }]);
});

test("a time zone update the server will not take is not tried over and over", async () => {
  const dev = await joinedDevice();
  const elsewhere = deviceTimeZone() === "Asia/Tokyo" ? "Europe/Paris" : "Asia/Tokyo";
  await dev.api.updateMember({ name: "Mars", goalMl: 2000, tz: elsewhere });
  dev.network.calls.length = 0;
  dev.network.busy.add("wp_update_member");

  for (let i = 0; i < 3; i++) {
    await dev.sync.refresh({ force: true });
    await settle(dev);
  }
  assert.equal(requests(dev, "wp_update_member").length, 1);
  assert.equal(dev.store.get().pact.members[0].tz, elsewhere);
  assert.deepEqual(dev.messages, []);
});

// ---------- changes that need the server now ----------

test("profile, nudge and clear-nudge go straight to the server", async () => {
  const { mars, sam } = await friends();

  assert.deepEqual(await mars.sync.saveProfile({ name: "Mars W", goalMl: 3000 }), { ok: true });
  assert.deepEqual(mars.store.get().pact.members.find((m) => m.id === myId(mars)).goal_ml, 3000);
  assert.equal(await mars.sync.sendNudge(myId(sam)), true);
  await sam.sync.refresh();
  const samRow = () => sam.store.get().pact.members.find((m) => m.id === myId(sam));
  assert.equal(samRow().nudged_by, myId(mars));
  assert.equal(sam.store.get().pact.members.find((m) => m.id === myId(mars)).name, "Mars W");

  assert.equal(await sam.sync.clearNudge(), true);
  assert.equal(samRow().nudged_by, null);
  assert.deepEqual([mars.messages, sam.messages], [[], []]);
});

test("a direct change that fails reports why and changes nothing", async () => {
  const dev = await joinedDevice();
  // Saving a profile hands the reason back, so the settings sheet can show it in place.
  assert.deepEqual(
    await dev.sync.saveProfile({ name: "", goalMl: 2000 }),
    { ok: false, code: "wp_invalid", message: refusalText("wp_invalid") },
  );
  assert.deepEqual(dev.messages, []);
  dev.network.up = false;
  assert.equal(await dev.sync.sendNudge(newId()), false);
  assert.deepEqual(dev.messages, [refusalText("network")]);
  assert.deepEqual(memberNames(dev), ["Mars"]);
});

test("a direct change with a login that stopped working logs out with an explanation", async () => {
  const dev = await joinedDevice();
  revokeLogins();
  assert.deepEqual(await dev.sync.saveProfile({ name: "Mars W", goalMl: 3000 }), { ok: false, code: "wp_auth", message: LOGGED_OUT });
  assert.deepEqual(loggedOutState(dev), CLEARED);
  assert.equal(dev.store.get().notice, LOGGED_OUT);

  dev.network.calls.length = 0;
  assert.equal(await dev.sync.clearNudge(), false, "and once logged out, nothing more is sent");
  assert.deepEqual(dev.messages, [LOGGED_OUT]);
  assert.deepEqual(dev.network.calls, []);
});

// ---------- friends ----------

test("joining a friend moves this person into their pact and forgets the invite", async () => {
  const mars = await joinedDevice("Mars");
  const sam = await joinedDevice("Sam");
  sam.sync.logDrink(300);
  await settle(sam);
  const code = mars.store.get().pact.inviteCode;
  sam.store.set({ pendingInvite: code });

  assert.deepEqual(await sam.sync.joinFriend(code), { ok: true });
  const state = sam.store.get();
  assert.equal(state.pendingInvite, null);
  assert.equal(state.pact.id, mars.store.get().pact.id);
  assert.deepEqual(memberNames(sam), ["Mars", "Sam"]);
  assert.deepEqual(myEntries(sam).map((e) => e.ml), [300], "the log came along");
  assert.deepEqual(sam.messages, ["You're now in a pact with Mars."]);
});

test("an invite that no longer works is forgotten, with the reason handed back", async () => {
  const dev = await joinedDevice();
  const own = dev.store.get().pact;
  dev.store.set({ pendingInvite: "ZZZZZZZZZZ" });
  assert.deepEqual(
    await dev.sync.joinFriend("ZZZZZZZZZZ"),
    { ok: false, code: "wp_not_found", message: refusalText("wp_not_found") },
  );
  assert.equal(dev.store.get().pendingInvite, null);
  assert.equal(dev.store.get().pact, own, "still in the pact they had");
  assert.deepEqual(dev.messages, []);
});

test("an invite to a pact that is full is forgotten too", async () => {
  // Eight people, the most a pact holds, put together straight in the database.
  const crowd = [];
  for (let i = 0; i < 8; i++) {
    const { rows } = await asOwner(db, "insert into auth.users (email, password_hash) values ($1, 'x') returning id", [newEmail(`crowd${i}`)]);
    await rpc(db, "wp_setup", { p_name: `Friend ${i}`, p_goal_ml: 2000, p_tz: "UTC" }, rows[0].id);
    crowd.push(rows[0].id);
  }
  const code = (await rpc(db, "wp_get_pact", { p_since: today(), p_recent_from: today() }, crowd[0])).invite_code;
  for (const userId of crowd.slice(1)) await rpc(db, "wp_join", { p_code: code }, userId);

  const dev = await joinedDevice();
  dev.store.set({ pendingInvite: code });
  assert.deepEqual(await dev.sync.joinFriend(code), { ok: false, code: "wp_full", message: refusalText("wp_full") });
  assert.equal(dev.store.get().pendingInvite, null);
  assert.deepEqual(memberNames(dev), ["Mars"]);
});

test("an invite that could not be used for lack of a connection is kept for another try", async () => {
  const mars = await joinedDevice("Mars");
  const sam = await joinedDevice("Sam");
  const code = mars.store.get().pact.inviteCode;
  sam.store.set({ pendingInvite: code });

  sam.network.up = false;
  assert.deepEqual(await sam.sync.joinFriend(code), { ok: false, code: "network", message: refusalText("network") });
  assert.equal(sam.store.get().pendingInvite, code);

  sam.network.up = true;
  sam.network.busy.add("wp_join");
  assert.equal((await sam.sync.joinFriend(code)).code, "busy");
  assert.equal(sam.store.get().pendingInvite, code);

  sam.network.busy.clear();
  assert.deepEqual(await sam.sync.joinFriend(code), { ok: true });
  assert.equal(sam.store.get().pendingInvite, null);
  assert.deepEqual(memberNames(sam), ["Mars", "Sam"]);
});

test("joining with one invite does not forget a different one that is waiting", async () => {
  const mars = await joinedDevice("Mars");
  const sam = await joinedDevice("Sam");
  sam.store.set({ pendingInvite: "QRSTUVWXYZ" });
  assert.deepEqual(await sam.sync.joinFriend(mars.store.get().pact.inviteCode), { ok: true });
  assert.equal(sam.store.get().pendingInvite, "QRSTUVWXYZ");
});

test("leaving a shared pact puts the person in a pact of their own, log and all", async () => {
  const { mars, sam } = await friends();
  sam.sync.logDrink(400);
  await settle(sam);
  const shared = sam.store.get().pact.id;

  assert.equal(await sam.sync.leavePact(), true);
  assert.notEqual(sam.store.get().pact.id, shared);
  assert.deepEqual(memberNames(sam), ["Sam"]);
  assert.deepEqual(myEntries(sam).map((e) => e.ml), [400]);
  assert.deepEqual(sam.messages, [ON_YOUR_OWN]);
  assert.ok(sam.store.get().session, "leaving a pact is not logging out");

  await mars.sync.refresh();
  assert.deepEqual(memberNames(mars), ["Mars"]);
  assert.deepEqual(mars.messages, ["Sam is no longer in the pact."]);
});

test("leaving while offline keeps you in the pact and says why", async () => {
  const { sam } = await friends();
  sam.network.up = false;
  assert.equal(await sam.sync.leavePact(), false);
  assert.deepEqual(memberNames(sam), ["Mars", "Sam"]);
  assert.deepEqual(sam.messages, [refusalText("network")]);
});

test("removing someone takes them out of the pact; they find out on their next fetch", async () => {
  const { mars, sam } = await friends();
  assert.equal(await mars.sync.removeMember(myId(sam)), true);
  assert.deepEqual(memberNames(mars), ["Mars"]);

  await sam.sync.refresh();
  assert.deepEqual(memberNames(sam), ["Sam"]);
  assert.deepEqual(sam.messages, [ON_YOUR_OWN]);
  assert.ok(sam.store.get().session, "they keep their account");
});

test("removing someone who is not in the pact is refused with a message", async () => {
  const { mars } = await friends();
  assert.equal(await mars.sync.removeMember(newId()), false);
  assert.equal(await mars.sync.removeMember(myId(mars)), false, "nor yourself");
  assert.deepEqual(mars.messages, [refusalText("wp_invalid"), refusalText("wp_invalid")]);
  assert.deepEqual(memberNames(mars), ["Mars", "Sam"]);
});

// ---------- running in a page ----------

/**
 * Starts the sync as a page would, with stand-ins for the page it listens to and a clock
 * the test moves by hand. Stopped and taken away again when the test ends.
 */
function startInPage(t, dev) {
  const page = { document: Object.assign(new EventTarget(), { hidden: false }), window: new EventTarget() };
  globalThis.document = page.document;
  globalThis.window = page.window;
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  dev.sync.start();
  t.after(() => {
    dev.sync.stop();
    delete globalThis.document;
    delete globalThis.window;
  });
  return page;
}

test("once started, the pact is fetched at once and again whenever the app comes back into view", async (t) => {
  const dev = await joinedDevice();
  dev.network.calls.length = 0;
  const page = startInPage(t, dev);
  const fetches = () => requests(dev, "wp_get_pact").length;
  const comeBack = () => {
    page.document.dispatchEvent(new Event("visibilitychange"));
    page.window.dispatchEvent(new Event("focus"));
  };
  await settle(dev);
  assert.equal(fetches(), 1, "fetched on start");

  comeBack();
  await settle(dev);
  assert.equal(fetches(), 1, "seconds after a fetch there is nothing new to ask for");

  t.mock.timers.tick(3000);
  comeBack();
  await settle(dev);
  assert.equal(fetches(), 2, "the two events that fire together cause one fetch");

  t.mock.timers.tick(3000);
  page.document.hidden = true;
  comeBack();
  await settle(dev);
  assert.equal(fetches(), 2, "nothing is fetched for a page nobody is looking at");
});

test("coming back online sends what was queued, and stopping ends all of it", async (t) => {
  const dev = await joinedDevice();
  const page = startInPage(t, dev);
  await settle(dev);

  dev.network.up = false;
  dev.sync.logDrink(250);
  await settle(dev);
  assert.equal(dev.store.get().outbox.length, 1);
  dev.network.up = true;
  page.window.dispatchEvent(new Event("online"));
  await settle(dev);
  assert.deepEqual(dev.store.get().outbox, []);
  assert.deepEqual(myEntries(dev).map((e) => e.ml), [250]);
  assert.equal(dev.store.get().online, true);

  dev.sync.stop();
  dev.network.calls.length = 0;
  t.mock.timers.tick(60000);
  page.window.dispatchEvent(new Event("online"));
  page.window.dispatchEvent(new Event("focus"));
  page.document.dispatchEvent(new Event("visibilitychange"));
  await settle(dev);
  assert.deepEqual(dev.network.calls, []);
});

test("while the page is visible the pact is fetched every twenty seconds", async (t) => {
  const dev = await joinedDevice();
  const page = startInPage(t, dev);
  const fetches = () => requests(dev, "wp_get_pact").length;
  await settle(dev);
  dev.network.calls.length = 0;

  t.mock.timers.tick(19000);
  await settle(dev);
  assert.equal(fetches(), 0);
  t.mock.timers.tick(1000);
  await settle(dev);
  assert.equal(fetches(), 1);

  page.document.hidden = true;
  t.mock.timers.tick(20000);
  await settle(dev);
  assert.equal(fetches(), 1, "not while hidden");

  page.document.hidden = false;
  t.mock.timers.tick(20000);
  await settle(dev);
  assert.equal(fetches(), 2);
});

// ---------- wording ----------

test("refusal messages always say something", () => {
  const codes = ["wp_invalid", "wp_limit", "wp_full", "wp_not_found", "busy", "server", "network"];
  const sentences = codes.map(refusalText);
  sentences.forEach((text, i) => assert.ok(typeof text === "string" && text.length > 0, codes[i]));
  assert.equal(new Set(sentences).size, codes.length, "each reason has its own sentence");
  assert.equal(refusalText("something-new"), refusalText("server"));
});
