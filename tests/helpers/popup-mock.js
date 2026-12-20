/*
 * Browser-side mock of the RESO background script for popup UI tests.
 * Injected with Playwright's add_init_script before popup.html loads.
 *
 * The scenario is chosen with the URL hash, e.g. popup.html#scenario=matched.
 * Tests can change behaviour at runtime through window.__mock.
 */
(() => {
  const params = new URLSearchParams((location.hash || "#scenario=fresh").slice(1));
  const scenario = params.get("scenario") || "fresh";
  const now = Date.now();

  const PRESETS = [
    { id: "fhd", name: "Full HD", width: 1920, height: 1080 },
    { id: "hdplus", name: "HD+", width: 1600, height: 900 },
    { id: "hd", name: "HD", width: 1366, height: 768 },
    { id: "720p", name: "720p", width: 1280, height: 720 },
    { id: "customhd", name: "Custom HD", width: 1080, height: 760 },
    { id: "xga", name: "XGA", width: 1024, height: 768 },
    { id: "svga", name: "SVGA", width: 800, height: 600 },
    { id: "vga", name: "VGA", width: 640, height: 480 }
  ];

  function vp(width, height) {
    return { width, height, clientWidth: Math.max(0, width - 15), clientHeight: height, dpr: 1 };
  }

  function presetSelection(id, appliedAt = now - 5000) {
    const p = PRESETS.find((item) => item.id === id);
    return { type: "preset", id: p.id, name: p.name, width: p.width, height: p.height, appliedAt };
  }

  function savedOriginal(extra = {}) {
    return { width: 1366, height: 900, state: "normal", savedAt: now - 6000, windowId: 1, sameSession: true, live: true, ...extra };
  }

  const state = {
    measured: true,
    viewport: vp(1350, 780),
    window: { width: 1366, height: 900, state: "normal" },
    selection: null,
    original: null,
    custom: null,
    lastResult: null,
    busy: null,
    busyCountdown: 0,
    pendingFinal: null,
    tabsQuery: "ok",
    background: "ok",
    applyBehavior: "match",
    restoreBehavior: "restore",
    delayMs: 650,
    messages: [],
    counts: { getState: 0, apply: 0, restore: 0 }
  };
  window.__mock = state;

  /* ---------------- scenarios ---------------- */

  function setupScenario() {
    switch (scenario) {
      case "matched": {
        state.selection = presetSelection("customhd");
        state.original = savedOriginal();
        state.viewport = vp(1080, 760);
        state.window = { width: 1096, height: 880, state: "normal" };
        state.lastResult = {
          ok: true, status: "matched",
          requested: { type: "preset", id: "customhd", name: "Custom HD", width: 1080, height: 760 },
          actual: { width: 1080, height: 760 }, measured: true,
          outer: { width: 1096, height: 880 }, resizes: 1,
          note: "Viewport matched at 1080 × 760.", finishedAt: now - 4000
        };
        break;
      }
      case "inexact": {
        state.selection = presetSelection("fhd");
        state.original = savedOriginal();
        state.viewport = vp(1920, 1040);
        state.window = { width: 1936, height: 1160, state: "normal" };
        state.lastResult = {
          ok: true, status: "inexact",
          requested: { type: "preset", id: "fhd", name: "Full HD", width: 1920, height: 1080 },
          actual: { width: 1920, height: 1040 }, measured: true,
          outer: { width: 1936, height: 1160 }, resizes: 5,
          note: "Requested 1920 × 1080, but the viewport settled at 1920 × 1040 (40 px shorter). RESO stopped after 5 resize passes to avoid excessive resizing. Screen size, display scaling or window-manager limits can make an exact match impossible.",
          finishedAt: now - 3000
        };
        break;
      }
      case "drift": {
        state.selection = presetSelection("vga");
        state.original = savedOriginal();
        state.viewport = vp(984, 580);
        state.window = { width: 1000, height: 700, state: "normal" };
        state.lastResult = {
          ok: true, status: "matched",
          requested: { type: "preset", id: "vga", name: "VGA", width: 640, height: 480 },
          actual: { width: 640, height: 480 }, measured: true,
          outer: { width: 656, height: 600 }, resizes: 1,
          note: "Viewport matched at 640 × 480.", finishedAt: now - 3000
        };
        break;
      }
      case "estimated": {
        state.measured = false;
        state.viewport = null;
        state.selection = presetSelection("customhd");
        state.original = savedOriginal();
        state.window = { width: 1080, height: 850, state: "normal" };
        state.lastResult = {
          ok: true, status: "estimated",
          requested: { type: "preset", id: "customhd", name: "Custom HD", width: 1080, height: 760 },
          actual: null, measured: false, estimated: { width: 1080, height: 760 },
          outer: { width: 1080, height: 850 }, resizes: 1,
          note: "Firefox does not allow RESO to measure this page (restricted browser/add-on page or missing permission). Estimated at about 1080 × 760 — the viewport could not be verified. Open a regular website tab to measure and correct it.",
          finishedAt: now - 3000
        };
        break;
      }
      case "restricted-fresh": {
        state.measured = false;
        state.viewport = null;
        break;
      }
      case "after-custom": {
        state.custom = { width: 1000, height: 700, updatedAt: now - 3000 };
        state.selection = { type: "custom", id: null, name: "Custom", width: 1000, height: 700, appliedAt: now - 3000 };
        state.original = savedOriginal();
        state.viewport = vp(1000, 700);
        state.window = { width: 1016, height: 820, state: "normal" };
        state.lastResult = {
          ok: true, status: "matched",
          requested: { type: "custom", id: null, name: "Custom", width: 1000, height: 700 },
          actual: { width: 1000, height: 700 }, measured: true,
          outer: { width: 1016, height: 820 }, resizes: 1,
          note: "Viewport matched at 1000 × 700.", finishedAt: now - 2500
        };
        break;
      }
      case "busy-at-open": {
        state.original = savedOriginal();
        state.busy = { kind: "apply", label: "Full HD 1920 × 1080", startedAt: now };
        state.busyCountdown = 3;
        state.pendingFinal = () => {
          const p = PRESETS.find((item) => item.id === "fhd");
          state.selection = presetSelection("fhd", Date.now());
          state.viewport = vp(p.width, p.height);
          state.window = { width: p.width + 16, height: p.height + 120, state: "normal" };
          state.lastResult = {
            ok: true, status: "matched",
            requested: { type: "preset", id: p.id, name: p.name, width: p.width, height: p.height },
            actual: { width: p.width, height: p.height }, measured: true,
            outer: { width: p.width + 16, height: p.height + 120 }, resizes: 2,
            note: "Viewport matched at 1920 × 1080.", finishedAt: Date.now()
          };
        };
        break;
      }
      case "no-tab":
        state.tabsQuery = "empty";
        break;
      case "background-down":
        state.background = "down";
        break;
      case "fresh":
      default:
        break;
    }
  }
  setupScenario();

  /* ---------------- background simulation ---------------- */

  function snapshot() {
    if (state.busy && state.busyCountdown > 0) {
      state.busyCountdown -= 1;
      if (state.busyCountdown === 0) {
        if (typeof state.pendingFinal === "function") state.pendingFinal();
        state.pendingFinal = null;
        state.busy = null;
      }
    }
    return {
      ok: true, windowId: 1, tabId: 11,
      window: { ...state.window },
      measured: state.measured,
      viewport: state.measured && state.viewport ? { ...state.viewport } : null,
      measureError: state.measured ? null : "permission",
      selection: state.selection ? { ...state.selection } : null,
      original: state.original ? { ...state.original } : null,
      custom: state.custom ? { ...state.custom } : null,
      lastResult: state.lastResult ? JSON.parse(JSON.stringify(state.lastResult)) : null,
      busy: state.busy ? { ...state.busy } : null
    };
  }

  function doApply(resolution) {
    let target;
    if (resolution.type === "preset") {
      const p = PRESETS.find((item) => item.id === resolution.id);
      if (!p) return { ok: false, status: "error", error: "Unknown resolution preset.", finishedAt: Date.now() };
      target = { type: "preset", id: p.id, name: p.name, width: p.width, height: p.height };
    } else {
      const width = Number(resolution.width);
      const height = Number(resolution.height);
      if (!Number.isInteger(width) || !Number.isInteger(height) || width < 320 || width > 7680 || height < 240 || height > 4320) {
        return { ok: false, status: "error", error: "Width or height is out of range.", finishedAt: Date.now() };
      }
      target = { type: "custom", id: null, name: "Custom", width, height };
    }

    if (!state.original) state.original = savedOriginal({ width: state.window.width, height: state.window.height, state: state.window.state, savedAt: Date.now() });

    const behavior = state.applyBehavior;
    if (behavior === "error") {
      const result = { ok: false, status: "error", error: "Firefox rejected the requested window dimensions. Try a smaller resolution.", finishedAt: Date.now() };
      state.lastResult = result;
      return result;
    }

    let status = "matched";
    let actual = { width: target.width, height: target.height };
    let viewport = vp(target.width, target.height);
    let outer = { width: target.width + 16, height: target.height + 120 };
    let measured = true;
    let estimated = null;
    let resizes = 1;
    let note = `Viewport matched at ${target.width} × ${target.height}.`;

    if (behavior === "inexact") {
      status = "inexact";
      resizes = 5;
      const h = Math.max(100, target.height - 40);
      actual = { width: target.width, height: h };
      viewport = vp(target.width, h);
      outer = { width: target.width + 16, height: target.height + 120 };
      note = `Requested ${target.width} × ${target.height}, but the viewport settled at ${actual.width} × ${actual.height} (40 px shorter). RESO stopped after 5 resize passes to avoid excessive resizing. Screen size, display scaling or window-manager limits can make an exact match impossible.`;
    } else if (behavior === "estimated") {
      status = "estimated";
      measured = false;
      actual = null;
      viewport = null;
      estimated = { width: target.width, height: target.height };
      outer = { width: target.width, height: target.height + 90 };
      note = `Firefox does not allow RESO to measure this page (restricted browser/add-on page or missing permission). Estimated at about ${estimated.width} × ${estimated.height} — the viewport could not be verified. Open a regular website tab to measure and correct it.`;
    }

    state.window = { width: outer.width, height: outer.height, state: "normal" };
    state.measured = measured;
    state.viewport = viewport ? { ...viewport } : null;
    state.selection = { ...target, appliedAt: Date.now() };
    if (target.type === "custom") state.custom = { width: target.width, height: target.height, updatedAt: Date.now() };

    const result = {
      ok: true, status,
      requested: { ...target }, actual, measured, estimated,
      outer, resizes, note, finishedAt: Date.now()
    };
    state.lastResult = result;
    return result;
  }

  function doRestore() {
    if (state.restoreBehavior === "error") {
      const result = { ok: false, status: "error", error: "The browser window is no longer available. Reopen the popup and try again.", finishedAt: Date.now() };
      state.lastResult = result;
      return result;
    }

    if (!state.original) {
      state.selection = { type: "native", id: "native", name: "Native / Default", appliedAt: Date.now() };
      const result = {
        ok: true, status: "native", requested: null,
        actual: state.measured && state.viewport ? { width: state.viewport.width, height: state.viewport.height } : null,
        measured: state.measured, outer: { ...state.window }, windowId: 1,
        note: "No original size is saved — this window is already at its native size.", finishedAt: Date.now()
      };
      state.lastResult = result;
      return result;
    }

    const original = state.original;
    state.window = { width: original.width, height: original.height, state: original.state || "normal" };
    if (state.measured) {
      const w = original.state === "normal" ? original.width - 16 : original.width;
      const h = original.state === "normal" ? original.height - 120 : original.height;
      state.viewport = vp(w, h);
    }
    state.original = null;
    state.selection = { type: "native", id: "native", name: "Native / Default", appliedAt: Date.now() };
    const result = {
      ok: true, status: "restored", requested: null,
      actual: state.measured && state.viewport ? { width: state.viewport.width, height: state.viewport.height } : null,
      measured: state.measured, outer: { width: state.window.width, height: state.window.height },
      windowId: 1, fallback: false, note: "Original window size restored.", finishedAt: Date.now()
    };
    state.lastResult = result;
    return result;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function sendMessage(message) {
    if (state.background === "down") {
      throw new Error("Could not establish connection. Receiving end does not exist.");
    }
    state.messages.push(JSON.parse(JSON.stringify(message)));

    if (message.type === "reso:getState") {
      state.counts.getState += 1;
      return snapshot();
    }
    if (message.type === "reso:apply") {
      state.counts.apply += 1;
      if (state.applyBehavior === "delay-match" || state.applyBehavior === "delay-error") {
        const behavior = state.applyBehavior;
        await sleep(state.delayMs);
        state.applyBehavior = behavior === "delay-error" ? "error" : "match";
        const result = doApply(message.resolution);
        state.applyBehavior = behavior;
        return result;
      }
      return doApply(message.resolution);
    }
    if (message.type === "reso:restore") {
      state.counts.restore += 1;
      if (state.restoreBehavior === "delay-restore") await sleep(state.delayMs);
      return doRestore();
    }
    return undefined;
  }

  window.browser = {
    tabs: {
      async query() {
        if (state.tabsQuery === "empty") return [];
        return [{ id: 11, windowId: 1, active: true }];
      }
    },
    runtime: {
      sendMessage
    }
  };
})();
