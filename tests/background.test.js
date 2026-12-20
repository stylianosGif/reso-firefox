"use strict";

/*
 * Background integration tests for RESO.
 *
 * These tests load the real shared/config.js and background.js into a Node vm
 * context and drive them through the real runtime message API against an
 * in-memory Firefox mock (windows, scripting, tabs, storage). Run with:
 *
 *     node --test tests/
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const { bootBackground, FakeWindowManager } = require("./helpers/mock-browser.js");

const EXPECTED_PRESETS = [
  { id: "fhd", name: "Full HD", width: 1920, height: 1080 },
  { id: "hdplus", name: "HD+", width: 1600, height: 900 },
  { id: "hd", name: "HD", width: 1366, height: 768 },
  { id: "720p", name: "720p", width: 1280, height: 720 },
  { id: "customhd", name: "Custom HD", width: 1080, height: 760 },
  { id: "xga", name: "XGA", width: 1024, height: 768 },
  { id: "svga", name: "SVGA", width: 800, height: 600 },
  { id: "vga", name: "VGA", width: 640, height: 480 }
];

function plain(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}
function assertSame(actual, expected, message) {
  assert.deepStrictEqual(plain(actual), expected, message || "values differ");
}

const W = 1;
const T = 11;

function applyPreset(send, id, windowId = W, tabId = T) {
  return send({ type: "reso:apply", windowId, tabId, resolution: { type: "preset", id } });
}
function applyCustom(send, width, height, windowId = W, tabId = T) {
  return send({ type: "reso:apply", windowId, tabId, resolution: { type: "custom", width, height } });
}
function getState(send, windowId = W, tabId = T) {
  return send({ type: "reso:getState", windowId, tabId });
}
function restore(send, windowId = W, tabId = T) {
  return send({ type: "reso:restore", windowId, tabId });
}

/* ------------------------------------------------------------------ */

test("shared configuration exposes the required built-in presets", async () => {
  const wm = new FakeWindowManager();
  const { send } = bootBackground({ wm });
  // Trigger a load of the context and verify the preset table through behaviour:
  // each built-in preset must be accepted and reach its exact dimensions.
  for (const preset of EXPECTED_PRESETS) {
    const result = await applyPreset(send, preset.id);
    assert.equal(result.ok, true, `${preset.id} should apply`);
    assert.equal(result.status, "matched", `${preset.id} should match`);
    assertSame(
      { name: result.requested.name, width: result.requested.width, height: result.requested.height },
      { name: preset.name, width: preset.width, height: preset.height },
      `${preset.id} metadata`
    );
    assertSame(result.actual, { width: preset.width, height: preset.height });
  }
});

test("fresh state exposes everything the popup needs", async () => {
  const wm = new FakeWindowManager();
  const { send } = bootBackground({ wm });

  const state = await getState(send);
  assert.equal(state.ok, true);
  assert.equal(state.windowId, W);
  assert.equal(state.tabId, T);
  assert.equal(state.measured, true);
  assertSame(state.viewport, { width: 1350, height: 780, clientWidth: 1335, clientHeight: 780, dpr: 1 });
  assertSame(state.window, { width: 1366, height: 900, state: "normal" });
  assert.equal(state.measureError, null);
  assert.equal(state.selection, null);
  assert.equal(state.original, null);
  assert.equal(state.custom, null);
  assert.equal(state.busy, null);
  assert.equal(state.lastResult, null);
});

test("every built-in preset resizes the window to an exact viewport without moving it", async () => {
  const wm = new FakeWindowManager({ chromeW: 16, chromeH: 120 });
  const { send } = bootBackground({ wm });
  const original = { ...wm.windows[0] };

  for (const preset of EXPECTED_PRESETS) {
    const result = await applyPreset(send, preset.id);
    assert.equal(result.ok, true);
    assert.equal(result.status, "matched", `${preset.name}: ${JSON.stringify(result)}`);
    assert.equal(result.measured, true);
    assertSame(result.actual, { width: preset.width, height: preset.height });
    assert.ok(result.resizes >= 1 && result.resizes <= 5, "resize passes are bounded");
    assert.equal(wm.windows[0].width - wm.chromeW, preset.width);
    assert.equal(wm.windows[0].height - wm.chromeH, preset.height);
  }

  // The window must never be moved while applying presets.
  for (const update of wm.updates) {
    assert.equal("left" in update.patch, false, "apply must not move the window");
    assert.equal("top" in update.patch, false, "apply must not move the window");
  }

  // The original geometry was saved once and never overwritten.
  const state = await getState(send);
  assert.equal(state.original.width, original.width);
  assert.equal(state.original.height, original.height);
  assert.equal(state.original.live, true);
  assert.equal(state.original.sameSession, true);
});

test("custom resolutions apply, are remembered, and update the selection", async () => {
  const wm = new FakeWindowManager();
  const { send } = bootBackground({ wm });

  const first = await applyCustom(send, "1080", "760");
  assert.equal(first.ok, true);
  assert.equal(first.status, "matched");
  assertSame(first.actual, { width: 1080, height: 760 });
  assert.equal(first.requested.type, "custom");
  assertSame(wm.windows[0], { id: 1, width: 1096, height: 880, left: 100, top: 80, state: "normal" });

  let state = await getState(send);
  assertSame(state.custom, { width: 1080, height: 760, updatedAt: state.custom.updatedAt });
  assert.equal(state.selection.type, "custom");
  assert.equal(state.selection.width, 1080);
  assert.equal(state.selection.height, 760);

  const second = await applyCustom(send, 900, 620);
  assert.equal(second.status, "matched");
  assertSame(second.actual, { width: 900, height: 620 });
  state = await getState(send);
  assert.equal(state.custom.width, 900);
  assert.equal(state.custom.height, 620);
  assert.equal(state.selection.width, 900);
  assert.equal(state.original.width, 1366, "original is not overwritten by another custom resolution");
  assert.equal(state.original.height, 900);
});

test("invalid custom dimensions and unknown presets are rejected before any resize", async () => {
  const wm = new FakeWindowManager();
  const { send } = bootBackground({ wm });

  const invalidPairs = [
    ["0", "760", /Width must be between 320 and 7680 px/],
    ["1080", "0", /Height must be between 240 and 4320 px/],
    ["-100", "760", /digits only/],
    ["1080", "-50", /digits only/],
    ["abc", "760", /digits only/],
    ["1080", "76.5", /digits only/],
    ["1e3", "760", /digits only/],
    ["+1080", "760", /digits only/],
    ["0x438", "760", /digits only/],
    ["1080px", "760", /digits only/],
    ["", "760", /Width is required/],
    ["1080", "", /Height is required/],
    ["   ", "760", /Width is required/],
    [null, "760", /Width is required/],
    [undefined, undefined, /Width is required/],
    ["319", "760", /Width must be between 320 and 7680 px/],
    ["7681", "760", /Width must be between 320 and 7680 px/],
    ["1080", "239", /Height must be between 240 and 4320 px/],
    ["1080", "4321", /Height must be between 240 and 4320 px/],
    ["999999999", "760", /Width must be between 320 and 7680 px/],
    ["1080", "999999999", /Height must be between 240 and 4320 px/],
    ["10 80", "760", /digits only/]
  ];

  for (const [width, height, pattern] of invalidPairs) {
    const result = await applyCustom(send, width, height);
    assert.equal(result.ok, false, `pair ${width}×${height} must be rejected`);
    assert.equal(result.status, "error");
    assert.match(result.error, pattern, `pair ${width}×${height}`);
  }

  const unknown = await applyPreset(send, "does-not-exist");
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /Unknown resolution preset/);

  const missingResolution = await send({ type: "reso:apply", windowId: W, tabId: T });
  assert.equal(missingResolution.ok, false);
  assert.match(missingResolution.error, /Width is required/);

  // A preset request is resolved from the preset table, not from caller-supplied dimensions.
  assert.equal(wm.updateCalls, 0, "no resize may happen for rejected requests");
  const state = await getState(send);
  assert.equal(state.selection, null);
  assert.equal(state.original, null);
  assert.equal(state.custom, null);

  // Boundary values are accepted.
  const max = await applyCustom(send, 7680, 4320);
  assert.equal(max.ok, true);
  assert.equal(max.status, "matched");
  const min = await applyCustom(send, 320, 240);
  assert.equal(min.ok, true);
  assert.equal(min.status, "matched");
  assertSame(min.actual, { width: 320, height: 240 });
});

test("original geometry is saved once, restored exactly, then cleared", async () => {
  const wm = new FakeWindowManager({ chromeW: 16, chromeH: 120 });
  const { send, local } = bootBackground({ wm });

  await applyPreset(send, "fhd");
  await applyPreset(send, "720p");
  await applyCustom(send, 800, 600);

  let state = await getState(send);
  assert.equal(state.original.width, 1366);
  assert.equal(state.original.height, 900);
  assertSame(wm.windows[0], { id: 1, width: 816, height: 720, left: 100, top: 80, state: "normal" });

  const restored = await restore(send);
  assert.equal(restored.ok, true);
  assert.equal(restored.status, "restored");
  assert.equal(restored.fallback, false);
  assert.equal(restored.measured, true);
  assertSame(restored.actual, { width: 1350, height: 780 });
  assert.match(restored.note, /Original window size restored/);
  assertSame(wm.windows[0], { id: 1, width: 1366, height: 900, left: 100, top: 80, state: "normal" });

  // The restore update carried the original position and size.
  const lastPatch = wm.updates[wm.updates.length - 1].patch;
  assertSame(lastPatch, { state: "normal", width: 1366, height: 900, left: 100, top: 80 });

  state = await getState(send);
  assert.equal(state.original, null, "restoration state is cleared after success");
  assert.equal(state.selection.type, "native");
  assert.equal(state.lastResult.status, "restored");

  // Restoring again does nothing and reports native.
  const updatesBefore = wm.updateCalls;
  const again = await restore(send);
  assert.equal(again.ok, true);
  assert.equal(again.status, "native");
  assert.equal(wm.updateCalls, updatesBefore);

  // A new resize after restoration saves a fresh original (the restored geometry).
  const next = await applyPreset(send, "vga");
  assert.equal(next.status, "matched");
  state = await getState(send);
  assert.equal(state.original.width, 1366);
  assert.equal(state.original.height, 900);
  assert.equal(state.original.state, "normal");
  const storedOriginal = local.backing.get("reso.original");
  assert.equal(storedOriginal.left, 100, "fresh save point keeps the restored position");
  assert.equal(storedOriginal.top, 80);
});

test("a maximized window is un-maximized for resizing and restored to maximized", async () => {
  const wm = new FakeWindowManager({
    windows: [{ id: 1, width: 1920, height: 1040, left: -8, top: -8, state: "maximized" }]
  });
  const { send } = bootBackground({ wm });

  const applied = await applyPreset(send, "720p");
  assert.equal(applied.status, "matched");
  assert.equal(wm.windows[0].state, "normal");
  assert.equal(wm.windows[0].width - wm.chromeW, 1280);
  assert.equal(wm.windows[0].height - wm.chromeH, 720);

  let state = await getState(send);
  assert.equal(state.original.state, "maximized");
  assert.equal(state.original.width, 1920);
  assert.equal(state.original.height, 1040);

  const restored = await restore(send);
  assert.equal(restored.ok, true);
  assert.equal(restored.status, "restored");
  assert.match(restored.note, /maximised/);
  assert.equal(wm.windows[0].state, "maximized");
  assertSame(wm.updates[wm.updates.length - 1].patch, { state: "maximized" });

  state = await getState(send);
  assert.equal(state.original, null);
  assert.equal(state.selection.type, "native");
});

test("restore after a Firefox restart applies the saved size to the current window", async () => {
  const localBacking = new Map();
  const sessionBacking = new Map();

  // Session 1: resize window 1 and keep the persisted state.
  const wm1 = new FakeWindowManager();
  const first = bootBackground({ wm: wm1, localBacking, sessionBacking });
  const applied = await applyPreset(first.send, "fhd");
  assert.equal(applied.status, "matched");
  assert.equal(wm1.windows[0].width, 1936);

  // Session 2: Firefox restarted -> new window ids, storage.session is empty.
  const wm2 = new FakeWindowManager({
    windows: [{ id: 7, width: 1200, height: 800, left: 44, top: 33, state: "normal" }],
    tabs: [{ id: 70, windowId: 7, active: true, restricted: false }]
  });
  const second = bootBackground({ wm: wm2, localBacking, resetSession: true });

  const before = await getState(second.send, 7, 70);
  assert.equal(before.selection.type, "preset");
  assert.equal(before.selection.id, "fhd");
  assert.equal(before.original.live, false);
  assert.equal(before.original.sameSession, false);
  assert.equal(before.original.width, 1366);

  const restored = await restore(second.send, 7, 70);
  assert.equal(restored.ok, true);
  assert.equal(restored.status, "restored-fallback");
  assert.equal(restored.fallback, true);
  assert.equal(restored.windowId, 7);
  assert.match(restored.note, /restarted or the extension reloaded/);
  // Saved size applied; the fallback does not move the window.
  assertSame(wm2.windows[0], { id: 7, width: 1366, height: 900, left: 44, top: 33, state: "normal" });
  assert.equal(restored.measured, true);
  assertSame(restored.actual, { width: 1350, height: 780 });

  const after = await getState(second.send, 7, 70);
  assert.equal(after.original, null);
  assert.equal(after.selection.type, "native");
  assert.equal(after.lastResult.status, "restored-fallback");
});

test("restore after an extension reload keeps working when the session survives", async () => {
  const localBacking = new Map();
  const sessionBacking = new Map();
  const wm1 = new FakeWindowManager();
  const first = bootBackground({ wm: wm1, localBacking, sessionBacking });
  await applyPreset(first.send, "xga");

  // Reloaded extension, same browser session: window ids are still valid.
  const wm2 = new FakeWindowManager({
    windows: [{ id: 1, width: 1040, height: 888, left: 100, top: 80, state: "normal" }],
    tabs: [{ id: 11, windowId: 1, active: true, restricted: false }]
  });
  const second = bootBackground({ wm: wm2, localBacking, sessionBacking });

  const restored = await restore(second.send);
  assert.equal(restored.status, "restored");
  assert.equal(restored.fallback, false);
  assertSame(wm2.windows[0], { id: 1, width: 1366, height: 900, left: 100, top: 80, state: "normal" });
  const after = await getState(second.send);
  assert.equal(after.original, null);
  assert.equal(after.selection.type, "native");
});

test("restore falls back to the current window when the original window was closed", async () => {
  const wm = new FakeWindowManager({
    tabs: [
      { id: 11, windowId: 1, active: true, restricted: false },
      { id: 21, windowId: 2, active: true, restricted: false }
    ],
    windows: [
      { id: 1, width: 1366, height: 900, left: 100, top: 80, state: "normal" },
      { id: 2, width: 1100, height: 760, left: 300, top: 200, state: "normal" }
    ]
  });
  const { send } = bootBackground({ wm });
  await applyPreset(send, "720p", 1, 11);

  // The user closes the original window; the popup now belongs to window 2.
  wm.windows = wm.windows.filter((w) => w.id !== 1);
  wm.tabs = wm.tabs.filter((t) => t.windowId !== 1);

  const restored = await restore(send, 2, 21);
  assert.equal(restored.ok, true);
  assert.equal(restored.status, "restored-fallback");
  assert.equal(restored.windowId, 2);
  assert.match(restored.note, /original window no longer exists/);
  assertSame(wm.windows[0], { id: 2, width: 1366, height: 900, left: 300, top: 200, state: "normal" });

  const state = await getState(send, 2, 21);
  assert.equal(state.original, null);
  assert.equal(state.selection.type, "native");
});

test("restore without a saved original reports native and does not resize", async () => {
  const wm = new FakeWindowManager();
  const { send } = bootBackground({ wm });

  const result = await restore(send);
  assert.equal(result.ok, true);
  assert.equal(result.status, "native");
  assert.match(result.note, /No original size is saved/);
  assert.equal(wm.updateCalls, 0);

  const state = await getState(send);
  assert.equal(state.selection.type, "native");
  assert.equal(state.lastResult.status, "native");
  assert.equal(state.custom, null, "custom inputs are not touched");
});

test("restricted pages: the resize is reported as estimated, never as matched", async () => {
  const wm = new FakeWindowManager({
    tabs: [{ id: 11, windowId: 1, active: true, restricted: true }]
  });
  const { send } = bootBackground({ wm });

  const stateBefore = await getState(send);
  assert.equal(stateBefore.measured, false);
  assert.equal(stateBefore.viewport, null);
  assert.equal(stateBefore.measureError, "permission");

  const result = await applyPreset(send, "customhd");
  assert.equal(result.ok, true);
  assert.equal(result.status, "estimated");
  assert.equal(result.measured, false);
  assert.equal(result.actual, null);
  assertSame(result.estimated, { width: 1080, height: 760 });
  assert.equal(result.resizes, 1);
  assert.match(result.note, /Estimated at about 1080 × 760/);
  assert.match(result.note, /could not be verified/);
  assert.equal(wm.windows[0].width, 1080);
  assert.equal(wm.windows[0].height, 850);

  const state = await getState(send);
  assert.equal(state.selection.id, "customhd");
  assert.equal(state.lastResult.status, "estimated");
  assert.equal(state.measured, false);
});

test("restricted pages reuse offsets learned from an earlier measurable page", async () => {
  const wm = new FakeWindowManager({
    chromeW: 16, chromeH: 134,
    tabs: [{ id: 11, windowId: 1, active: true, restricted: false }]
  });
  const { send } = bootBackground({ wm });

  // First apply on a regular page: learns chrome = 16 × 134.
  const first = await applyCustom(send, 1080, 760);
  assert.equal(first.status, "matched");

  // Same window, tab becomes restricted (e.g. navigated to about:addons).
  wm.windows[0].width = 1366;
  wm.windows[0].height = 900;
  wm.tabs[0].restricted = true;

  const second = await applyPreset(send, "svga");
  assert.equal(second.status, "estimated");
  assert.equal(second.measured, false);
  assertSame(second.estimated, { width: 800, height: 600 });
  assert.equal(wm.windows[0].width, 800 + 16);
  assert.equal(wm.windows[0].height, 600 + 134);
  assert.match(second.note, /could not be verified/);
});

test("missing or invalid tabs are handled gracefully", async () => {
  const wm = new FakeWindowManager({
    tabs: [{ id: 11, windowId: 1, active: true, restricted: false }]
  });
  const { send } = bootBackground({ wm });

  const state = await getState(send, W, 999); // tab id does not exist
  assert.equal(state.ok, true);
  assert.equal(state.measured, false);
  assert.equal(state.viewport, null);
  assert.equal(state.measureError, "tab-missing");

  // Applying still resizes the window; the measurement is reported as estimated.
  const result = await applyPreset(send, "vga", W, 999);
  assert.equal(result.ok, true);
  assert.equal(result.status, "estimated");
  assert.equal(result.measured, false);
  assertSame(wm.windows[0], { id: 1, width: 640, height: 570, left: 100, top: 80, state: "normal" });
  assertSame(result.estimated, { width: 640, height: 480 });
});

test("window resize failures are reported with clear messages and keep state consistent", async () => {
  const wm = new FakeWindowManager();
  const { send } = bootBackground({ wm });

  wm.failUpdates = "Invalid value for width";
  const rejected = await applyPreset(send, "fhd");
  assert.equal(rejected.ok, false);
  assert.equal(rejected.status, "error");
  assert.match(rejected.error, /rejected the requested window dimensions/);
  assert.equal(wm.updateCalls, 1);

  let state = await getState(send);
  assert.equal(state.selection, null, "a failed resize must not change the selection");
  assert.equal(state.original.width, 1366, "the original save point stays available");
  assert.equal(state.lastResult.status, "error");

  wm.failUpdates = "Invalid window ID: 1";
  const missing = await applyPreset(send, "fhd");
  assert.equal(missing.ok, false);
  assert.match(missing.error, /window is no longer available/);

  wm.failUpdates = "Something unexpected happened";
  const generic = await applyPreset(send, "fhd");
  assert.equal(generic.ok, false);
  assert.match(generic.error, /^Firefox could not complete the request: Something unexpected happened$/);

  // Once Firefox accepts the resize again, the original is still the first window state.
  wm.failUpdates = null;
  const ok = await applyPreset(send, "fhd");
  assert.equal(ok.status, "matched");
  state = await getState(send);
  assert.equal(state.original.width, 1366);
  assert.equal(state.original.height, 900);
  assert.equal(state.selection.id, "fhd");
});

test("closed windows produce a friendly error instead of a crash", async () => {
  const wm = new FakeWindowManager();
  const { send } = bootBackground({ wm });

  const result = await applyPreset(send, "fhd", 4242, 11);
  assert.equal(result.ok, false);
  assert.equal(result.status, "error");
  assert.match(result.error, /window is no longer available/);
  assert.equal(wm.updateCalls, 0);
});

test("a window manager that refuses to resize ends as inexact after one attempt", async () => {
  const wm = new FakeWindowManager({ refuseUpdates: true });
  const { send } = bootBackground({ wm });

  const result = await applyPreset(send, "fhd");
  assert.equal(result.ok, true);
  assert.equal(result.status, "inexact");
  assert.equal(result.measured, true);
  assertSame(result.actual, { width: 1350, height: 780 });
  assert.equal(result.resizes, 1);
  assert.equal(wm.updateCalls, 1, "no repeated attempts once the window manager refuses");
  assert.match(result.note, /Requested 1920 × 1080/);
  assert.match(result.note, /could not change the window size/);
  assert.equal(result.actual.width === 1920 && result.actual.height === 1080, false, "never falsely reports a match");

  const state = await getState(send);
  assert.equal(state.selection.id, "fhd");
  assert.equal(state.lastResult.status, "inexact");
});

test("the correction loop fixes a one-time chrome change (toolbar appearing)", async () => {
  const wm = new FakeWindowManager({ chromeW: 16, chromeH: 120, extraChromeAfterFirstUpdate: 24 });
  const { send } = bootBackground({ wm });

  const result = await applyPreset(send, "customhd");
  assert.equal(result.ok, true);
  assert.equal(result.status, "matched");
  assertSame(result.actual, { width: 1080, height: 760 });
  assert.equal(result.resizes, 2, "initial resize + one correction pass");
  assert.equal(wm.chromeH, 144);
  assert.equal(wm.windows[0].height, 760 + 144);
  assert.equal(wm.windows[0].width, 1080 + 16);
});

test("rounding window managers: unreachable sizes are reported as inexact, not matched", async () => {
  const wm = new FakeWindowManager({ roundTo: 4, roundMode: "nearest" });
  const { send } = bootBackground({ wm });

  const result = await applyCustom(send, 1081, 761);
  assert.equal(result.ok, true);
  assert.equal(result.status, "inexact");
  assert.notDeepEqual(result.actual, { width: 1081, height: 761 });
  assertSame(result.actual, { width: 1080, height: 760 });
  assert.ok(result.resizes <= 5);
  assert.ok(wm.updateCalls <= 5, "resize passes are bounded");
  assert.match(result.note, /Requested 1081 × 761/);
  assert.match(result.note, /1 px narrower and 1 px shorter/);
  assert.ok(result.note.length > 40);
});

test("the correction loop is bounded to 5 resize passes when the target is unreachable", async () => {
  const wm = new FakeWindowManager({ chromeW: 16, chromeH: 120, chromeGrowthPerUpdate: 3 });
  const { send } = bootBackground({ wm });

  const result = await applyCustom(send, 1080, 760);
  assert.equal(result.ok, true);
  assert.equal(result.status, "inexact");
  assert.equal(result.resizes, 5, "1 initial resize + 4 corrections");
  assert.equal(wm.updateCalls, 5);
  assert.ok(result.actual.height !== 760);
  assert.match(result.note, /stopped after 5 resize passes/);
  assert.equal(result.resizes <= 5, true);
});

test("screen-size limits are respected and honestly reported", async () => {
  // A small display: outer windows larger than 1200 × 720 are clamped.
  const wm = new FakeWindowManager({ maxOuterW: 1200, maxOuterH: 720 });
  const { send } = bootBackground({ wm });

  const result = await applyPreset(send, "fhd");
  assert.equal(result.ok, true);
  assert.equal(result.status, "inexact");
  assertSame(result.actual, { width: 1184, height: 600 });
  assert.ok(wm.updateCalls <= 5);
  assert.match(result.note, /Requested 1920 × 1080/);
  assert.equal(result.measured, true);
});

test("concurrent requests: the newest wins, the older is cancelled, updates never interleave", async () => {
  const wm = new FakeWindowManager({ updateDelayMs: 40 });
  const { send } = bootBackground({ wm });

  const firstPromise = applyPreset(send, "fhd");
  await new Promise((resolve) => setTimeout(resolve, 10));
  const secondPromise = applyPreset(send, "vga");

  const [firstResult, secondResult] = await Promise.all([firstPromise, secondPromise]);

  assert.equal(firstResult.cancelled, true);
  assert.equal(firstResult.status, "cancelled");
  assert.equal(secondResult.ok, true);
  assert.equal(secondResult.status, "matched");
  assertSame(secondResult.actual, { width: 640, height: 480 });
  assert.equal(wm.maxConcurrentUpdates, 1, "windows.update calls must never overlap");

  const state = await getState(send);
  assert.equal(state.selection.id, "vga");
  assert.equal(state.lastResult.status, "matched");
  assert.equal(state.lastResult.requested.id, "vga");
  assert.equal(state.original.width, 1366, "the original save point survives superseded requests");
  assert.equal(wm.windows[0].width, 656);
  assert.equal(wm.windows[0].height, 600);
});

test("a rapid preset click sequence always settles on the last requested preset", async () => {
  const wm = new FakeWindowManager({ updateDelayMs: 15 });
  const { send } = bootBackground({ wm });

  const ids = ["fhd", "hdplus", "hd", "720p", "svga"];
  const promises = ids.map((id, index) => new Promise((resolve) => setTimeout(() => resolve(applyPreset(send, id)), index * 4)));
  const results = await Promise.all(promises);
  const last = results[results.length - 1];

  assert.equal(last.ok, true);
  assert.equal(last.status, "matched");
  assert.equal(last.requested.id, "svga");
  assert.equal(results.slice(0, -1).every((r) => r.cancelled === true), true);

  const state = await getState(send);
  assert.equal(state.selection.id, "svga");
  assert.equal(state.lastResult.requested.id, "svga");
  assert.equal(wm.windows[0].width - wm.chromeW, 800);
  assert.equal(wm.windows[0].height - wm.chromeH, 600);
  assert.equal(wm.maxConcurrentUpdates, 1);
});

test("manual window changes are visible as drift in getState and fixed by re-applying", async () => {
  const wm = new FakeWindowManager();
  const { send } = bootBackground({ wm });

  const applied = await applyPreset(send, "vga");
  assert.equal(applied.status, "matched");
  const appliedOuter = { ...applied.outer };

  // The user resizes the window by hand.
  wm.externalResize(1, { width: 1000, height: 700 });
  let state = await getState(send);
  assert.equal(state.measured, true);
  assertSame(state.viewport, { width: 984, height: 580, clientWidth: 969, clientHeight: 580, dpr: 1 });
  assert.equal(state.selection.id, "vga");
  assertSame(state.lastResult.outer, appliedOuter);
  assertSame(state.window, { width: 1000, height: 700, state: "normal" });
  assert.notDeepEqual(state.window, state.lastResult.outer, "popup can detect manual drift");

  // Clicking the preset again corrects the drift.
  const reapplied = await applyPreset(send, "vga");
  assert.equal(reapplied.status, "matched");
  assertSame(reapplied.actual, { width: 640, height: 480 });
  state = await getState(send);
  assertSame(state.window, { width: 656, height: 600, state: "normal" });
  assert.equal(state.original.width, 1366, "original geometry is still intact after drift correction");
});

test("persistent state survives a restart (selection, custom resolution, original)", async () => {
  const localBacking = new Map();
  const sessionBacking = new Map();
  const wm1 = new FakeWindowManager();
  const first = bootBackground({ wm: wm1, localBacking, sessionBacking });
  await applyCustom(first.send, 1080, 760);

  const wm2 = new FakeWindowManager({ tabs: [{ id: 11, windowId: 1, active: true, restricted: false }] });
  const second = bootBackground({ wm: wm2, localBacking, resetSession: true });
  const state = await getState(second.send);

  assert.equal(state.selection.type, "custom");
  assert.equal(state.selection.width, 1080);
  assert.equal(state.selection.height, 760);
  assert.equal(state.custom.width, 1080);
  assert.equal(state.custom.height, 760);
  assert.equal(state.lastResult.status, "matched");
  assert.equal(state.original.width, 1366);
  assert.equal(state.original.height, 900);
  assert.equal(state.original.live, false);
  assert.equal(state.original.sameSession, false);
  assert.equal(state.busy, null);
});

test("only the first window keeps the single original save point", async () => {
  const wm = new FakeWindowManager({
    tabs: [
      { id: 11, windowId: 1, active: true, restricted: false },
      { id: 21, windowId: 2, active: true, restricted: false }
    ],
    windows: [
      { id: 1, width: 1366, height: 900, left: 100, top: 80, state: "normal" },
      { id: 2, width: 1100, height: 760, left: 300, top: 200, state: "normal" }
    ]
  });
  const { send } = bootBackground({ wm });

  await applyPreset(send, "720p", 1, 11);
  await applyPreset(send, "vga", 2, 21);

  let state = await getState(send, 2, 21);
  assert.equal(state.original.width, 1366);
  assert.equal(state.original.height, 900);
  assert.equal(state.original.windowId, 1);

  // Restore brings the saved original window back and clears the save point.
  const restored = await restore(send, 2, 21);
  assert.equal(restored.status, "restored");
  assert.equal(restored.windowId, 1);
  assertSame(wm.windows.find((w) => w.id === 1), { id: 1, width: 1366, height: 900, left: 100, top: 80, state: "normal" });

  state = await getState(send, 1, 11);
  assert.equal(state.original, null);
  assert.equal(state.selection.type, "native");
});

test("message router ignores unrelated and unknown messages", async () => {
  const wm = new FakeWindowManager();
  const { send } = bootBackground({ wm });

  assert.equal(await send({ type: "something-else" }), undefined);
  assert.equal(await send({ type: "reso:unknown" }), undefined);
  assert.equal(await send(null), undefined);
  assert.equal(await send({}), undefined);
  assert.equal(wm.updateCalls, 0);

  const missingWindow = await send({ type: "reso:restore" });
  assert.equal(missingWindow.ok, false);
  assert.match(missingWindow.error, /No browser window is available/);

  const missingApplyWindow = await send({ type: "reso:apply", resolution: { type: "preset", id: "vga" } });
  assert.equal(missingApplyWindow.ok, false);
  assert.match(missingApplyWindow.error, /No browser window is available/);
});

