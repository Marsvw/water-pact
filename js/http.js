// What the database client and the login client share about reading answers.

/**
 * The answer as JSON, or null when it is not JSON. A stalled answer fails once the
 * request's time is up (its signal aborts), even where the body ignores the signal.
 * @param {{ json: () => Promise<any> }} res
 * @param {AbortSignal} signal
 */
export function readJson(res, signal) {
  const stalled = new Promise((_, reject) => {
    if (signal.aborted) reject(new Error("aborted"));
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  const parsed = Promise.resolve()
    .then(() => res.json())
    .catch((e) => {
      if (signal.aborted) throw e;
      return null;
    });
  return Promise.race([parsed, stalled]);
}
