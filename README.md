# RESO — Resolution Controller

A lightweight Firefox extension that sets the **real browser viewport** to common screen resolutions — without CSS zoom, page scaling or any injected layout tricks.

RESO resizes the actual Firefox window, measures the resulting page viewport, corrects the window size in a small bounded loop, and tells you honestly whether the requested resolution was reached. Your original window size is saved automatically so you can restore it at any time.

<p align="center">
  <img src="docs/popup.png" width="366" alt="RESO popup showing a matched 1080 × 760 viewport, the preset grid, custom resolution inputs and the Restore Original button">
</p>

## Features

- **Real viewport resizing** — resizes the browser window; it never applies CSS `zoom`, `transform: scale()` or a device-emulation overlay.
- **Eight ready-made presets** — Full HD, HD+, HD, 720p, Custom HD, XGA, SVGA and VGA.
- **Custom resolution** — enter any width and height between 320–7680 × 240–4320 px, press Enter or click **Apply Resolution**; the last custom size is remembered.
- **Measured, not assumed** — reports the **requested** viewport, the **actual** measured page viewport (`window.innerWidth × window.innerHeight`) and a status of **Matched**, **Inexact** or **Estimated**.
- **Bounded correction loop** — after the first resize, RESO measures the page and nudges the window until the viewport matches, stopping as soon as it matches or after at most 5 resize passes. It never loops forever.
- **Original size restore** — the first window resized has its geometry (size, position and maximised state) saved once. **Restore Original** brings it back and clears the save point.
- **Persistent settings** — selection, last custom resolution, saved original size and last result survive popup closes, extension reloads and Firefox restarts (using `storage.local` and `storage.session`).
- **Safe under concurrency** — resize requests are queued; a newer request supersedes an older one, and window updates never overlap.
- **Restricted pages handled honestly** — on `about:` and add-on pages Firefox does not allow measurement. RESO still resizes using known or default browser-chrome offsets but reports the result as **Estimated**, never as matched.
- **Compact dark popup** — fits Firefox's 600 px popup height, keyboard accessible, with loading, busy and error states.
- **No dependencies, no build step, no tracking** — plain HTML/CSS/JavaScript, Manifest V3, no external requests, no analytics.

## Built-in presets

| Preset     | Viewport      |
| ---------- | ------------- |
| Full HD    | 1920 × 1080   |
| HD+        | 1600 × 900    |
| HD         | 1366 × 768    |
| 720p       | 1280 × 720    |
| Custom HD  | 1080 × 760    |
| XGA        | 1024 × 768    |
| SVGA       | 800 × 600     |
| VGA        | 640 × 480     |

**Native / Default** switches back to the window's natural size. If an original size is saved, it restores it; otherwise it simply reports the current state without resizing.

## Installation

RESO is not published on addons.mozilla.org; load it directly from this repository as a temporary add-on.

### Option A — load from source (development)

1. Download or clone this repository.
2. Open Firefox and go to `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on…**.
4. Select `manifest.json` in the project folder (or inside the extracted release ZIP).
5. The RESO icon appears in the toolbar (or under the extensions puzzle-piece menu). Pin it for quick access.

Temporary add-ons stay loaded until Firefox is closed. After a restart, repeat the steps above.

### Option B — load the release ZIP

1. Download `reso-firefox-v1.0.0.zip` from the [Releases page](https://github.com/stylianosGif/reso-firefox/releases/tag/v1.0.0).
2. Extract it to a folder you want to keep.
3. Load `manifest.json` from that folder via `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…**.

## Usage

1. Open the tab whose page you want to size, then click the RESO toolbar icon.
2. Click a preset, or type a width and height and press **Enter** / **Apply Resolution**.
3. RESO resizes the window, measures the page viewport and shows:
   - the measured viewport in large digits,
   - **Requested**, **Actual** and **Status**,
   - a short note when something needs explaining.
4. Click **Restore Original** (or **Native / Default**) to return the window to the size and position it had before the first resize.

### Statuses

| Status           | Meaning                                                                                                   |
| ---------------- | --------------------------------------------------------------------------------------------------------- |
| **Matched**      | The measured viewport equals the requested viewport exactly.                                              |
| **Inexact**      | The window was resized but the viewport settled at different dimensions (reported with the real numbers). |
| **Estimated**    | The page cannot be measured (restricted page), so the viewport is only estimated from the window size.    |
| **Native**       | The window is at its natural/original size; no resolution is being enforced.                             |
| **Unmeasurable** | The current page is restricted and no estimate is available yet.                                          |
| **In progress**  | A resize is running (also shown when the popup is reopened while a job is still finishing).              |
| **Failed**       | Firefox rejected the request or the window/tab disappeared; the message banner explains what happened.   |

### Resizing versus zooming

RESO changes the browser window's outer size so that the page's layout viewport becomes the chosen resolution. It does **not** change page zoom. On displays smaller than the requested resolution (or with OS display scaling), the operating system or window manager may clamp the window. When that happens RESO reports **Inexact** and shows the size it actually reached.

## How it works

- `popup/` is a pure view. It asks the background script for a state snapshot, sends apply/restore requests and renders the result.
- `background.js` validates the request, saves the original window geometry once, resizes the window with `browser.windows.update`, injects `content/viewport.js` into the active tab with `browser.scripting.executeScript` (using the `activeTab` grant) and reads `window.innerWidth × window.innerHeight`.
- Browser chrome (tab strip, toolbars, window borders) is derived from `windows.get()` outer dimensions minus the measured viewport, then refined in a closed loop: resize → wait → measure → correct. At most 5 resize passes are performed and already-tried sizes are skipped.
- Requests are serialized through a promise chain. A new request cancels the previous one, and results of cancelled requests are never persisted.
- The original geometry is stored in `browser.storage.local` under `reso.original` and cleared only after a successful restore. A random per-browser-session id in `browser.storage.session` lets RESO detect when the saved `windowId` no longer refers to the same window.
- The last custom resolution, current selection and last result are persisted in `browser.storage.local`; nothing is sent anywhere.

## Permissions

| Permission  | Why it is needed                                                                                     |
| ----------- | ---------------------------------------------------------------------------------------------------- |
| `storage`   | Save the original window geometry, the selected resolution, the last custom size and the last result. |
| `activeTab` | Temporarily access the active tab after you click the RESO toolbar button, so the page viewport can be measured. |
| `scripting` | Inject the tiny `content/viewport.js` measuring script into that active tab.                          |

RESO requests **no host permissions**, has no content scripts running permanently, makes no network requests and declares `data_collection_permissions.required: ["none"]`. The measuring script is only injected on demand when you open the popup.

## Behavior in edge cases

- **Restricted pages** (`about:`, add-on pages, PDF viewer, missing tab/permission): measurement is impossible. RESO estimates the viewport using offsets learned from an earlier measurable page in this session (or a sensible default) and reports **Estimated**. The estimate is never labelled Matched.
- **Firefox restart**: `windowId` values are not stable across restarts. After a restart, **Restore Original** applies the saved width/height to the window you opened the popup in, leaves its position alone and clears the saved state. The note explains this. There is no automatic resize on startup.
- **Extension reload in the same browser session**: the saved `windowId` is still valid, so restore targets the original window normally.
- **Original window closed**: restore falls back to the popup's current window, applies the saved size without moving it, explains the fallback and clears the state.
- **Maximised or fullscreen original**: the original state is saved before un-maximising. Restoring returns the window to the maximised/fullscreen state.
- **Manual window resize after applying**: the popup compares the live viewport with the selected resolution and shows **Inexact** with a note suggesting to click the preset again. Re-applying corrects the drift and keeps the original save point.
- **Popup closed mid-resize**: the background job keeps running and persists its result. Reopening the popup shows the running job and updates automatically when it finishes.
- **Window manager refuses or rounds sizes**: RESO stops early, does not retry pointlessly and reports the real viewport and delta.

## Compatibility

- Firefox **140 or newer** on desktop (Manifest V3 with `browser_specific_settings.gecko.strict_min_version`). Manifest declares Android compatibility for Firefox 142+, but this release is designed, styled and tested for desktop Firefox.
- Not compatible with Chrome/Edge as-is (uses Firefox's `browser.*` promise API and `background.scripts` in Manifest V3).

## Development and testing

No build system or npm dependencies are required to run the extension.

```bash
# Background integration tests (Node 18+; uses node:test, no packages to install)
cd reso-firefox
node --test tests/background.test.js

# Popup UI tests (Python 3.10+ with Playwright and headless Chromium installed)
python tests/test_popup_ui.py

# Lint the extension (Firefox Add-ons linter via npx)
npx --yes web-ext@10.10.0 lint
```

### What the tests cover

- **`tests/background.test.js`** loads the real `shared/config.js` and `background.js` into a Node `vm` context and drives them through the runtime message API against an in-memory Firefox mock (`tests/helpers/mock-browser.js`). 27 tests cover all eight presets, exact matching without moving the window, custom resolutions and storage, validation rejections, single original save point and exact restore, maximised windows, restart and extension-reload restore paths, closed original windows, restricted pages (estimated, never matched), missing tabs, resize failures, refused resizes, one-time and unbounded chrome changes (5-pass cap), rounding window managers, display limits, concurrent/superseding requests, manual drift and message routing.
- **`tests/test_popup_ui.py`** renders the real `popup/popup.html`, `popup.css`, `popup.js` and `shared/config.js` in headless Chromium with a mocked `browser` runtime (`tests/helpers/popup-mock.js`) that simulates the background script. 706 checks cover structure and accessibility attributes, every preset click, custom validation (invalid values, boundaries, Enter key, Apply button, error clearing), remembered custom resolution, Matched / Inexact / Estimated / Unmeasurable / Native / Error / Busy rendering, polling when the popup is reopened during a job, error banner dismiss, layout fit within 600 px without horizontal overflow, and the measuring content script. Screenshots are written to `tests/screenshots/`.
- **Manual/real-browser smoke test**: the unpacked extension was loaded into Firefox 162.0.1 on Windows through `web-ext run`. Firefox registered the extension and its toolbar/browser-action button, and `web-ext` reported no startup errors. Automated tests do not drive real Firefox windows, so real window resizing, OS display-scaling limits and restore behavior were verified through the mock window manager and browser mocks rather than by scripted clicks in Firefox.

## Project structure

```
reso-firefox/
├── manifest.json            Manifest V3 definition
├── background.js            Resize, measure, correction loop, restore, state
├── shared/
│   └── config.js            Version, presets, limits and validation
├── content/
│   └── viewport.js          On-demand viewport measuring script
├── popup/
│   ├── popup.html           Popup markup
│   ├── popup.css            Popup styles
│   └── popup.js             Popup view controller
├── icons/
│   ├── icon-16.png
│   ├── icon-48.png
│   └── icon-128.png
├── docs/
│   └── popup.png            Screenshot used in this README
├── tests/
│   ├── background.test.js   Background integration tests (node:test)
│   ├── test_popup_ui.py     Popup UI tests (Playwright)
│   └── helpers/
│       ├── mock-browser.js  Firefox mock for background tests
│       └── popup-mock.js    Background mock for popup tests
├── releases/
│   └── reso-firefox-v1.0.0.zip
├── README.md
├── LICENSE
└── .gitignore
```

## Version

**1.0.0** — initial release. The popup footer and `shared/config.js` both display the version.

## License

[MIT](LICENSE) © 2026 stylianosGif
