"use strict";

/*
 * RESO — Resolution Controller
 * Background script (Manifest V3 event page, Firefox 140+)
 *
 * Responsibilities:
 *  - Resize the browser window with browser.windows.update() so that the *real*
 *    content viewport (window.innerWidth × window.innerHeight) reaches the
 *    requested resolution. Nothing is zoomed, scaled or transformed with CSS.
 *  - Measure the viewport through content/viewport.js (injected with
 *    browser.scripting under the popup's activeTab grant) and run a bounded,
 *    closed-loop correction (max 4 correction passes, loop detection, no infinite resize).
 *  - Persist state in browser.storage.local: the original window geometry (saved
 *    once, never overwritten while present), the current selection, the last custom
 *    resolution and the last result. The popup can close at any time; jobs finish here.
 *  - Serialise jobs: a new request cancels the previous one before it starts.
 *
 * Message API (browser.runtime.onMessage):
 *   { type: "reso:getState", windowId, tabId }              -> state snapshot
 *   { type: "reso:apply", windowId, tabId, resolution }     -> apply preset / custom
 *   { type: "reso:restore", windowId, tabId }               -> restore original size
 */

const CONFIG = globalThis.RESO_CONFIG;
const PRESETS = CONFIG.presets;
const LIMITS = CONFIG.limits;
const validateResolution = CONFIG.validateResolution.bind(CONFIG);

const TUNING = Object.freeze({
  maxCorrections: 4,     // extra resize passes after the initial resize (total resizes <= 5)
  settleMs: 60,          // pause after windows.update() before measuring
  pollMs: 35,            // pause between two viewport readings
  pollAttempts: 8,       // maximum readings while waiting for a stable viewport
  initialPollAttempts: 4,
  minOuter: 200,         // never ask Firefox for an absurd browser window size
  maxOuter: 16000
});

// Used only when the active tab cannot be measured and no earlier measurement exists.
const FALLBACK_CHROME = Object.freeze({ width: 0, height: 90 });

const KEYS = Object.freeze({
  original: "reso.original",
  selection: "reso.selection",
  custom: "reso.custom",
  lastMeasurement: "reso.lastMeasurement",
  lastResult: "reso.lastResult"
});
const SESSION_ID_KEY = "reso.sessionId";

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

class ResoError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = "ResoError";
    this.cause = cause;
  }
}

function humanizeError(error) {
  const raw = String((error && error.message) || error || "").trim();
  const text = raw.toLowerCase();
  if (!raw) return "Firefox could not complete the request.";
  if (text.includes("missing host permission") || text.includes("permission")) {
    return "Firefox blocked access to the active tab. Reopen the popup and try again.";
  }
  if (
    text.includes("no window") ||
    text.includes("invalid window") ||
    text.includes("window not found") ||
    text.includes("could not find window") ||
    text.includes("incorrect window")
  ) {
    return "The browser window is no longer available. Reopen the popup and try again.";
  }
  if (text.includes("invalid value") || text.includes("out of range") || text.includes("invalid width") || text.includes("invalid height")) {
    return "Firefox rejected the requested window dimensions. Try a smaller resolution.";
  }
  return `Firefox could not complete the request: ${raw}`;
}

/* ------------------------------------------------------------------ */
/* Small utilities                                                     */
/* ------------------------------------------------------------------ */

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function clampOuterSize(size) {
  return {
    width: clamp(Math.round(Number(size.width) || 0), TUNING.minOuter, TUNING.maxOuter),
    height: clamp(Math.round(Number(size.height) || 0), TUNING.minOuter, TUNING.maxOuter)
  };
}

function outerKey(size) {
  return `${size.width}x${size.height}`;
}

function describeDelta(target, actual) {
  const parts = [];
  const dw = actual.width - target.width;
  const dh = actual.height - target.height;
  if (dw !== 0) parts.push(`${Math.abs(dw)} px ${dw > 0 ? "wider" : "narrower"}`);
  if (dh !== 0) parts.push(`${Math.abs(dh)} px ${dh > 0 ? "taller" : "shorter"}`);
  return parts.join(" and ");
}

/* ------------------------------------------------------------------ */
/* Storage helpers (failures never crash a job)                        */
/* ------------------------------------------------------------------ */

async function storageGet(key) {
  try {
    const data = await browser.storage.local.get(key);
    return data ? data[key] : undefined;
  } catch (error) {
    return undefined;
  }
}

async function storageSet(key, value) {
  try {
    await browser.storage.local.set({ [key]: value });
    return true;
  } catch (error) {
    return false;
  }
}

async function storageRemove(key) {
  try {
    await browser.storage.local.remove(key);
    return true;
  } catch (error) {
    return false;
  }
}

async function getOriginal() {
  const value = await storageGet(KEYS.original);
  if (!value || typeof value !== "object") return null;
  if (typeof value.width !== "number" || typeof value.height !== "number") return null;
  return value;
}

async function saveOriginal(value) {
  return storageSet(KEYS.original, value);
}

async function clearOriginal() {
  return storageRemove(KEYS.original);
}

async function saveSelection(value) {
  return storageSet(KEYS.selection, value);
}

async function getLastMeasurement() {
  const value = await storageGet(KEYS.lastMeasurement);
  if (!value || typeof value !== "object" || !value.chrome) return null;
  if (typeof value.chrome.width !== "number" || typeof value.chrome.height !== "number") return null;
  return value;
}

async function rememberMeasurement(data) {
  return storageSet(KEYS.lastMeasurement, { ...data, measuredAt: Date.now() });
}

let memorySessionId = null;
let cachedSessionId = null;

/**
 * Identifier for the current browser session. storage.session is cleared when
 * Firefox restarts, which lets us detect that a saved windowId is stale.
 */
async function getSessionId() {
  if (cachedSessionId) return cachedSessionId;
  let id = null;
  try {
    const data = await browser.storage.session.get(SESSION_ID_KEY);
    id = data && typeof data[SESSION_ID_KEY] === "string" ? data[SESSION_ID_KEY] : null;
  } catch (error) {
    id = null;
  }
  if (!id) {
    id = `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    try {
      await browser.storage.session.set({ [SESSION_ID_KEY]: id });
    } catch (error) {
      // storage.session unavailable: the in-memory fallback id stays valid
      // until this event page is unloaded.
      memorySessionId = `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      cachedSessionId = memorySessionId;
      return cachedSessionId;
    }
  }
  cachedSessionId = id;
  return cachedSessionId;
}

/* ------------------------------------------------------------------ */
/* Job queue (one resize job at a time, newest request wins)          */
/* ------------------------------------------------------------------ */

let jobSeq = 0;
let activeJob = null;
let jobChain = Promise.resolve();

function isCancelled(job) {
  return job.cancelled || activeJob !== job;
}

function cancelledResult(job) {
  return { ok: false, cancelled: true, status: "cancelled", jobId: job.id, finishedAt: Date.now() };
}

function enqueueJob(kind, label, runner) {
  if (activeJob) activeJob.cancelled = true;
  const job = { id: ++jobSeq, kind, label, cancelled: false, startedAt: Date.now() };
  activeJob = job;

  const execute = async () => {
    try {
      return await runner(job);
    } catch (error) {
      if (isCancelled(job)) return cancelledResult(job);
      const message = error instanceof ResoError ? error.message : humanizeError(error);
      const result = { ok: false, status: "error", jobId: job.id, error: message, finishedAt: Date.now() };
      await storageSet(KEYS.lastResult, result);
      return result;
    } finally {
      if (activeJob === job) activeJob = null;
    }
  };

  // Run strictly after the previous job has settled so two jobs never
  // interleave windows.update() calls. A cancelled job exits at its next checkpoint.
  const result = jobChain.then(execute, execute);
  jobChain = result.then(() => undefined, () => undefined);
  return result;
}

/* ------------------------------------------------------------------ */
/* Viewport measurement                                                */
/* ------------------------------------------------------------------ */

function classifyMeasureError(error) {
  const text = String((error && error.message) || error || "").toLowerCase();
  if (text.includes("missing host permission") || text.includes("permission")) return "permission";
  if (text.includes("no tab") || text.includes("invalid tab") || text.includes("tab was closed") || text.includes("not found")) return "tab-missing";
  if (text.includes("cannot access") || text.includes("not allowed") || text.includes("prohibited") || text.includes("about:")) return "restricted";
  return "unavailable";
}

function validMeasurement(value) {
  return Boolean(value) && typeof value === "object" && Number.isFinite(value.innerWidth) && Number.isFinite(value.innerHeight) && value.innerWidth > 0 && value.innerHeight > 0;
}

/**
 * Measures the viewport of `tabId`. Never throws.
 * @returns {Promise<{ok: true, viewport: object} | {ok: false, reason: string}>}
 */
async function measureTab(tabId) {
  if (typeof tabId !== "number") return { ok: false, reason: "tab-missing" };

  let injectionError = null;
  try {
    const results = await browser.scripting.executeScript({
      target: { tabId },
      files: ["content/viewport.js"]
    });
    const direct = results && results[0] ? results[0].result : null;
    if (validMeasurement(direct)) {
      return { ok: true, viewport: normalizeViewport(direct) };
    }
  } catch (error) {
    injectionError = error;
  }

  // Fallback: ask an already-installed content script over runtime messaging.
  try {
    const viaMessage = await browser.tabs.sendMessage(tabId, { type: "reso:measure" });
    if (validMeasurement(viaMessage)) {
      return { ok: true, viewport: normalizeViewport(viaMessage) };
    }
  } catch (error) {
    if (!injectionError) injectionError = error;
  }

  return { ok: false, reason: injectionError ? classifyMeasureError(injectionError) : "unreadable" };
}

function normalizeViewport(value) {
  return {
    width: Math.round(value.innerWidth),
    height: Math.round(value.innerHeight),
    clientWidth: Number.isFinite(value.clientWidth) ? value.clientWidth : Math.round(value.innerWidth),
    clientHeight: Number.isFinite(value.clientHeight) ? value.clientHeight : Math.round(value.innerHeight),
    dpr: Number.isFinite(value.dpr) ? value.dpr : 1
  };
}

/**
 * Measures repeatedly until two consecutive readings agree, so we never act on
 * a viewport captured in the middle of a resize.
 */
async function measureStable(tabId, attempts = TUNING.pollAttempts) {
  let previous = null;
  for (let i = 0; i < attempts; i++) {
    const current = await measureTab(tabId);
    if (!current.ok) return current;
    if (previous && previous.viewport.width === current.viewport.width && previous.viewport.height === current.viewport.height) {
      return current;
    }
    previous = current;
    if (i < attempts - 1) await sleep(TUNING.pollMs);
  }
  return previous || { ok: false, reason: "unavailable" };
}

/* ------------------------------------------------------------------ */
/* Window helpers                                                      */
/* ------------------------------------------------------------------ */

async function getWindow(windowId) {
  try {
    return await browser.windows.get(windowId);
  } catch (error) {
    throw new ResoError("The browser window is no longer available. Reopen the popup and try again.", error);
  }
}

async function updateWindow(windowId, patch) {
  try {
    return await browser.windows.update(windowId, patch);
  } catch (error) {
    throw new ResoError(humanizeError(error), error);
  }
}

/* ------------------------------------------------------------------ */
/* Apply a resolution                                                  */
/* ------------------------------------------------------------------ */

function handleApply(request) {
  const resolution = request && request.resolution;
  let meta;

  if (resolution && resolution.type === "preset") {
    const preset = PRESETS.find((item) => item.id === resolution.id);
    if (!preset) {
      return Promise.resolve({ ok: false, status: "error", error: "Unknown resolution preset.", finishedAt: Date.now() });
    }
    meta = { type: "preset", id: preset.id, name: preset.name, width: preset.width, height: preset.height };
  } else {
    const check = validateResolution(resolution && resolution.width, resolution && resolution.height);
    if (!check.ok) {
      return Promise.resolve({ ok: false, status: "error", error: check.error, finishedAt: Date.now() });
    }
    meta = { type: "custom", id: null, name: "Custom", width: check.width, height: check.height };
  }

  const windowId = request && request.windowId;
  const tabId = request && request.tabId;
  if (typeof windowId !== "number") {
    return Promise.resolve({ ok: false, status: "error", error: "No browser window is available. Reopen the popup and try again.", finishedAt: Date.now() });
  }

  return enqueueJob("apply", `${meta.name} ${meta.width} × ${meta.height}`, (job) =>
    runApply(job, { windowId, tabId, target: { width: meta.width, height: meta.height }, meta })
  );
}

async function runApply(job, { windowId, tabId, target, meta }) {
  let win = await getWindow(windowId);
  if (typeof win.width !== "number" || typeof win.height !== "number") {
    throw new ResoError("Firefox did not report the size of this window, so it cannot be resized safely.");
  }

  // 1. Save the original geometry once, before the very first resize.
  //    It is never overwritten while it exists (see runRestore for clearing).
  const existingOriginal = await getOriginal();
  if (!existingOriginal) {
    const sessionId = await getSessionId();
    await saveOriginal({
      width: win.width,
      height: win.height,
      left: Number.isFinite(win.left) ? win.left : null,
      top: Number.isFinite(win.top) ? win.top : null,
      state: win.state || "normal",
      windowId,
      sessionId,
      savedAt: Date.now()
    });
  }

  // 2. A maximised or fullscreen window must be returned to a resizable state first.
  if (win.state && win.state !== "normal") {
    await updateWindow(windowId, { state: "normal" });
    await sleep(TUNING.settleMs);
    if (isCancelled(job)) return cancelledResult(job);
    win = await getWindow(windowId);
    if (typeof win.width !== "number" || typeof win.height !== "number") {
      throw new ResoError("Firefox did not report the size of this window, so it cannot be resized safely.");
    }
  }

  let currentOuter = { width: win.width, height: win.height };

  // 3. Measure the current viewport to learn the size of Firefox's own UI
  //    (title bar, tab bar, toolbars, borders) for this window.
  const initial = await measureStable(tabId, TUNING.initialPollAttempts);
  if (isCancelled(job)) return cancelledResult(job);

  let chrome = null;
  if (initial.ok) {
    chrome = {
      width: Math.max(0, currentOuter.width - initial.viewport.width),
      height: Math.max(0, currentOuter.height - initial.viewport.height)
    };
    await rememberMeasurement({ chrome, outer: currentOuter, viewport: initial.viewport, windowId, tabId });
  } else {
    // Restricted page: reuse the offsets learned from the last measurable page.
    const last = await getLastMeasurement();
    chrome = last ? { width: last.chrome.width, height: last.chrome.height } : { ...FALLBACK_CHROME };
  }

  let measured = initial.ok;
  let actual = initial.ok ? { width: initial.viewport.width, height: initial.viewport.height } : null;
  let measurementFailure = initial.ok ? null : initial.reason;
  let resizes = 0;
  let stoppedBy = null;
  const tried = new Set([outerKey(currentOuter)]);

  /**
   * Resizes the window toward `nextOuter`, then re-measures the viewport.
   * Returns { changed, cancelled }. Sets `stoppedBy` when no resize happened.
   */
  async function resizeAndMeasure(nextOuter) {
    const size = clampOuterSize(nextOuter);
    if (size.width === currentOuter.width && size.height === currentOuter.height) {
      stoppedBy = "same";
      return { changed: false, cancelled: false };
    }
    const key = outerKey(size);
    if (tried.has(key)) {
      stoppedBy = "repeat";
      return { changed: false, cancelled: false };
    }
    tried.add(key);

    await updateWindow(windowId, { state: "normal", width: size.width, height: size.height });
    resizes += 1;

    const before = currentOuter;
    const fresh = await getWindow(windowId);
    const after = { width: fresh.width, height: fresh.height };
    currentOuter = after;

    if (after.width === before.width && after.height === before.height) {
      // The window manager refused to change the window size.
      stoppedBy = "refused";
      return { changed: false, cancelled: false };
    }

    await sleep(TUNING.settleMs);
    if (isCancelled(job)) return { changed: true, cancelled: true };

    const reading = await measureStable(tabId);
    if (isCancelled(job)) return { changed: true, cancelled: true };

    if (reading.ok) {
      measured = true;
      actual = { width: reading.viewport.width, height: reading.viewport.height };
      chrome = {
        width: Math.max(0, after.width - actual.width),
        height: Math.max(0, after.height - actual.height)
      };
      await rememberMeasurement({ chrome, outer: after, viewport: reading.viewport, windowId, tabId });
    } else {
      measured = false;
      actual = null;
      measurementFailure = reading.reason;
    }

    return { changed: true, cancelled: false };
  }

  // 4. Initial resize: requested viewport + measured browser chrome.
  const first = await resizeAndMeasure({ width: target.width + chrome.width, height: target.height + chrome.height });
  if (first.cancelled) return cancelledResult(job);

  // 5. Bounded correction loop: after every resize compare requested vs actual
  //    and nudge the outer window size by the difference.
  if (!(first.changed === false && stoppedBy === "refused")) {
    for (let correction = 1; correction <= TUNING.maxCorrections; correction++) {
      if (isCancelled(job)) return cancelledResult(job);
      if (!measured || !actual) break;
      if (actual.width === target.width && actual.height === target.height) break;

      stoppedBy = null;
      const nextOuter = {
        width: currentOuter.width + (target.width - actual.width),
        height: currentOuter.height + (target.height - actual.height)
      };
      const step = await resizeAndMeasure(nextOuter);
      if (step.cancelled) return cancelledResult(job);
      if (!step.changed) break;
    }
  }

  if (isCancelled(job)) return cancelledResult(job);

  // 6. Judge the outcome honestly.
  let status;
  let note;
  let estimated = null;

  if (measured && actual) {
    if (actual.width === target.width && actual.height === target.height) {
      status = "matched";
      note = `Viewport matched at ${target.width} × ${target.height}.`;
    } else {
      status = "inexact";
      const delta = describeDelta(target, actual);
      let tail;
      if (stoppedBy === "refused") {
        tail = "Firefox could not change the window size — the window manager kept the current dimensions.";
      } else if (stoppedBy === "repeat") {
        tail = "RESO stopped because the next correction would repeat a window size that was already tried.";
      } else {
        tail = `RESO stopped after ${resizes} resize ${resizes === 1 ? "pass" : "passes"} to avoid excessive resizing. Screen size, display scaling or window-manager limits can make an exact match impossible.`;
      }
      note = `Requested ${target.width} × ${target.height}, but the viewport settled at ${actual.width} × ${actual.height} (${delta}). ${tail}`;
    }
  } else {
    status = "estimated";
    estimated = {
      width: Math.max(0, Math.round(currentOuter.width - chrome.width)),
      height: Math.max(0, Math.round(currentOuter.height - chrome.height))
    };
    const why = measurementFailure === "tab-missing"
      ? "The active tab is no longer available."
      : "Firefox does not allow RESO to measure this page (restricted browser/add-on page or missing permission).";
    note = `${why} Estimated at about ${estimated.width} × ${estimated.height} — the viewport could not be verified. Open a regular website tab to measure and correct it.`;
  }

  // 7. Persist the selection and the result for the next popup open.
  const now = Date.now();
  await saveSelection({
    type: meta.type,
    id: meta.id,
    name: meta.name,
    width: target.width,
    height: target.height,
    appliedAt: now
  });
  if (meta.type === "custom") {
    await storageSet(KEYS.custom, { width: target.width, height: target.height, updatedAt: now });
  }

  const result = {
    ok: true,
    jobId: job.id,
    status,
    requested: { width: target.width, height: target.height, name: meta.name, type: meta.type, id: meta.id },
    actual,
    measured,
    estimated,
    chrome: { width: chrome.width, height: chrome.height },
    windowId,
    outer: { ...currentOuter },
    resizes,
    note,
    finishedAt: now
  };
  await storageSet(KEYS.lastResult, result);
  return result;
}

/* ------------------------------------------------------------------ */
/* Restore original / Native                                           */
/* ------------------------------------------------------------------ */

function handleRestore(request) {
  const windowId = request && request.windowId;
  const tabId = request && request.tabId;
  if (typeof windowId !== "number") {
    return Promise.resolve({ ok: false, status: "error", error: "No browser window is available. Reopen the popup and try again.", finishedAt: Date.now() });
  }
  return enqueueJob("restore", "Original size", (job) => runRestore(job, { windowId, tabId }));
}

async function runRestore(job, { windowId, tabId }) {
  const original = await getOriginal();

  // Nothing saved: the window is already at its native size. Just record "Native".
  if (!original) {
    if (isCancelled(job)) return cancelledResult(job);
    const m = await measureStable(tabId, TUNING.initialPollAttempts);
    if (isCancelled(job)) return cancelledResult(job);
    let win = null;
    try {
      win = await browser.windows.get(windowId);
    } catch (error) {
      win = null;
    }
    const now = Date.now();
    await saveSelection({ type: "native", id: "native", name: "Native / Default", appliedAt: now });
    const result = {
      ok: true,
      jobId: job.id,
      status: "native",
      requested: null,
      actual: m.ok ? { width: m.viewport.width, height: m.viewport.height } : null,
      measured: m.ok,
      outer: win ? { width: win.width, height: win.height } : null,
      windowId,
      note: "No original size is saved — this window is already at its native size.",
      finishedAt: now
    };
    await storageSet(KEYS.lastResult, result);
    return result;
  }

  // Decide which window to restore.
  //  - Same browser session and the original window still exists: restore that window
  //    exactly (size, position and maximised/fullscreen state).
  //  - Otherwise (Firefox restart, extension reload, closed window): apply the saved
  //    size to the current window as a safe fallback and keep its current position.
  const sessionId = await getSessionId();
  const sameSession = Boolean(original.sessionId) && original.sessionId === sessionId;
  let targetWindowId = null;
  let fallback = false;
  let win = null;

  if (sameSession && typeof original.windowId === "number") {
    try {
      win = await browser.windows.get(original.windowId);
      targetWindowId = original.windowId;
    } catch (error) {
      win = null;
    }
  }
  if (targetWindowId === null) {
    win = await getWindow(windowId);
    targetWindowId = windowId;
    fallback = true;
  }
  if (isCancelled(job)) return cancelledResult(job);

  const savedState = ["normal", "maximized", "fullscreen"].includes(original.state) ? original.state : "normal";
  const patch = {};
  if (savedState === "maximized" || savedState === "fullscreen") {
    patch.state = savedState;
  } else {
    patch.state = "normal";
    patch.width = clamp(Math.round(original.width), TUNING.minOuter, TUNING.maxOuter);
    patch.height = clamp(Math.round(original.height), TUNING.minOuter, TUNING.maxOuter);
    if (!fallback && Number.isFinite(original.left) && Number.isFinite(original.top)) {
      patch.left = Math.round(original.left);
      patch.top = Math.round(original.top);
    }
  }

  await updateWindow(targetWindowId, patch);
  await sleep(TUNING.settleMs);
  if (isCancelled(job)) return cancelledResult(job);
  await sleep(TUNING.pollMs);

  // Restoration succeeded: clear the saved state so the next resize saves a fresh original.
  await clearOriginal();

  const now = Date.now();
  await saveSelection({ type: "native", id: "native", name: "Native / Default", appliedAt: now });

  let winAfter = null;
  try {
    winAfter = await browser.windows.get(targetWindowId);
  } catch (error) {
    winAfter = null;
  }

  // Measure the restored window (normally the popup's own window).
  let measureTabId = tabId;
  if (targetWindowId !== windowId) {
    try {
      const tabs = await browser.tabs.query({ active: true, windowId: targetWindowId });
      measureTabId = tabs && tabs[0] ? tabs[0].id : null;
    } catch (error) {
      measureTabId = null;
    }
  }
  const m = await measureStable(measureTabId);
  if (isCancelled(job)) return cancelledResult(job);

  let note;
  if (fallback) {
    note = sameSession
      ? "The original window no longer exists. The saved size was applied to this window and the saved state was cleared."
      : "Firefox restarted or the extension reloaded, so the original window reference was stale. The saved original size was applied to this window and the saved state was cleared.";
  } else if (savedState === "maximized") {
    note = "Restored the original maximised window.";
  } else if (savedState === "fullscreen") {
    note = "Restored the original fullscreen window.";
  } else {
    note = "Original window size restored.";
  }
  if (savedState === "normal" && winAfter && (Math.abs(winAfter.width - original.width) > 2 || Math.abs(winAfter.height - original.height) > 2)) {
    note += ` Firefox adjusted the window to ${winAfter.width} × ${winAfter.height} (saved: ${original.width} × ${original.height}) to fit the current display.`;
  }

  const result = {
    ok: true,
    jobId: job.id,
    status: fallback ? "restored-fallback" : "restored",
    requested: null,
    actual: m.ok ? { width: m.viewport.width, height: m.viewport.height } : null,
    measured: m.ok,
    outer: winAfter ? { width: winAfter.width, height: winAfter.height } : null,
    windowId: targetWindowId,
    fallback,
    note,
    finishedAt: now
  };
  await storageSet(KEYS.lastResult, result);
  return result;
}

/* ------------------------------------------------------------------ */
/* State snapshot for the popup                                        */
/* ------------------------------------------------------------------ */

async function handleGetState(request) {
  const windowId = request && request.windowId;
  const tabId = request && request.tabId;

  const [selection, original, custom, lastResult, sessionId] = await Promise.all([
    storageGet(KEYS.selection),
    getOriginal(),
    storageGet(KEYS.custom),
    storageGet(KEYS.lastResult),
    getSessionId()
  ]);

  let win = null;
  try {
    win = await browser.windows.get(windowId);
  } catch (error) {
    win = null;
  }

  const reading = await measureStable(tabId, TUNING.initialPollAttempts);

  let originalInfo = null;
  if (original) {
    const sameSession = Boolean(original.sessionId) && original.sessionId === sessionId;
    let live = false;
    if (sameSession && typeof original.windowId === "number") {
      try {
        await browser.windows.get(original.windowId);
        live = true;
      } catch (error) {
        live = false;
      }
    }
    originalInfo = {
      width: original.width,
      height: original.height,
      state: original.state || "normal",
      savedAt: original.savedAt || null,
      windowId: original.windowId,
      sameSession,
      live
    };
  }

  return {
    ok: true,
    windowId,
    tabId,
    window: win ? { width: win.width, height: win.height, state: win.state } : null,
    measured: reading.ok,
    viewport: reading.ok
      ? {
          width: reading.viewport.width,
          height: reading.viewport.height,
          clientWidth: reading.viewport.clientWidth,
          clientHeight: reading.viewport.clientHeight,
          dpr: reading.viewport.dpr
        }
      : null,
    measureError: reading.ok ? null : reading.reason || "unavailable",
    selection: selection || null,
    original: originalInfo,
    custom: custom || null,
    lastResult: lastResult || null,
    busy: activeJob ? { kind: activeJob.kind, label: activeJob.label, startedAt: activeJob.startedAt } : null
  };
}

/* ------------------------------------------------------------------ */
/* Message router                                                      */
/* ------------------------------------------------------------------ */

browser.runtime.onMessage.addListener((message) => {
  if (!message || typeof message.type !== "string" || !message.type.startsWith("reso:")) {
    return undefined;
  }
  switch (message.type) {
    case "reso:getState":
      return handleGetState(message);
    case "reso:apply":
      return handleApply(message);
    case "reso:restore":
      return handleRestore(message);
    default:
      return undefined;
  }
});
