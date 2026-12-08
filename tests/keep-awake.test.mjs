import assert from "node:assert/strict";
import { test } from "node:test";
import { PING_CODE, pingDatabase } from "../scripts/keep-awake.mjs";
import { createDatabase } from "../dev/pg.mjs";
import { createFakeSupabase } from "../dev/fake-supabase.mjs";

const URL = "https://example.supabase.co";
const KEY = "sb_publishable_test";

function fakeFetch(status, body, calls = []) {
  return async (url, init) => {
    calls.push({ url, init });
    return { status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) };
  };
}

test("pingDatabase asks the database to look up a code that never exists", async () => {
  const calls = [];
  await pingDatabase({ url: `${URL}/`, key: KEY, fetchImpl: fakeFetch(400, { message: "wp_not_found" }, calls) });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${URL}/rest/v1/rpc/wp_peek_invite`);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.apikey, KEY);
  assert.deepEqual(JSON.parse(calls[0].init.body), { p_code: PING_CODE });
});

test("pingDatabase counts 'not found' as the database being awake", async () => {
  const result = await pingDatabase({ url: URL, key: KEY, fetchImpl: fakeFetch(400, { message: "wp_not_found" }) });
  assert.deepEqual(result, { ok: true, status: 400 });
});

test("pingDatabase counts a found pact as awake too", async () => {
  const result = await pingDatabase({ url: URL, key: KEY, fetchImpl: fakeFetch(200, { names: ["A"] }) });
  assert.deepEqual(result, { ok: true, status: 200 });
});

test("pingDatabase reports a paused or broken database", async () => {
  const down = await pingDatabase({ url: URL, key: KEY, fetchImpl: fakeFetch(521, "<html>Web server is down</html>") });
  assert.equal(down.ok, false);
  assert.equal(down.status, 521);
  assert.match(down.reason, /521/);

  const missing = await pingDatabase({ url: URL, key: KEY, fetchImpl: fakeFetch(404, { message: "Could not find the function" }) });
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /Could not find the function/);
});

test("pingDatabase treats an unexpected 400 as a failure", async () => {
  const result = await pingDatabase({ url: URL, key: KEY, fetchImpl: fakeFetch(400, { message: "wp_invalid" }) });
  assert.equal(result.ok, false);
  assert.match(result.reason, /wp_invalid/);
});

test("pingDatabase reports a network error instead of throwing", async () => {
  const fetchImpl = async () => { throw new Error("getaddrinfo ENOTFOUND"); };
  const result = await pingDatabase({ url: URL, key: KEY, fetchImpl });
  assert.deepEqual(result, { ok: false, status: 0, reason: "No answer: getaddrinfo ENOTFOUND" });
});

test("pingDatabase reports an answer cut off part-way instead of throwing", async () => {
  const fetchImpl = async () => ({ status: 200, text: async () => { throw new Error("terminated"); } });
  const result = await pingDatabase({ url: URL, key: KEY, fetchImpl });
  assert.deepEqual(result, { ok: false, status: 200, reason: "No answer: terminated" });
});

test("pingDatabase refuses to run without a URL or key", async () => {
  await assert.rejects(pingDatabase({ url: "", key: KEY, fetchImpl: fakeFetch(200, {}) }), /URL and key/);
  await assert.rejects(pingDatabase({ url: URL, key: "", fetchImpl: fakeFetch(200, {}) }), /URL and key/);
});

test("the ping is accepted by the real schema without a login", async () => {
  const supabase = createFakeSupabase(await createDatabase(), { anonKey: KEY });
  const result = await pingDatabase({ url: URL, key: KEY, fetchImpl: supabase.fetch });
  assert.deepEqual(result, { ok: true, status: 400 });
});
