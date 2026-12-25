import { test } from "node:test";
import assert from "node:assert/strict";
import { keepUpToDate } from "../js/updates.js";

/** A stand-in for the browser: fire events, move the clock and run timers by hand. */
function setup({ controller = {}, busy = false, fails = false } = {}) {
  const env = { busy, clock: 0, reloads: 0, checks: 0, timers: [] };
  const workers = Object.assign(new EventTarget(), {
    controller,
    register: async () => {
      if (fails) throw new Error("refused");
      return { update: async () => { env.checks++; throw new Error("offline"); } };
    },
  });
  const page = Object.assign(new EventTarget(), { hidden: false });
  env.ready = keepUpToDate({
    workers, page, reload: () => { env.reloads++; }, isBusy: () => env.busy,
    now: () => env.clock, later: (run) => env.timers.push(run),
  });
  env.takeOver = () => workers.dispatchEvent(new Event("controllerchange"));
  env.show = (hidden) => { page.hidden = hidden; page.dispatchEvent(new Event("visibilitychange")); };
  env.tick = () => env.timers.splice(0).forEach((run) => run());
  return env;
}

test("a new release takes over once", () => {
  const env = setup();
  env.takeOver();
  env.takeOver();
  assert.equal(env.reloads, 1);
});

test("the first install does not reload, the release after it does", () => {
  const env = setup({ controller: null });
  env.takeOver();
  assert.equal(env.reloads, 0);
  env.takeOver();
  assert.equal(env.reloads, 1);
});

test("a release waits until nothing would be interrupted", () => {
  const env = setup({ busy: true });
  env.takeOver();
  env.takeOver();
  env.tick();
  assert.equal(env.reloads, 0);
  assert.equal(env.timers.length, 1, "one wait, however many releases");
  env.busy = false;
  env.tick();
  assert.equal(env.reloads, 1);
});

test("coming back to the app checks for a release, at most once a minute", async () => {
  const env = setup();
  await env.ready;
  env.show(false);
  assert.equal(env.checks, 0, "opened a moment ago, which checks by itself");
  env.clock = 61_000;
  env.show(true);
  assert.equal(env.checks, 0, "leaving the app is not coming back");
  env.show(false);
  env.show(false);
  assert.equal(env.checks, 1);
});

test("without offline support the app carries on", async () => {
  const env = setup({ fails: true });
  await env.ready;
  env.clock = 61_000;
  env.show(false);
  assert.equal(env.checks, 0);
});
