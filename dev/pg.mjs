// A real Postgres (compiled to WebAssembly) loaded with the app's schema.
// Used by the tests and by the local dev server, so both exercise the same SQL
// that runs on Supabase.
import { PGlite } from "@electric-sql/pglite";
import { readFile } from "node:fs/promises";

const SCHEMA_URL = new URL("../supabase/schema.sql", import.meta.url);

// Supabase ships these roles, the auth schema and auth.uid(); a bare Postgres does not.
// auth.uid() reads the signed-in user the same way Supabase's does.
const SUPABASE_STANDIN = `
  create role anon nologin;
  create role authenticated nologin;
  create schema auth;
  create table auth.users (
    id uuid primary key default gen_random_uuid(),
    email text not null unique,
    password_hash text not null,
    created_at timestamptz not null default now()
  );
  create function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
  $$;
  grant usage on schema auth to anon, authenticated;
`;

const FUNCTION_NAME = /^wp_[a-z_]+$/;
const ARG_NAME = /^p_[a-z_]+$/;
const UUID = /^[0-9a-f-]{36}$/i;

/** @param {{ schemaSql?: string }} [options] schemaSql replaces the schema file, for upgrade tests */
export async function createDatabase({ schemaSql } = {}) {
  const db = new PGlite();
  await db.exec(SUPABASE_STANDIN);
  await db.exec(schemaSql ?? await readFile(SCHEMA_URL, "utf8"));
  return db;
}

/**
 * Calls a wp_* function the way the Supabase REST API does: named arguments in, JSON out,
 * as the signed-in user (role "authenticated") or as nobody (role "anon").
 * @param {string|null} [userId] the signed-in user's id, or null for a call with no login
 */
export async function rpc(db, fn, args = {}, userId = null) {
  const names = Object.keys(args);
  if (!FUNCTION_NAME.test(fn) || !names.every((n) => ARG_NAME.test(n)) || (userId !== null && !UUID.test(userId))) {
    throw Object.assign(new Error("wp_invalid"), { code: "P0001" });
  }
  const list = names.map((n, i) => `${n} => $${i + 1}`).join(", ");
  // One transaction per call: the role and the user apply to this call only.
  return db.transaction(async (tx) => {
    await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [userId ?? ""]);
    await tx.exec(`set local role ${userId ? "authenticated" : "anon"}`);
    const res = await tx.query(`select public.${fn}(${list}) as result`, names.map((n) => args[n]));
    return res.rows[0].result;
  });
}

/** Runs a query as the database owner, for setup and for assertions the API roles cannot make. */
export function asOwner(db, sql, params = []) {
  return db.query(sql, params);
}
