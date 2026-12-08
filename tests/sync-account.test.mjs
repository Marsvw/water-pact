// The sync layer run against the real schema: logging in, setting up, logging out,
// deleting the account, and answers that arrive after the login changed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { deviceTimeZone, newId } from "../js/logic.js";
import { refusalText } from "../js/sync.js";
import { asOwner } from "../dev/pg.mjs";
import {
  CLEARED, LOGGED_OUT, PASSWORD, answerHeld, db, device, friends, holdAnswers, joinedDevice,
  loggedOutState, memberNames, myEntries, myId, newEmail, requests, revokeLogins, settle,
  signedUpDevice, supabase, today,
} from "./helpers/sync-device.mjs";

// ---------- logging in and setting up ----------

test("a brand-new account goes straight to picking a name and goal, without fetching", async () => {
  const dev = device();
  const session = await dev.auth.signUp({ email: newEmail("Mars"), password: PASSWORD });
  dev.store.set({ notice: "left over from before" });
  await dev.sync.adopt(session, { isNew: true });
  const state = dev.store.get();
  assert.deepEqual(state.session, session);
  assert.equal(state.needsProfile, true);
  assert.deepEqual([state.pact, state.outbox, state.notice], [null, [], null]);

  await dev.sync.refresh({ force: true });
  assert.equal(requests(dev, "wp_get_pact").length, 0, "there is no pact to ask for yet");
});

test("picking a name and goal creates the person's own pact and loads it", async () => {
  const dev = await signedUpDevice();
  assert.deepEqual(await dev.sync.setUpProfile({ name: "Mars", goalMl: 2200 }), { ok: true });
  const { pact, needsProfile } = dev.store.get();
  assert.equal(needsProfile, false);
  assert.deepEqual(pact.members.map((m) => [m.id, m.name, m.goal_ml, m.tz]), [[pact.me, "Mars", 2200, deviceTimeZone()]]);
  assert.deepEqual(pact.entries, []);
  assert.deepEqual(dev.messages, []);
});

test("a name and goal the server refuses are reported and can be corrected", async () => {
  const dev = await signedUpDevice();
  assert.deepEqual(
    await dev.sync.setUpProfile({ name: "", goalMl: 2000 }),
    { ok: false, code: "wp_invalid", message: refusalText("wp_invalid") },
  );
  dev.network.up = false;
  assert.deepEqual(
    await dev.sync.setUpProfile({ name: "Mars", goalMl: 2000 }),
    { ok: false, code: "network", message: refusalText("network") },
  );
  assert.equal(dev.store.get().needsProfile, true, "still on the set-up screen");
  assert.ok(dev.store.get().session, "still logged in");
  assert.deepEqual(dev.messages, [], "the reason goes back to the form, not into a toast");

  dev.network.up = true;
  assert.deepEqual(await dev.sync.setUpProfile({ name: "Mars", goalMl: 2000 }), { ok: true });
  assert.deepEqual(memberNames(dev), ["Mars"]);
});

test("setting up with a login that stopped working logs out with an explanation", async () => {
  const dev = await signedUpDevice();
  revokeLogins();
  assert.deepEqual(await dev.sync.setUpProfile({ name: "Mars", goalMl: 2000 }), { ok: false, code: "wp_auth", message: LOGGED_OUT });
  assert.deepEqual(loggedOutState(dev), CLEARED);
  assert.equal(dev.store.get().notice, LOGGED_OUT);
});

test("setting up while logged out asks for a login and sends nothing", async () => {
  const dev = device();
  assert.deepEqual(await dev.sync.setUpProfile({ name: "Mars", goalMl: 2000 }), { ok: false, code: "wp_auth", message: LOGGED_OUT });
  assert.deepEqual(dev.network.calls, []);
});

test("logging out while the set-up is on its way leaves the device logged out", async () => {
  const dev = await signedUpDevice();
  const release = holdAnswers(dev, "wp_setup");
  const setting = dev.sync.setUpProfile({ name: "Mars", goalMl: 2000 });
  await answerHeld(dev, "wp_setup");
  await dev.sync.logOut();
  release();
  assert.deepEqual(await setting, { ok: false, code: "wp_auth", message: LOGGED_OUT });
  assert.deepEqual(loggedOutState(dev), CLEARED);
  assert.equal(requests(dev, "wp_get_pact").length, 0);
});

test("logging in to an existing account on another device loads its pact", async () => {
  const phone = await joinedDevice("Mars");
  const tablet = device();
  tablet.store.set({ notice: "left over from before" });
  const session = await tablet.auth.signIn({ email: phone.email, password: PASSWORD });
  await tablet.sync.adopt(session);
  const state = tablet.store.get();
  assert.deepEqual(state.session, session);
  assert.equal(state.needsProfile, false);
  assert.equal(state.notice, null);
  assert.equal(state.pact.me, myId(phone));
  assert.equal(state.pact.inviteCode, phone.store.get().pact.inviteCode);
  assert.deepEqual(memberNames(tablet), ["Mars"]);
});

test("logging in to an account that never picked a name and goal goes to the set-up screen", async () => {
  const abandoned = await signedUpDevice("Mars");
  const dev = device();
  await dev.sync.adopt(await dev.auth.signIn({ email: abandoned.email, password: PASSWORD }));
  assert.equal(dev.store.get().needsProfile, true);
  assert.equal(dev.store.get().pact, null);
  assert.ok(dev.store.get().session);
});

// ---------- logging out and losing the login ----------

test("logging out clears this device first, then ends the login on the server", async () => {
  const dev = await joinedDevice();
  dev.network.up = false;
  dev.sync.logDrink(250);
  await settle(dev);
  dev.network.up = true;
  const old = dev.store.get().session;
  dev.store.set({ notice: "something earlier" });
  dev.network.calls.length = 0;

  await dev.sync.logOut();
  assert.deepEqual(loggedOutState(dev), CLEARED);
  assert.equal(dev.store.get().notice, null);
  assert.deepEqual(
    dev.network.calls.map((c) => [c.fn, c.bearer, c.loggedIn]),
    [["logout", old.accessToken, false]],
    "the server is told with the old token, after the device already forgot it",
  );
  await assert.rejects(dev.auth.refresh(old.refreshToken), (e) => e.code === "expired");
});

test("logging out works offline, and does nothing when nobody is logged in", async () => {
  const dev = await joinedDevice();
  dev.network.up = false;
  await dev.sync.logOut();
  assert.deepEqual(loggedOutState(dev), CLEARED);

  dev.network.calls.length = 0;
  await dev.sync.logOut();
  assert.deepEqual(dev.network.calls, []);
});

test("a login that stops working is noticed on the next fetch, with an explanation", async () => {
  const dev = await joinedDevice();
  dev.network.up = false;
  dev.sync.logDrink(250);
  await settle(dev);
  dev.network.up = true;
  revokeLogins();

  await dev.sync.refresh();
  assert.deepEqual(loggedOutState(dev), CLEARED);
  assert.equal(dev.store.get().notice, LOGGED_OUT);
});

test("a login that stops working is noticed when sending a drink, with an explanation", async () => {
  const dev = await joinedDevice();
  revokeLogins();
  dev.sync.logDrink(250);
  await settle(dev);
  assert.deepEqual(loggedOutState(dev), CLEARED);
  assert.equal(dev.store.get().notice, LOGGED_OUT);
  assert.deepEqual(dev.messages, []);
});

test("an access token that runs out mid-session is renewed without the person noticing", async () => {
  const dev = await joinedDevice();
  const old = dev.store.get().session;
  supabase.expireAccessTokens();

  dev.sync.logDrink(250);
  await settle(dev);
  const { session, notice, outbox } = dev.store.get();
  assert.equal(session.userId, old.userId);
  assert.notEqual(session.accessToken, old.accessToken);
  assert.deepEqual([notice, outbox], [null, []]);
  assert.deepEqual(myEntries(dev).map((e) => e.ml), [250]);
  assert.deepEqual(dev.messages, []);
});

test("a fetch that finds the profile gone goes back to the set-up screen", async () => {
  const dev = await joinedDevice();
  dev.network.up = false;
  dev.sync.logDrink(250);
  await settle(dev);
  dev.network.up = true;
  await asOwner(db, "delete from water_pact.members where user_id = $1", [dev.store.get().session.userId]);

  await dev.sync.refresh({ force: true });
  const state = dev.store.get();
  assert.equal(state.needsProfile, true);
  assert.deepEqual([state.pact, state.outbox], [null, []]);
  assert.ok(state.session, "still logged in");
  assert.deepEqual([state.notice, dev.messages], [null, []]);

  assert.deepEqual(await dev.sync.setUpProfile({ name: "Mars again", goalMl: 1800 }), { ok: true });
  assert.deepEqual(memberNames(dev), ["Mars again"]);
});

test("sending a drink that finds the profile gone goes back to the set-up screen", async () => {
  const dev = await joinedDevice();
  await asOwner(db, "delete from water_pact.members where user_id = $1", [dev.store.get().session.userId]);
  dev.sync.logDrink(250);
  dev.sync.logDrink(500);
  await settle(dev);
  const state = dev.store.get();
  assert.equal(state.needsProfile, true);
  assert.deepEqual([state.pact, state.outbox], [null, []]);
  assert.ok(state.session);
  assert.equal(requests(dev, "wp_log_drink").length, 1, "the rest of the queue was not sent");
  assert.deepEqual(dev.messages, []);
});

test("a direct change that finds the profile gone goes back to the set-up screen and says why", async () => {
  for (const act of [(dev) => dev.sync.saveProfile({ name: "Mars", goalMl: 2500 }), (dev) => dev.sync.clearNudge()]) {
    const dev = await joinedDevice();
    await asOwner(db, "delete from water_pact.members where user_id = $1", [dev.store.get().session.userId]);
    await act(dev);
    const state = dev.store.get();
    assert.deepEqual([state.needsProfile, state.pact, state.outbox], [true, null, []]);
    assert.ok(state.session);
    assert.ok(dev.messages.every((m) => m === refusalText("wp_no_profile")));
  }
});

// ---------- deleting the account ----------

test("deleting the account removes it on the server and logs out with a notice", async () => {
  const { mars, sam } = await friends();
  const { userId } = sam.store.get().session;
  sam.network.up = false;
  sam.sync.logDrink(250);
  await settle(sam);
  sam.network.up = true;

  assert.deepEqual(await sam.sync.deleteAccount(), { ok: true });
  assert.deepEqual(loggedOutState(sam), CLEARED);
  assert.equal(sam.store.get().notice, "Your account and log were deleted.");
  assert.deepEqual((await asOwner(db, "select 1 from auth.users where id = $1", [userId])).rows, []);
  await assert.rejects(sam.auth.signIn({ email: sam.email, password: PASSWORD }), (e) => e.code === "invalid_login");

  await mars.sync.refresh();
  assert.deepEqual(memberNames(mars), ["Mars"]);
});

test("an account that could not be deleted stays logged in, with the reason handed back", async () => {
  const dev = await joinedDevice();
  const original = dev.store.get();

  dev.network.up = false;
  assert.deepEqual(await dev.sync.deleteAccount(), { ok: false, code: "network", message: refusalText("network") });
  dev.network.up = true;
  dev.network.busy.add("wp_delete_account");
  assert.deepEqual(await dev.sync.deleteAccount(), { ok: false, code: "busy", message: refusalText("busy") });

  const state = dev.store.get();
  assert.deepEqual([state.session, state.pact, state.notice], [original.session, original.pact, null]);
  assert.deepEqual(dev.messages, []);
  dev.network.busy.clear();
  await dev.sync.refresh({ force: true });
  assert.deepEqual(memberNames(dev), ["Mars"], "the account is still there");
});

test("deleting with a login that stopped working logs out and says to log in again", async () => {
  const dev = await joinedDevice();
  const { userId } = dev.store.get().session;
  revokeLogins();
  assert.deepEqual(await dev.sync.deleteAccount(), { ok: false, code: "wp_auth", message: LOGGED_OUT });
  assert.deepEqual(loggedOutState(dev), CLEARED);
  assert.equal(dev.store.get().notice, LOGGED_OUT);
  assert.equal((await asOwner(db, "select 1 from auth.users where id = $1", [userId])).rows.length, 1, "nothing was deleted");
});

test("logging out on one device leaves the account's other devices logged in", async () => {
  const phone = await joinedDevice("Mars");
  const tablet = device();
  await tablet.sync.adopt(await tablet.auth.signIn({ email: phone.email, password: PASSWORD }));
  await phone.sync.logOut();

  supabase.expireAccessTokens(); // so the tablet has to renew its login to carry on
  await tablet.sync.refresh();
  assert.ok(tablet.store.get().session, "the tablet is still logged in");
  assert.deepEqual(memberNames(tablet), ["Mars"]);
});

test("deleting while logged out asks for a login and sends nothing", async () => {
  const dev = device();
  assert.deepEqual(await dev.sync.deleteAccount(), { ok: false, code: "wp_auth", message: LOGGED_OUT });
  assert.deepEqual(dev.network.calls, []);
});

// ---------- answers that arrive late ----------

test("an answer that arrives after logging out is ignored", async () => {
  const dev = await joinedDevice();
  const release = holdAnswers(dev, "wp_get_pact");
  const stale = dev.sync.refresh({ force: true });
  await answerHeld(dev, "wp_get_pact");
  await dev.sync.logOut();
  release();
  await stale;
  assert.deepEqual(loggedOutState(dev), CLEARED);
  assert.equal(dev.store.get().notice, null);
  assert.deepEqual(dev.messages, []);
});

test("a failure that arrives after logging out is ignored too", async () => {
  const dev = await joinedDevice();
  dev.network.busy.add("wp_get_pact");
  const release = holdAnswers(dev, "wp_get_pact");
  const stale = dev.sync.refresh({ force: true });
  await answerHeld(dev, "wp_get_pact");
  await dev.sync.logOut();
  release();
  await stale;
  const state = dev.store.get();
  assert.deepEqual([state.online, state.trouble, state.notice], [true, false, null]);
  assert.deepEqual(loggedOutState(dev), CLEARED);
});

test("an answer for the previous person is ignored once someone else has logged in", async () => {
  const first = await joinedDevice("First");
  const second = await joinedDevice("Second");
  const release = holdAnswers(first, "wp_get_pact");
  const stale = first.sync.refresh({ force: true });
  await answerHeld(first, "wp_get_pact");

  const session = await first.auth.signIn({ email: second.email, password: PASSWORD });
  const adopting = first.sync.adopt(session);
  const shown = [];
  first.store.subscribe((state) => { if (state.pact) shown.push(state.pact.members.map((m) => m.name).join()); });
  release();
  await Promise.all([stale, adopting]);

  assert.equal(first.store.get().session.userId, second.store.get().session.userId);
  assert.equal(first.store.get().pact.me, myId(second));
  assert.deepEqual([...new Set(shown)], ["Second"], "the first person's pact was never put back on screen");
});

test("a drink still being sent when someone else logs in is not folded into their pact", async () => {
  const first = await joinedDevice("First");
  const second = await joinedDevice("Second");
  const release = holdAnswers(first, "wp_log_drink");
  first.sync.logDrink(650);
  await answerHeld(first, "wp_log_drink");

  await first.sync.adopt(await first.auth.signIn({ email: second.email, password: PASSWORD }));
  const shown = [];
  first.store.subscribe((state) => { if (state.pact) shown.push(...state.pact.entries.map((e) => e.ml)); });
  release();
  await settle(first);
  assert.deepEqual(first.store.get().pact.members.map((m) => m.name), ["Second"]);
  assert.deepEqual(first.store.get().pact.entries, []);
  assert.deepEqual(first.store.get().outbox, []);
  assert.deepEqual(shown, [], "the first person's drink never showed in the second person's log, even for a moment");
});

test("an answer for the previous person is not applied when the saved login is swapped for someone else's", async () => {
  const first = await joinedDevice("First");
  const second = await joinedDevice("Second");
  const friend = await joinedDevice("Friend");
  await friend.sync.joinFriend(first.store.get().pact.inviteCode); // so the answer differs from what is on screen
  const onScreen = first.store.get().pact;
  const release = holdAnswers(first, "wp_get_pact");
  const stale = first.sync.refresh();
  await answerHeld(first, "wp_get_pact");

  // The login changes underneath the fetch, with nothing else in the state touched.
  first.store.set({ session: second.store.get().session });
  release();
  await stale;
  assert.equal(first.store.get().pact, onScreen, "the first person's newer pact was not stored under the second person's login");
  assert.deepEqual(first.messages, []);
});

test("a login renewed while a fetch is on its way does not cause the answer to be dropped", async () => {
  const mars = await joinedDevice("Mars");
  const sam = await joinedDevice("Sam");
  await sam.sync.joinFriend(mars.store.get().pact.inviteCode); // so the answer differs from what Mars has
  const release = holdAnswers(mars, "wp_get_pact");
  const fetching = mars.sync.refresh();
  await answerHeld(mars, "wp_get_pact");

  // Same person, new tokens: what the client stores each time the login renews.
  const old = mars.store.get().session;
  const renewed = await mars.auth.refresh(old.refreshToken);
  assert.deepEqual([renewed.userId === old.userId, renewed.accessToken === old.accessToken], [true, false]);
  mars.store.set({ session: renewed });

  const fetchesSoFar = requests(mars, "wp_get_pact").length;
  release();
  await fetching;
  assert.deepEqual(memberNames(mars), ["Mars", "Sam"]);
  assert.equal(requests(mars, "wp_get_pact").length, fetchesSoFar, "the held answer itself was used");
  assert.equal(mars.store.get().session, renewed);
});

test("a login renewed while a drink is being sent does not leave the drink in the queue", async () => {
  const dev = await joinedDevice();
  const release = holdAnswers(dev, "wp_log_drink");
  dev.sync.logDrink(350);
  await answerHeld(dev, "wp_log_drink");

  const renewed = await dev.auth.refresh(dev.store.get().session.refreshToken);
  dev.store.set({ session: renewed });
  release();
  await settle(dev);
  assert.deepEqual(dev.store.get().outbox, []);
  assert.deepEqual(myEntries(dev).map((e) => e.ml), [350]);
  assert.equal(requests(dev, "wp_log_drink").length, 1, "sent once");
});

test("drinks still waiting when the login runs out are sent once the same person logs in again", async () => {
  const dev = await joinedDevice();
  dev.network.up = false;
  dev.sync.logDrink(300);
  await settle(dev);
  dev.network.up = true;
  revokeLogins();
  await dev.sync.refresh();
  assert.equal(dev.store.get().session, null);
  assert.equal(dev.store.get().outbox.length, 1, "kept on the device, not thrown away");

  await dev.sync.adopt(await dev.auth.signIn({ email: dev.email, password: PASSWORD }));
  await settle(dev);
  assert.deepEqual(dev.store.get().outbox, []);
  assert.deepEqual(myEntries(dev).map((e) => e.ml), [300]);
});

test("someone else logging in on the device never sends the previous person's waiting drinks", async () => {
  const first = await joinedDevice("First");
  const second = await joinedDevice("Second");
  first.network.up = false;
  first.sync.logDrink(300);
  await settle(first);
  first.network.up = true;
  first.network.calls.length = 0;
  await first.sync.logOut();
  await first.sync.adopt(await first.auth.signIn({ email: second.email, password: PASSWORD }));
  await settle(first);
  assert.deepEqual(first.store.get().outbox, []);
  assert.deepEqual(requests(first, "wp_log_drink"), []);
});

test("another tab's waiting drinks are taken over, so two tabs never overwrite each other", async () => {
  const dev = await joinedDevice();
  const otherTab = [{ opId: "o1", type: "log", id: newId(), ml: 400, goalMl: 2000, at: new Date().toISOString(), day: today() }];
  dev.sync.takeSaved({ session: dev.store.get().session, outbox: otherTab, outboxOwner: dev.store.get().session.userId });
  await settle(dev);
  assert.deepEqual(myEntries(dev).map((e) => e.ml), [400]);
});

// ---------- two tabs ----------

const queued = (ml) => ({ opId: newId(), type: "log", id: newId(), ml, goalMl: 2000, at: new Date().toISOString(), day: today() });

test("a drink sent by the other tab is not sent again, and one queued here is kept", async () => {
  const dev = await joinedDevice();
  const uid = dev.store.get().session.userId;
  const [sentThere, onlyHere] = [queued(300), queued(400)];
  dev.network.up = false;
  dev.store.set({ outbox: [sentThere, onlyHere] });
  dev.sync.takeSaved({ session: dev.store.get().session, outbox: [], outboxOwner: uid, sentOps: [{ id: sentThere.opId, at: Date.now() }] });
  assert.deepEqual(dev.store.get().outbox, [onlyHere]);
  assert.ok(dev.store.get().sentOps.some((e) => e.id === sentThere.opId));
});

test("a drink the other tab logged and then took back is not brought back by this one", async () => {
  const dev = await joinedDevice();
  const uid = dev.store.get().session.userId;
  const drink = queued(300);
  const takeBack = { opId: newId(), type: "remove", id: drink.id };
  dev.network.up = false;
  dev.store.set({ outbox: [drink] });
  dev.network.up = true;
  dev.network.calls.length = 0;
  dev.sync.takeSaved({ session: dev.store.get().session, outbox: [], outboxOwner: uid, sentOps: [{ id: takeBack.opId, at: Date.now() }, { id: drink.opId, at: Date.now() - 1 }] });
  await settle(dev);
  assert.deepEqual(dev.store.get().outbox, []);
  assert.deepEqual(requests(dev, "wp_log_drink"), []);
});

test("logging in in another tab brings that tab's waiting drinks along, and sends them", async () => {
  const owner = await joinedDevice();
  const session = owner.store.get().session;
  const drink = queued(450);
  const tab = device();
  tab.sync.takeSaved({ session, outbox: [drink], outboxOwner: session.userId, sentOps: [] });
  await settle(tab);
  assert.deepEqual(tab.store.get().outbox, []);
  assert.deepEqual(myEntries(tab).map((e) => e.ml), [450]);
});

test("logging out or deleting the account in another tab is followed here, queue and all", async () => {
  const dev = await joinedDevice();
  dev.network.up = false;
  dev.sync.logDrink(300);
  await settle(dev);
  dev.sync.takeSaved({ session: null, outbox: [], outboxOwner: null, sentOps: [] });
  assert.deepEqual(loggedOutState(dev), CLEARED);
  assert.deepEqual([dev.store.get().outbox, dev.store.get().outboxOwner], [[], null], "a deleted account's drinks are not written back");
});

test("an answer about the previous login never logs out, or sends as, the person who logged in since", async () => {
  const first = await joinedDevice("First");
  const second = await joinedDevice("Second");
  const dev = first;
  revokeLogins(); // the first login's next request is refused
  const secondSession = await second.auth.signIn({ email: second.email, password: PASSWORD });
  const release = holdAnswers(dev, "wp_log_drink");
  dev.sync.logDrink(300);
  await answerHeld(dev, "wp_log_drink");
  dev.store.set({ session: secondSession }); // another account takes over while the refusal is on its way
  release();
  await settle(dev);
  assert.equal(dev.store.get().session.userId, secondSession.userId, "still logged in as the new person");
  assert.equal(requests(dev, "wp_log_drink").length, 1, "not sent again with the new person's login");
  await dev.sync.refresh({ force: true });
  assert.deepEqual(myEntries(dev), [], "the drink did not land in the new person's log");
});

test("a second tab leaves the 'pick a name' screen once the first tab has finished it", async () => {
  const first = await signedUpDevice();
  const session = first.store.get().session;
  const second = device();
  second.sync.takeSaved({ session, outbox: [], outboxOwner: session.userId, sentOps: [], pact: null });
  await settle(second);
  assert.equal(second.store.get().needsProfile, true);

  assert.deepEqual(await first.sync.setUpProfile({ name: "Mars", goalMl: 2000 }), { ok: true });
  second.sync.takeSaved({ session, outbox: [], outboxOwner: session.userId, sentOps: [], pact: first.store.get().pact });
  await settle(second);
  assert.equal(second.store.get().needsProfile, false);
  assert.deepEqual(memberNames(second), ["Mars"]);
});

test("a drink the server took just as the person logged out is not sent again at the next login", async () => {
  const dev = await joinedDevice();
  const release = holdAnswers(dev, "wp_log_drink");
  dev.sync.logDrink(300);
  await answerHeld(dev, "wp_log_drink");
  await dev.sync.logOut();
  release();
  await settle(dev);
  assert.deepEqual(dev.store.get().outbox, [], "the server had it, so it is not waiting any more");
  await dev.sync.adopt(await dev.auth.signIn({ email: dev.email, password: PASSWORD }));
  await settle(dev);
  assert.equal(requests(dev, "wp_log_drink").length, 1);
});

test("with a long history of sent changes, this tab's own most recent ones are still remembered", async () => {
  const dev = await joinedDevice();
  const uid = dev.store.get().session.userId;
  const drink = queued(300);
  const t = Date.now();
  const old = (n, tag) => Array.from({ length: n }, (_, i) => ({ id: `${tag}-${i}`, at: t - 1000 - i }));
  dev.network.up = false;
  dev.store.set({ outbox: [], sentOps: [{ id: drink.opId, at: t }, ...old(199, "mine")] });
  dev.sync.takeSaved({ session: dev.store.get().session, outbox: [drink], outboxOwner: uid, sentOps: old(200, "theirs") });
  assert.deepEqual(dev.store.get().outbox, [], "already sent here, so not queued again");
  assert.ok(dev.store.get().sentOps.some((e) => e.id === drink.opId));
});

test("two tabs with long histories hear each other once and then go quiet", async () => {
  const a = await joinedDevice();
  const session = a.store.get().session;
  const t = Date.now();
  const shared = Array.from({ length: 200 }, (_, i) => ({ id: `s-${i}`, at: t - 1000 - i }));
  const b = device();
  b.store.set({ session, outboxOwner: session.userId, sentOps: [{ id: "only-b", at: t - 5 }, ...shared].slice(0, 200), pact: a.store.get().pact });
  a.store.set({ sentOps: [{ id: "only-a", at: t - 3 }, ...shared].slice(0, 200) });
  const saved = (dev) => ({ ...dev.store.get() });
  let writes = 0;
  for (let round = 0; round < 6; round++) {
    const [from, to] = round % 2 ? [b, a] : [a, b];
    const before = to.store.get();
    to.sync.takeSaved(saved(from));
    if (to.store.get() !== before) writes++;
  }
  assert.ok(writes <= 2, `settled after ${writes} writes`);
  assert.deepEqual(a.store.get().sentOps, b.store.get().sentOps);
});

test("a late copy of a drink that was taken back is not shown again while waiting for the next fetch", async () => {
  const dev = await joinedDevice();
  dev.sync.logDrink(300);
  await settle(dev);
  const [drink] = myEntries(dev);
  await dev.api.removeDrink(drink.id); // taken back elsewhere
  await dev.sync.refresh({ force: true });
  assert.deepEqual(myEntries(dev), []);
  dev.network.busy.add("wp_get_pact"); // the fetch after sending fails, so only the local copy shows
  dev.store.set({ outbox: [{ opId: newId(), type: "log", id: drink.id, ml: 300, goalMl: 2000, at: drink.at, day: drink.day }] });
  await dev.sync.flush();
  await settle(dev);
  assert.deepEqual(dev.store.get().outbox, []);
  assert.deepEqual(myEntries(dev), [], "not folded back in");
});

test("taking a drink back with nobody logged in says so, and queues nothing", async () => {
  const dev = await joinedDevice();
  const id = dev.sync.logDrink(300);
  await settle(dev);
  await dev.sync.logOut();
  assert.equal(dev.sync.removeDrink(id), false);
  assert.ok(dev.store.get().outbox.every((op) => op.type !== "remove"));
});

test("saving the goal tells the server which day it is on this phone", async () => {
  const dev = await joinedDevice();
  assert.deepEqual(await dev.sync.saveProfile({ name: "Mars", goalMl: 2500 }), { ok: true });
  assert.equal(requests(dev, "wp_update_member").at(-1).body.p_day, today());
});
