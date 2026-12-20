"use strict";

/*
 * RESO — Resolution Controller · Popup controller
 *
 * The popup is only a view: all resizing, measuring and persistence happens in
 * background.js. The popup asks the background for a state snapshot, sends
 * apply/restore requests, and renders the outcome. If the popup is closed while a
 * request is running, the background job finishes and the next popup open shows it.
 */

(() => {
  const CONFIG = globalThis.RESO_CONFIG;
  const PRESETS = CONFIG.presets;
  const LIMITS = CONFIG.limits;

  const SEND_TIMEOUT_MS = 15000;
  const POLL_INTERVAL_MS = 250;
  const MAX_POLL_FAILURES = 20;
  const DEFAULT_CUSTOM = Object.freeze({ width: 1080, height: 760 });

  const state = {
    windowId: null,
    tabId: null,
    snapshot: null,
    actionBusy: false,
    actionKind: null,
    actionStatus: "",
    pendingKey: null,
    error: null,
    validationError: null,
    pollTimer: null,
    pollFailures: 0
  };

  const els = {};
  const presetButtons = new Map();

  /* ------------------------------------------------------------------ */
  /* Startup                                                             */
  /* ------------------------------------------------------------------ */

  async function init() {
    cacheElements();
    buildPresets();
    bindEvents();

    els.footerVersion.textContent = `RESO v${CONFIG.version}`;
    els.customRangeHint.textContent = `${LIMITS.minWidth}–${LIMITS.maxWidth} × ${LIMITS.minHeight}–${LIMITS.maxHeight} px`;
    render();

    let tab = null;
    try {
      const tabs = await browser.tabs.query({ active: true, currentWindow: true });
      tab = tabs && tabs[0] ? tabs[0] : null;
    } catch (error) {
      tab = null;
    }

    if (!tab || typeof tab.windowId !== "number") {
      state.error = "No active browser window was found. Open a normal Firefox window and try again.";
      render();
      return;
    }

    state.windowId = tab.windowId;
    state.tabId = typeof tab.id === "number" ? tab.id : null;

    const ok = await refreshSnapshot();
    if (!ok) {
      state.error = "RESO's background script is not responding. Reload the extension from about:debugging and reopen the popup.";
    } else {
      prefillCustomInputs();
    }
    render();

    if (state.snapshot && state.snapshot.busy) schedulePoll();
  }

  function cacheElements() {
    const ids = [
      "app", "errorBanner", "errorBannerText", "errorBannerClose",
      "statusBadge", "statusBadgeText", "viewportNumber", "vpPrefix", "vpWidth", "vpHeight",
      "statRequested", "statActual", "statStatus", "statusNote",
      "presetGrid", "nativeBtn",
      "customActiveChip", "customRangeHint", "customForm", "customWidth", "customHeight",
      "widthField", "heightField", "applyCustomBtn", "customError", "customErrorText",
      "restoreBtn", "originalMeta", "footerVersion"
    ];
    for (const id of ids) els[id] = document.getElementById(id);
    els.applyCustomText = els.applyCustomBtn.querySelector(".btn-text");
    els.nativeHint = els.nativeBtn.querySelector(".native-hint");
  }

  function buildPresets() {
    const fragment = document.createDocumentFragment();
    for (const preset of PRESETS) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "preset";
      button.dataset.key = `preset:${preset.id}`;
      button.dataset.presetId = preset.id;
      button.setAttribute("aria-pressed", "false");
      button.title = `Apply ${preset.name} — ${preset.width} × ${preset.height} viewport`;

      const name = document.createElement("span");
      name.className = "preset-name";
      name.textContent = preset.name;

      const dims = document.createElement("span");
      dims.className = "preset-dims";
      dims.textContent = `${preset.width} × ${preset.height}`;

      button.append(name, dims);
      button.addEventListener("click", () => applyPreset(preset));

      presetButtons.set(`preset:${preset.id}`, button);
      fragment.appendChild(button);
    }
    els.presetGrid.appendChild(fragment);
  }

  function bindEvents() {
    els.nativeBtn.addEventListener("click", () => restoreOriginal("native"));
    els.restoreBtn.addEventListener("click", () => restoreOriginal("restore"));
    els.customForm.addEventListener("submit", onSubmitCustom);
    els.customWidth.addEventListener("input", onCustomInput);
    els.customHeight.addEventListener("input", onCustomInput);
    els.errorBannerClose.addEventListener("click", () => {
      state.error = null;
      render();
    });
    window.addEventListener("unload", () => {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    });
  }

  function prefillCustomInputs() {
    const snap = state.snapshot;
    let width = DEFAULT_CUSTOM.width;
    let height = DEFAULT_CUSTOM.height;
    if (snap && snap.custom && Number.isFinite(snap.custom.width) && Number.isFinite(snap.custom.height)) {
      width = snap.custom.width;
      height = snap.custom.height;
    } else if (snap && snap.selection && snap.selection.type === "custom") {
      width = snap.selection.width;
      height = snap.selection.height;
    }
    els.customWidth.value = String(width);
    els.customHeight.value = String(height);
  }

  /* ------------------------------------------------------------------ */
  /* Messaging                                                           */
  /* ------------------------------------------------------------------ */

  function describeRuntimeError(error) {
    const text = String((error && error.message) || error || "");
    if (/Receiving end does not exist|Could not establish connection|message port closed/i.test(text)) {
      return "RESO's background script is not responding. Reload the extension from about:debugging and reopen the popup.";
    }
    if (/Extension context invalidated|context.*invalid/i.test(text)) {
      return "The extension was reloaded. Close and reopen the popup.";
    }
    return "RESO could not reach its background script. Reopen the popup and try again.";
  }

  async function send(message) {
    try {
      const response = await browser.runtime.sendMessage(message);
      if (response === undefined || response === null) {
        return { ok: false, status: "error", error: "RESO's background script did not respond. Reload the extension from about:debugging and try again." };
      }
      return response;
    } catch (error) {
      return { ok: false, status: "error", error: describeRuntimeError(error) };
    }
  }

  function sendWithTimeout(message) {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve({
          ok: false,
          status: "error",
          error: "RESO timed out waiting for Firefox. The window may still be resizing — try again in a moment."
        });
      }, SEND_TIMEOUT_MS);

      send(message).then((response) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(response);
      });
    });
  }

  async function refreshSnapshot() {
    if (typeof state.windowId !== "number") return false;
    const snapshot = await send({ type: "reso:getState", windowId: state.windowId, tabId: state.tabId });
    if (snapshot && snapshot.ok) {
      state.snapshot = snapshot;
      return true;
    }
    return false;
  }

  /* ------------------------------------------------------------------ */
  /* Busy / polling                                                      */
  /* ------------------------------------------------------------------ */

  function isBusy() {
    return state.actionBusy || Boolean(state.snapshot && state.snapshot.busy);
  }

  function schedulePoll() {
    clearTimeout(state.pollTimer);
    state.pollTimer = setTimeout(async () => {
      state.pollTimer = null;
      if (state.actionBusy) {
        schedulePoll();
        return;
      }
      const ok = await refreshSnapshot();
      if (!ok) {
        state.pollFailures += 1;
        if (state.pollFailures < MAX_POLL_FAILURES) {
          schedulePoll();
          return;
        }
        state.error = "RESO's background script stopped responding. Close and reopen the popup.";
        state.pollFailures = 0;
        render();
        return;
      }
      state.pollFailures = 0;
      render();
      if (state.snapshot && state.snapshot.busy) schedulePoll();
    }, POLL_INTERVAL_MS);
  }

  /* ------------------------------------------------------------------ */
  /* User actions                                                        */
  /* ------------------------------------------------------------------ */

  function applyPreset(preset) {
    if (isBusy() || typeof state.windowId !== "number") return;
    state.validationError = null;
    runAction({
      kind: "apply",
      statusText: `Applying ${preset.name} · ${preset.width} × ${preset.height}…`,
      pendingKey: `preset:${preset.id}`,
      message: {
        type: "reso:apply",
        windowId: state.windowId,
        tabId: state.tabId,
        resolution: { type: "preset", id: preset.id, name: preset.name, width: preset.width, height: preset.height }
      }
    });
  }

  function restoreOriginal(trigger) {
    if (isBusy() || typeof state.windowId !== "number") return;
    const hasOriginal = Boolean(state.snapshot && state.snapshot.original);
    if (trigger !== "native" && !hasOriginal) return;
    state.validationError = null;
    runAction({
      kind: "restore",
      statusText: trigger === "native" ? "Switching to native window size…" : "Restoring original window size…",
      pendingKey: trigger === "native" ? "native-btn" : "restore-btn",
      message: { type: "reso:restore", windowId: state.windowId, tabId: state.tabId }
    });
  }

  function onCustomInput() {
    if (state.validationError) {
      state.validationError = null;
      render();
    }
  }

  function onSubmitCustom(event) {
    event.preventDefault();
    if (isBusy() || typeof state.windowId !== "number") return;

    const check = CONFIG.validateResolution(els.customWidth.value, els.customHeight.value);
    if (!check.ok) {
      state.validationError = { field: check.field, message: check.error };
      render();
      const field = check.field === "height" ? els.customHeight : els.customWidth;
      field.focus();
      if (typeof field.select === "function") field.select();
      return;
    }

    state.validationError = null;
    els.customWidth.value = String(check.width);
    els.customHeight.value = String(check.height);
    runAction({
      kind: "apply",
      statusText: `Applying custom ${check.width} × ${check.height}…`,
      pendingKey: "custom",
      message: {
        type: "reso:apply",
        windowId: state.windowId,
        tabId: state.tabId,
        resolution: { type: "custom", width: check.width, height: check.height }
      }
    });
  }

  async function runAction(action) {
    if (isBusy()) return;
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
    state.pollFailures = 0;
    state.error = null;
    state.actionBusy = true;
    state.actionKind = action.kind;
    state.actionStatus = action.statusText;
    state.pendingKey = action.pendingKey;
    render();

    const response = await sendWithTimeout(action.message);

    state.actionBusy = false;
    state.actionKind = null;
    state.actionStatus = "";
    state.pendingKey = null;

    if (response && response.cancelled) {
      // A newer resize request superseded this one; show the newer state below.
    } else if (!response || !response.ok) {
      state.error = (response && response.error) || "RESO could not complete the request. Try again.";
    }

    const ok = await refreshSnapshot();
    if (!ok && !state.error) {
      state.error = "RESO could not read the window state. Reopen the popup and try again.";
    }
    render();

    if (state.snapshot && state.snapshot.busy) schedulePoll();
  }

  /* ------------------------------------------------------------------ */
  /* View model                                                          */
  /* ------------------------------------------------------------------ */

  function matchingLastResult(snap, selection) {
    const last = snap && snap.lastResult;
    if (!last || !last.requested) return null;
    if (selection.type === "preset") {
      return last.requested.type === "preset" && last.requested.id === selection.id ? last : null;
    }
    if (selection.type === "custom") {
      return last.requested.width === selection.width && last.requested.height === selection.height ? last : null;
    }
    return null;
  }

  function buildView() {
    const snap = state.snapshot;
    const view = {
      badge: "loading",
      badgeText: "Measuring…",
      numberKind: "empty",
      prefix: "",
      width: "—",
      height: "—",
      requested: "—",
      actual: "—",
      status: "Measuring…",
      numberLabel: "Viewport not available",
      note: "",
      noteTone: "info",
      selectedKey: null,
      customActive: false
    };

    if (!snap) {
      if (state.error) {
        // The error banner above already explains the failure in full, so no
        // extra note is needed here (keeps the popup compact).
        view.badge = "error";
        view.badgeText = "Error";
        view.requested = "—";
        view.actual = "Unavailable";
        view.status = "Unavailable";
      }
      return view;
    }

    const selection = snap.selection;
    const isResolution = Boolean(selection && (selection.type === "preset" || selection.type === "custom"));
    const isNative = Boolean(selection && selection.type === "native");
    const actual = snap.measured && snap.viewport ? { width: snap.viewport.width, height: snap.viewport.height } : null;

    if (isResolution) {
      view.selectedKey = selection.type === "preset" ? `preset:${selection.id}` : "custom";
      view.customActive = selection.type === "custom";
      view.requested = `${selection.width} × ${selection.height}`;
    } else if (isNative) {
      view.selectedKey = "native";
      view.requested = "Native";
    }

    const showActual = () => {
      if (!actual) return;
      view.numberKind = "value";
      view.prefix = "";
      view.width = String(actual.width);
      view.height = String(actual.height);
      view.actual = `${actual.width} × ${actual.height}`;
      view.numberLabel = `${actual.width} by ${actual.height}`;
    };

    // A request is running in this popup.
    if (state.actionBusy) {
      showActual();
      view.badge = "busy";
      view.badgeText = state.actionKind === "restore" ? "Restoring…" : "Resizing…";
      view.status = "In progress";
      view.note = `${state.actionStatus} Resizing the window and measuring the real viewport. You can close this popup — the resize keeps running in the background.`;
      return view;
    }

    // A request started earlier (for example from a popup that was closed) is still running.
    if (snap.busy) {
      showActual();
      view.badge = "busy";
      view.badgeText = snap.busy.kind === "restore" ? "Restoring…" : "Resizing…";
      view.status = "In progress";
      view.note = `A resize (${snap.busy.label}) is in progress. This view updates automatically when it finishes.`;
      return view;
    }

    // The last request failed.
    if (state.error) {
      if (actual) showActual();
      else view.actual = "Not measurable";
      view.badge = "error";
      view.badgeText = "Error";
      view.status = "Failed";
      view.note = "The last request could not be completed. See the error message above.";
      view.noteTone = "warn";
      return view;
    }

    // The viewport cannot be measured on this page (restricted browser/add-on page).
    if (!actual) {
      view.actual = "Not measurable";
      view.numberKind = "empty";
      if (isResolution) {
        const last = matchingLastResult(snap, selection);
        const sameOuter = Boolean(last && last.estimated && last.outer && snap.window && last.outer.width === snap.window.width && last.outer.height === snap.window.height);
        if (last && last.status === "estimated" && sameOuter) {
          view.badge = "estimated";
          view.badgeText = "Estimated";
          view.status = "Estimated";
          view.numberKind = "estimated";
          view.prefix = "≈";
          view.width = String(last.estimated.width);
          view.height = String(last.estimated.height);
          view.actual = `≈ ${last.estimated.width} × ${last.estimated.height}`;
          view.numberLabel = `Estimated viewport, about ${last.estimated.width} by ${last.estimated.height}`;
          view.note = last.note;
          view.noteTone = "warn";
        } else {
          view.badge = "unmeasurable";
          view.badgeText = "Unmeasurable";
          view.status = "Unverified";
          view.note = "Firefox does not allow RESO to measure this page (browser and add-on pages are restricted), so the viewport cannot be verified here. Open a regular website tab to measure and correct the viewport.";
          view.noteTone = "warn";
        }
      } else {
        view.badge = "unmeasurable";
        view.badgeText = "Unmeasurable";
        view.status = "Unverified";
        view.note = "Firefox does not allow RESO to measure this page (browser and add-on pages are restricted). Presets still resize the window; open a regular website tab to see and verify the real viewport.";
        view.noteTone = "info";
      }
      return view;
    }

    showActual();

    // A resolution is selected: compare the real viewport with what was requested.
    if (isResolution) {
      const matches = actual.width === selection.width && actual.height === selection.height;
      if (matches) {
        view.badge = "matched";
        view.badgeText = "Matched";
        view.status = "Matched";
        view.note = "";
        return view;
      }

      view.badge = "inexact";
      view.badgeText = "Inexact";
      view.status = "Inexact";
      view.noteTone = "warn";

      const last = matchingLastResult(snap, selection);
      const sameOuter = Boolean(last && last.outer && snap.window && last.outer.width === snap.window.width && last.outer.height === snap.window.height);
      const sameActual = Boolean(last && last.actual && last.actual.width === actual.width && last.actual.height === actual.height);

      if (last && last.status === "inexact" && sameOuter && sameActual && last.note) {
        view.note = last.note;
      } else if (last && last.status === "matched" && sameOuter) {
        view.note = `Requested ${selection.width} × ${selection.height}, but the page now measures ${actual.width} × ${actual.height} although the window size is unchanged. Page zoom or fullscreen content may have changed — click the preset again to re-apply and correct it.`;
      } else {
        view.note = `Requested ${selection.width} × ${selection.height}, but the window currently measures ${actual.width} × ${actual.height}. The window was probably resized manually or changed by Firefox — click the preset again to re-apply and correct it.`;
      }
      return view;
    }

    // Native / nothing selected.
    view.badge = "native";
    view.badgeText = "Native";
    view.status = "Native";
    if (isNative) {
      const last = snap.lastResult;
      const fresh = last && ["restored", "restored-fallback", "native"].includes(last.status) && last.finishedAt >= (selection.appliedAt || 0) - 1500;
      view.note = fresh && last.note ? last.note : "The window is using its natural size.";
    } else {
      view.note = "Pick a preset or enter a custom resolution. RESO saves your original window size automatically before the first resize.";
    }
    return view;
  }

  /* ------------------------------------------------------------------ */
  /* Rendering                                                           */
  /* ------------------------------------------------------------------ */

  function setAriaInvalid(element, invalid) {
    if (invalid) element.setAttribute("aria-invalid", "true");
    else element.removeAttribute("aria-invalid");
  }

  function render() {
    const snap = state.snapshot;
    const view = buildView();
    const busy = isBusy();
    const hasWindow = typeof state.windowId === "number";
    // Without a snapshot the popup cannot talk to the background script, so the
    // controls stay disabled until the popup is reopened after a reload.
    const controlsDisabled = busy || !hasWindow || !snap;

    // Status badge.
    els.statusBadge.dataset.status = view.badge;
    els.statusBadgeText.textContent = view.badgeText;

    // Measured viewport headline.
    els.viewportNumber.dataset.kind = view.numberKind;
    els.vpPrefix.hidden = !view.prefix;
    els.vpPrefix.textContent = view.prefix || "";
    els.vpWidth.textContent = view.width;
    els.vpHeight.textContent = view.height;
    els.viewportNumber.setAttribute("aria-label", view.numberLabel);

    // Requested / actual / status rows.
    els.statRequested.textContent = view.requested;
    els.statActual.textContent = view.actual;
    els.statStatus.textContent = view.status;
    els.statRequested.title = view.requested;
    els.statActual.title = view.actual;
    els.statStatus.title = view.status;

    // Explanation note.
    els.statusNote.hidden = !view.note;
    els.statusNote.textContent = view.note || "";
    els.statusNote.dataset.tone = view.noteTone;

    // Error banner.
    els.errorBanner.hidden = !state.error;
    els.errorBannerText.textContent = state.error || "";

    // Presets.
    for (const [key, button] of presetButtons) {
      const selected = view.selectedKey === key;
      button.classList.toggle("is-selected", selected);
      button.setAttribute("aria-pressed", selected ? "true" : "false");
      button.classList.toggle("is-pending", state.pendingKey === key);
      button.disabled = controlsDisabled;
    }

    // Native / Default.
    const nativeSelected = view.selectedKey === "native";
    els.nativeBtn.classList.toggle("is-selected", nativeSelected);
    els.nativeBtn.setAttribute("aria-pressed", nativeSelected ? "true" : "false");
    els.nativeBtn.classList.toggle("is-pending", state.pendingKey === "native-btn");
    els.nativeBtn.disabled = controlsDisabled;

    // Custom resolution.
    const customDisabled = controlsDisabled;
    const customPending = state.pendingKey === "custom";
    els.customWidth.disabled = customDisabled;
    els.customHeight.disabled = customDisabled;
    els.applyCustomBtn.disabled = customDisabled;
    els.applyCustomBtn.classList.toggle("is-pending", customPending);
    els.applyCustomBtn.setAttribute("aria-busy", customPending ? "true" : "false");
    els.applyCustomText.textContent = customPending ? "Applying…" : "Apply Resolution";
    els.customActiveChip.hidden = !view.customActive;
    els.customForm.classList.toggle("is-selected", view.customActive);
    els.customForm.dataset.active = view.customActive ? "true" : "false";

    const validation = state.validationError;
    els.customError.hidden = !validation;
    els.customErrorText.textContent = validation ? validation.message : "";
    els.customForm.classList.toggle("is-invalid", Boolean(validation));
    const widthInvalid = Boolean(validation && validation.field === "width");
    const heightInvalid = Boolean(validation && validation.field === "height");
    els.widthField.classList.toggle("has-error", widthInvalid);
    els.heightField.classList.toggle("has-error", heightInvalid);
    setAriaInvalid(els.customWidth, widthInvalid);
    setAriaInvalid(els.customHeight, heightInvalid);

    // Restore original.
    const original = snap ? snap.original : null;
    const restorePending = state.pendingKey === "restore-btn";
    els.restoreBtn.disabled = controlsDisabled || !original;
    els.restoreBtn.classList.toggle("is-pending", restorePending);
    els.restoreBtn.title = original
      ? "Restore the window to its saved original size"
      : "Nothing to restore yet — the original size is saved automatically before the first resize";

    if (original) {
      let text = `Saved original: ${original.width} × ${original.height}`;
      if (original.state === "maximized") text += " · maximized";
      else if (original.state === "fullscreen") text += " · fullscreen";
      if (!original.live) text += " · applies to this window";
      els.originalMeta.textContent = text;
      els.originalMeta.classList.add("has-original");
      els.nativeHint.textContent = `${original.width} × ${original.height} saved`;
    } else {
      els.originalMeta.textContent = "Original size is saved automatically before the first resize.";
      els.originalMeta.classList.remove("has-original");
      els.nativeHint.textContent = "Original window size";
    }

    els.app.dataset.busy = busy ? "true" : "false";
    els.app.setAttribute("aria-busy", busy ? "true" : "false");
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
})();
