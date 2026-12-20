/*
 * RESO — Resolution Controller
 * Content script: measures the real layout viewport of the active tab.
 *
 * Injected on demand by the background script through browser.scripting.executeScript
 * (the popup's activeTab grant makes this possible without broad host permissions).
 *
 * It is written as a classic script whose last expression is the measurement object,
 * so injection returns the measurement directly. It also installs (once per page)
 * a runtime message listener so the background can re-measure without re-injecting.
 */
(() => {
  "use strict";

  const FLAG = "__resoViewportMeasure";
  const MESSAGE_TYPE = "reso:measure";

  function measure() {
    const root = document.documentElement;
    const innerWidth = window.innerWidth;
    const innerHeight = window.innerHeight;
    const clientWidth = root ? root.clientWidth : innerWidth;
    const clientHeight = root ? root.clientHeight : innerHeight;

    return {
      innerWidth,
      innerHeight,
      clientWidth,
      clientHeight,
      dpr: window.devicePixelRatio || 1,
      scrollbarWidth: Math.max(0, innerWidth - clientWidth),
      scrollbarHeight: Math.max(0, innerHeight - clientHeight),
      visibilityState: document.visibilityState || "visible"
    };
  }

  try {
    if (!globalThis[FLAG]) {
      globalThis[FLAG] = true;
      browser.runtime.onMessage.addListener((message) => {
        if (message && message.type === MESSAGE_TYPE) {
          return Promise.resolve(measure());
        }
        return undefined;
      });
    }
  } catch (error) {
    // Messaging is optional: the injection return value is still available.
  }

  return measure();
})();
