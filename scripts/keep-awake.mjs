// Keeps the free Supabase project from pausing: Supabase pauses a free project after a
// week without database activity. Run daily by .github/workflows/keep-awake.yml.
// It asks the database to look up an invite code that can never exist, so it reads
// nothing back and changes nothing, but still runs a real query.
import { pathToFileURL } from "node:url";

// Invite codes never use the letter I (CODE_ALPHABET in js/logic.js), so this one is never issued.
export const PING_CODE = "IIIIIIIIII";
const TIMEOUT_MS = 30_000;

async function readMessage(response) {
  const text = await response.text();
  try {
    return String(JSON.parse(text).message ?? text);
  } catch {
    return text.slice(0, 200);
  }
}

/**
 * @param {{ url: string, key: string, fetchImpl?: typeof fetch }} options
 * @returns {Promise<{ ok: boolean, status: number, reason?: string }>}
 */
export async function pingDatabase({ url, key, fetchImpl = fetch }) {
  if (!url || !key) throw new Error("pingDatabase needs the project URL and key");
  const endpoint = `${url.replace(/\/+$/, "")}/rest/v1/rpc/wp_peek_invite`;
  let response;
  let message;
  try {
    response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { apikey: key, "Content-Type": "application/json" },
      body: JSON.stringify({ p_code: PING_CODE }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    message = await readMessage(response);
  } catch (e) {
    return { ok: false, status: response?.status ?? 0, reason: `No answer: ${e.message}` };
  }
  if (response.status === 200) return { ok: true, status: 200 };
  if (response.status === 400 && message === "wp_not_found") return { ok: true, status: 400 };
  return { ok: false, status: response.status, reason: `HTTP ${response.status}: ${message}` };
}

async function main() {
  const { CONFIG } = await import("../config.js");
  const result = await pingDatabase({ url: CONFIG.supabaseUrl, key: CONFIG.supabaseKey });
  if (result.ok) {
    process.stdout.write("Database is awake.\n");
    return;
  }
  process.stderr.write(`Database did not answer properly. ${result.reason}\n`
    + "If the project is paused, press Restore on it in the Supabase dashboard.\n");
  process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
