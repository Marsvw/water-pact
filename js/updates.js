// Moves an open copy of the app to a new release. The offline cache (sw.js) downloads the
// release and takes over by itself, but a page already open keeps running the old files,
// and a phone can keep a page open for weeks: coming back to the app does not reload it.
const CHECK_EVERY_MS = 60 * 1000;
const RETRY_MS = 3000;

/**
 * @param {{
 *   workers: ServiceWorkerContainer, page: Document, reload: () => void,
 *   isBusy: () => boolean, now?: () => number, later?: (run: () => void, ms: number) => any,
 * }} deps isBusy: whether a reload right now would interrupt something
 */
export function keepUpToDate({ workers, page, reload, isBusy, now = Date.now, later = setTimeout }) {
  // The very first install also "takes over", but the page is already that release.
  let installed = Boolean(workers.controller);
  let registration = null;
  let checkedAt = now();
  let waiting = false;
  let done = false;

  function switchWhenFree() {
    if (done) return;
    if (isBusy()) {
      later(switchWhenFree, RETRY_MS);
      return;
    }
    done = true;
    reload();
  }

  workers.addEventListener("controllerchange", () => {
    if (!installed) {
      installed = true;
      return;
    }
    if (waiting) return;
    waiting = true;
    switchWhenFree();
  });

  page.addEventListener("visibilitychange", () => {
    if (page.hidden || !registration || now() - checkedAt < CHECK_EVERY_MS) return;
    checkedAt = now();
    registration.update().catch(() => { /* offline: the next return tries again */ });
  });

  return workers.register("sw.js").then(
    (result) => { registration = result; },
    () => { /* Offline support is a bonus; the app works without it. */ },
  );
}

/** Someone is typing, has typed something, has a sheet open, or can still press Undo. */
export function isMidTask(page) {
  const shown = (el) => el.getClientRects().length > 0;
  return Boolean(page.querySelector("dialog[open]"))
    || Boolean(page.querySelector("#toast:not([hidden]) button"))
    || [...page.querySelectorAll("input:not([readonly])")].some((el) => shown(el) && (el === page.activeElement || el.value !== ""));
}
