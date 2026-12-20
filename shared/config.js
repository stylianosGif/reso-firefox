"use strict";

/*
 * RESO — Resolution Controller
 * Shared configuration and validation used by the background script and the popup.
 * Loaded as a classic script in both contexts (no modules, no build step).
 */

globalThis.RESO_CONFIG = {
  version: "1.0.0",

  // Built-in resolution presets. `id` values are persisted, so never rename them.
  presets: Object.freeze([
    Object.freeze({ id: "fhd", name: "Full HD", width: 1920, height: 1080 }),
    Object.freeze({ id: "hdplus", name: "HD+", width: 1600, height: 900 }),
    Object.freeze({ id: "hd", name: "HD", width: 1366, height: 768 }),
    Object.freeze({ id: "720p", name: "720p", width: 1280, height: 720 }),
    Object.freeze({ id: "customhd", name: "Custom HD", width: 1080, height: 760 }),
    Object.freeze({ id: "xga", name: "XGA", width: 1024, height: 768 }),
    Object.freeze({ id: "svga", name: "SVGA", width: 800, height: 600 }),
    Object.freeze({ id: "vga", name: "VGA", width: 640, height: 480 })
  ]),

  // Accepted custom viewport dimensions (CSS pixels).
  limits: Object.freeze({
    minWidth: 320,
    maxWidth: 7680,
    minHeight: 240,
    maxHeight: 4320
  }),

  /**
   * Validates a single dimension entered by the user.
   * Accepts digits only (no signs, decimals, spaces or letters).
   * @returns {{ok: true, value: number} | {ok: false, error: string, field: string}}
   */
  validateDimension(raw, label, field, min, max) {
    if (raw === null || raw === undefined || String(raw).trim() === "") {
      return { ok: false, field, error: `${label} is required.` };
    }
    const text = String(raw).trim();
    if (!/^\d+$/.test(text)) {
      return { ok: false, field, error: `${label} must be a whole number using digits only.` };
    }
    if (text.length > 6) {
      return { ok: false, field, error: `${label} must be between ${min} and ${max} px.` };
    }
    const value = Number(text);
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      return { ok: false, field, error: `${label} must be between ${min} and ${max} px.` };
    }
    return { ok: true, value };
  },

  /**
   * Validates a width/height pair.
   * @returns {{ok: true, width: number, height: number} | {ok: false, error: string, field: string}}
   */
  validateResolution(width, height) {
    const limits = this.limits;
    const w = this.validateDimension(width, "Width", "width", limits.minWidth, limits.maxWidth);
    if (!w.ok) return w;
    const h = this.validateDimension(height, "Height", "height", limits.minHeight, limits.maxHeight);
    if (!h.ok) return h;
    return { ok: true, width: w.value, height: h.value };
  }
};

Object.freeze(globalThis.RESO_CONFIG);
