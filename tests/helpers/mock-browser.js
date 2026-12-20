"use strict";

/*
 * In-memory mock of the Firefox WebExtension APIs used by RESO.
 * Used by tests/background.test.js to exercise the real background.js code
 * (control loop, persistence, restoration, concurrency) without a browser.
 */

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.resolve(__dirname, "..", "..");

function createStorageArea(backing = new Map()) {
  return {
    backing,
    async get(keys) {
      if (keys === null || keys === undefined) return Object.fromEntries(backing);
      const list = Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const key of list) {
        if (backing.has(key)) out[key] = clone(backing.get(key));
      }
      return out;
    },
    async set(items) {
      for (const [key, value] of Object.entries(items)) backing.set(key, clone(value));
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const key of list) backing.delete(key);
    },
    async clear() {
      backing.clear();
    }
  };
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/**
 * Window manager simulation.
 *
 * A window has outer dimensions (width/height) and a state. The content viewport
 * equals outer size minus the "chrome" (toolbars, tab bar, title bar, borders).
 * The simulation can round outer sizes, enforce minimum sizes, refuse updates,
 * or inject a one-time extra chrome offset to exercise the correction loop.
 */
class FakeWindowManager {
  constructor(options = {}) {
    this.chromeW = options.chromeW ?? 16;
    this.chromeH = options.chromeH ?? 120;
    this.minOuterW = options.minOuterW ?? 200;
    this.minOuterH = options.minOuterH ?? 200;
    this.maxOuterW = options.maxOuterW ?? 16384;
    this.maxOuterH = options.maxOuterH ?? 16384;
    this.roundTo = options.roundTo ?? 1; // round requested outer sizes up/down to a multiple
    this.roundMode = options.roundMode ?? "nearest";
    this.refuseUpdates = options.refuseUpdates ?? false;
    this.failUpdates = options.failUpdates ?? null; // Error message thrown by update()
    this.extraChromeAfterFirstUpdate = options.extraChromeAfterFirstUpdate ?? null;
    this.chromeGrowthPerUpdate = options.chromeGrowthPerUpdate ?? 0;
    this.updateDelayMs = options.updateDelayMs ?? 0;
    this.maxConcurrentUpdates = 0;
    this._concurrentUpdates = 0;
    this.windows = options.windows ?? [
      { id: 1, width: 1366, height: 900, left: 100, top: 80, state: "normal" }
    ];
    this.tabs = options.tabs ?? [{ id: 11, windowId: 1, active: true, restricted: false }];
    this.updates = [];
    this.updateCalls = 0;
    this._extraChromeApplied = false;
    this._currentWindowId = null;
  }

  _win(windowId) {
    const win = this.windows.find((w) => w.id === windowId);
    if (!win) {
      const error = new Error("Invalid window ID: " + windowId);
      throw error;
    }
    return win;
  }

  _snap(win) {
    return { id: win.id, width: win.width, height: win.height, left: win.left, top: win.top, state: win.state, focused: true };
  }

  /** The viewport a tab would measure right now. */
  viewportForTab(tabId) {
    const tab = this.tabs.find((t) => t.id === tabId);
    if (!tab) return null;
    const win = this.windows.find((w) => w.id === tab.windowId);
    if (!win) return null;
    return {
      innerWidth: win.width - this.chromeW,
      innerHeight: win.height - this.chromeH,
      clientWidth: win.width - this.chromeW - 15,
      clientHeight: win.height - this.chromeH,
      dpr: 1
    };
  }

  /**
   * Simulates the user (or Firefox) changing a window outside of RESO.
   */
  externalResize(windowId, patch) {
    const win = this._win(windowId);
    Object.assign(win, patch);
  }

  api() {
    const self = this;
    return {
      async get(windowId) {
        const win = self._win(windowId);
        return self._snap(win);
      },
      async update(windowId, patch) {
        self.updateCalls += 1;
        self._concurrentUpdates += 1;
        self.maxConcurrentUpdates = Math.max(self.maxConcurrentUpdates, self._concurrentUpdates);
        try {
          if (self.updateDelayMs) await new Promise((resolve) => setTimeout(resolve, self.updateDelayMs));
          return self._applyUpdate(windowId, patch);
        } finally {
          self._concurrentUpdates -= 1;
        }
      }
    };
  }

  _applyUpdate(windowId, patch) {
    const self = this;
    const win = self._win(windowId);
    self.updates.push({ windowId, patch: { ...patch } });
    if (self.failUpdates) throw new Error(self.failUpdates);
    if (self.refuseUpdates) return self._snap(win);

    if (patch.state && patch.state !== "normal") {
      win.state = patch.state;
      return self._snap(win);
    }
    win.state = "normal";

    if (patch.state === "normal" && !Number.isFinite(patch.width) && !Number.isFinite(patch.height)) {
      // Un-maximise only: keep the current dimensions.
      return self._snap(win);
    }

    // A one-time chrome change (e.g. a toolbar appearing) that requires correction.
    if (self.extraChromeAfterFirstUpdate && !self._extraChromeApplied) {
      self._extraChromeApplied = true;
      self.chromeH += self.extraChromeAfterFirstUpdate;
    }
    // A persistent per-resize chrome change: makes the target unreachable and
    // exercises the correction limit with a moving window size.
    if (self.chromeGrowthPerUpdate) self.chromeH += self.chromeGrowthPerUpdate;

    if (Number.isFinite(patch.left)) win.left = patch.left;
    if (Number.isFinite(patch.top)) win.top = patch.top;

    if (Number.isFinite(patch.width)) {
      let width = Math.round(patch.width);
      if (self.roundTo > 1) {
        const r = self.roundTo;
        width = self.roundMode === "down" ? Math.floor(width / r) * r : Math.round(width / r) * r;
      }
      win.width = Math.min(self.maxOuterW, Math.max(self.minOuterW, width));
    }
    if (Number.isFinite(patch.height)) {
      let height = Math.round(patch.height);
      if (self.roundTo > 1) {
        const r = self.roundTo;
        height = self.roundMode === "down" ? Math.floor(height / r) * r : Math.round(height / r) * r;
      }
      win.height = Math.min(self.maxOuterH, Math.max(self.minOuterH, height));
    }
    return self._snap(win);
  }

  scriptingApi() {
    const self = this;
    return {
      async executeScript({ target, files }) {
        if (!files || !files.includes("content/viewport.js")) throw new Error("Unexpected script injection");
        const tab = self.tabs.find((t) => t.id === target.tabId);
        if (!tab) throw new Error("Invalid tab ID: " + target.tabId);
        if (tab.restricted) throw new Error("Missing host permission for the tab");
        const viewport = self.viewportForTab(target.tabId);
        if (!viewport) throw new Error("Cannot access contents of the page");
        return [{ frameId: 0, result: viewport }];
      }
    };
  }

  tabsApi() {
    const self = this;
    return {
      async sendMessage(tabId, message) {
        if (message && message.type === "reso:measure") {
          const tab = self.tabs.find((t) => t.id === tabId);
          if (!tab) throw new Error("Could not establish connection. Receiving end does not exist.");
          if (tab.restricted) throw new Error("Missing host permission for the tab");
          const viewport = self.viewportForTab(tabId);
          if (!viewport) throw new Error("Could not establish connection. Receiving end does not exist.");
          return viewport;
        }
        throw new Error("Could not establish connection. Receiving end does not exist.");
      },
      async query(query) {
        return self.tabs
          .filter((t) => t.active && (query.windowId === undefined || t.windowId === query.windowId))
          .map((t) => ({ id: t.id, windowId: t.windowId, active: true }));
      }
    };
  }
}

/**
 * Boots the real background script inside a vm context with a mocked `browser`.
 * Local storage can be shared across "restarts" while session storage can be reset.
 */
function bootBackground({ wm, localBacking, sessionBacking, resetSession = false }) {
  const local = createStorageArea(localBacking || new Map());
  const session = createStorageArea(resetSession || !sessionBacking ? new Map() : sessionBacking);
  let listener = null;

  const browser = {
    storage: { local, session },
    windows: wm.api(),
    scripting: wm.scriptingApi(),
    tabs: wm.tabsApi(),
    runtime: {
      onMessage: {
        addListener(fn) {
          listener = fn;
        }
      }
    }
  };

  const context = vm.createContext({
    browser,
    console,
    setTimeout,
    clearTimeout
  });
  for (const file of ["shared/config.js", "background.js"]) {
    const code = fs.readFileSync(path.join(ROOT, file), "utf8");
    vm.runInContext(code, context, { filename: file });
  }

  async function send(message) {
    if (!listener) throw new Error("background listener not registered");
    // Firefox awaits a Promise returned by the listener.
    return await listener(message, {});
  }

  return { send, local, session, getListener: () => listener };
}

module.exports = { bootBackground, FakeWindowManager, ROOT };
