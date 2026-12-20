"""Popup UI tests for RESO — Resolution Controller.

Runs popup/popup.html in headless Chromium (Playwright) against a mocked
`browser` runtime (tests/helpers/popup-mock.js) that simulates the background
script. The real popup.html, popup.css, popup.js and shared/config.js are used.

Usage:  python tests/test_popup_ui.py
"""

from __future__ import annotations

import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
POPUP_URL = (ROOT / "popup" / "popup.html").as_uri()
MOCK_SCRIPT = str(ROOT / "tests" / "helpers" / "popup-mock.js")
SHOTS = ROOT / "tests" / "screenshots"
SHOTS.mkdir(parents=True, exist_ok=True)

PRESETS = [
    ("fhd", "Full HD", 1920, 1080),
    ("hdplus", "HD+", 1600, 900),
    ("hd", "HD", 1366, 768),
    ("720p", "720p", 1280, 720),
    ("customhd", "Custom HD", 1080, 760),
    ("xga", "XGA", 1024, 768),
    ("svga", "SVGA", 800, 600),
    ("vga", "VGA", 640, 480),
]

VIEW_JS = """() => {
  const $ = (id) => document.getElementById(id);
  const text = (el) => (el ? el.textContent : null);
  return {
    badge: $('statusBadge').dataset.status,
    badgeText: text($('statusBadgeText')),
    numberKind: $('viewportNumber').dataset.kind,
    prefix: $('vpPrefix').hidden ? '' : text($('vpPrefix')),
    number: text($('vpWidth')) + ' × ' + text($('vpHeight')),
    requested: text($('statRequested')),
    actual: text($('statActual')),
    status: text($('statStatus')),
    note: $('statusNote').hidden ? '' : text($('statusNote')),
    noteTone: $('statusNote').dataset.tone,
    banner: $('errorBanner').hidden ? '' : text($('errorBannerText')),
    selected: Array.from(document.querySelectorAll('.preset.is-selected, #nativeBtn.is-selected, .custom-form.is-selected')).map((b) => b.dataset.key || 'native'),
    selectedPressed: Array.from(document.querySelectorAll('.preset[aria-pressed="true"], #nativeBtn[aria-pressed="true"], .custom-form[data-active="true"]')).map((b) => b.dataset.key || 'native'),
    pending: Array.from(document.querySelectorAll('.is-pending')).map((b) => b.dataset.key || b.id),
    customActiveChip: !$('customActiveChip').hidden,
    customError: $('customError').hidden ? '' : text($('customErrorText')),
    widthInvalid: $('customWidth').getAttribute('aria-invalid'),
    heightInvalid: $('customHeight').getAttribute('aria-invalid'),
    widthFieldError: $('widthField').classList.contains('has-error'),
    heightFieldError: $('heightField').classList.contains('has-error'),
    width: $('customWidth').value,
    height: $('customHeight').value,
    applyDisabled: $('applyCustomBtn').disabled,
    applyText: text(document.querySelector('#applyCustomBtn .btn-text')),
    applyPending: $('applyCustomBtn').classList.contains('is-pending'),
    restoreDisabled: $('restoreBtn').disabled,
    restorePending: $('restoreBtn').classList.contains('is-pending'),
    restoreMeta: text($('originalMeta')),
    restoreMetaClass: $('originalMeta').className,
    nativeHint: text(document.querySelector('#nativeBtn .native-hint')),
    nativeDisabled: $('nativeBtn').disabled,
    busy: $('app').dataset.busy,
    ariaBusy: $('app').getAttribute('aria-busy'),
    activeId: document.activeElement ? document.activeElement.id : null,
    presetsDisabled: Array.from(document.querySelectorAll('.preset')).every((b) => b.disabled),
    inputsDisabled: $('customWidth').disabled && $('customHeight').disabled,
    docHeight: Math.max(document.body.scrollHeight, Math.ceil(document.getElementById('app').getBoundingClientRect().bottom + 8)),
    docWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    messages: JSON.parse(JSON.stringify(window.__mock.messages)),
    counts: JSON.parse(JSON.stringify(window.__mock.counts)),
    mock: {
      applyBehavior: window.__mock.applyBehavior,
      custom: window.__mock.custom ? JSON.parse(JSON.stringify(window.__mock.custom)) : null,
      original: window.__mock.original ? JSON.parse(JSON.stringify(window.__mock.original)) : null,
      selection: window.__mock.selection ? JSON.parse(JSON.stringify(window.__mock.selection)) : null,
      window: JSON.parse(JSON.stringify(window.__mock.window))
    }
  };
}"""


class Checker:
    def __init__(self) -> None:
        self.passed = 0
        self.failed = 0
        self.failures: list[str] = []
        self.section = ""

    def start(self, title: str) -> None:
        self.section = title
        print(f"\n== {title}")

    def check(self, condition: bool, name: str, detail: str = "") -> bool:
        if condition:
            self.passed += 1
            print(f"  PASS  {name}")
            return True
        self.failed += 1
        message = f"{self.section}: {name}" + (f" -- {detail}" if detail else "")
        self.failures.append(message)
        print(f"  FAIL  {name}" + (f"  [{detail}]" if detail else ""))
        return False

    def eq(self, actual, expected, name: str) -> bool:
        return self.check(actual == expected, name, f"expected {expected!r}, got {actual!r}")

    def contains(self, haystack: str, needle: str, name: str) -> bool:
        return self.check(needle in (haystack or ""), name, f"{needle!r} not in {haystack!r}")


class PopupSession:
    """One browser context + page running the popup in a given mock scenario."""

    def __init__(self, browser, scenario: str, width: int = 366, height: int = 700, dsf: int = 1) -> None:
        self.context = browser.new_context(viewport={"width": width, "height": height}, device_scale_factor=dsf)
        self.page = self.context.new_page()
        self.errors: list[str] = []
        self.page.on("pageerror", lambda err: self.errors.append(f"pageerror: {err}"))
        self.page.on(
            "console",
            lambda msg: self.errors.append(f"console.{msg.type}: {msg.text}") if msg.type == "error" else None,
        )
        self.page.add_init_script(path=MOCK_SCRIPT)
        self.page.goto(f"{POPUP_URL}#scenario={scenario}")
        self._wait_ready()

    def _wait_ready(self) -> None:
        self.page.wait_for_function("() => document.getElementById('statusBadgeText').textContent !== 'Measuring…'", timeout=8000)
        self.page.wait_for_timeout(60)

    def view(self) -> dict:
        return self.page.evaluate(VIEW_JS)

    def set_mock(self, **values) -> None:
        self.page.evaluate("(values) => { Object.assign(window.__mock, values); }", values)

    def click_preset(self, preset_id: str) -> None:
        self.page.click(f'.preset[data-preset-id="{preset_id}"]')

    def wait_idle(self, timeout: int = 8000) -> None:
        self.page.wait_for_function(
            "() => document.getElementById('app').dataset.busy === 'false' && ['busy','loading'].indexOf(document.getElementById('statusBadge').dataset.status) === -1",
            timeout=timeout,
        )
        self.page.wait_for_timeout(50)

    def screenshot(self, name: str) -> None:
        v = self.view()
        height = int(v["docHeight"])
        self.page.set_viewport_size({"width": 366, "height": max(height, 100)})
        self.page.wait_for_timeout(80)
        self.page.screenshot(path=str(SHOTS / f"{name}.png"))

    def close(self) -> None:
        self.context.close()


def last_message(messages, mtype):
    for message in reversed(messages):
        if message.get("type") == mtype:
            return message
    return {}


def check_no_console_errors(chk: Checker, session: PopupSession, label: str) -> None:
    chk.check(not session.errors, f"{label}: no console or page errors", "; ".join(session.errors))


def layout_fits(chk: Checker, session: PopupSession, label: str, max_height: int = 600) -> None:
    v = session.view()
    chk.check(v["docHeight"] <= max_height, f"{label}: fits within the {max_height}px Firefox popup height without scrolling", f"height={v['docHeight']}")
    chk.check(v["docWidth"] <= v["clientWidth"], f"{label}: no horizontal overflow", f"scrollWidth={v['docWidth']} clientWidth={v['clientWidth']}")


# ---------------------------------------------------------------------------
# Test groups
# ---------------------------------------------------------------------------


def test_structure(browser, chk: Checker) -> None:
    chk.start("Structure, accessibility and fresh state")
    s = PopupSession(browser, "fresh")
    p = s.page
    v = s.view()

    info = p.evaluate(
        """() => {
          const $ = (id) => document.getElementById(id);
          const presets = Array.from(document.querySelectorAll('.preset')).map((b) => ({
            id: b.dataset.presetId, key: b.dataset.key, type: b.type, name: b.querySelector('.preset-name').textContent,
            dims: b.querySelector('.preset-dims').textContent, pressed: b.getAttribute('aria-pressed'), title: b.title, disabled: b.disabled
          }));
          const labels = Array.from(document.querySelectorAll('label')).map((l) => ({ for: l.htmlFor, text: l.textContent }));
          return {
            presets,
            labels,
            title: document.title,
            lang: document.documentElement.lang,
            brandTitle: document.querySelector('.brand-title').textContent,
            brandSubtitle: document.querySelector('.brand-subtitle').textContent,
            footer: $('footerVersion').textContent,
            rangeHint: $('customRangeHint').textContent,
            badgeRole: $('statusBadge').getAttribute('role'),
            badgeLive: $('statusBadge').getAttribute('aria-live'),
            bannerRole: $('errorBanner').getAttribute('role'),
            errorRole: $('customError').getAttribute('role'),
            widthDescribedBy: $('customWidth').getAttribute('aria-describedby'),
            heightDescribedBy: $('customHeight').getAttribute('aria-describedby'),
            widthAutocomplete: $('customWidth').getAttribute('autocomplete'),
            inputMode: $('customWidth').getAttribute('inputmode'),
            formNoValidate: $('customForm').noValidate,
            nativeType: $('nativeBtn').type,
            nativePressed: $('nativeBtn').getAttribute('aria-pressed'),
            nativeLabel: $('nativeBtn').querySelector('.native-label').textContent,
            restoreType: $('restoreBtn').type,
            restoreText: $('restoreBtn').textContent.trim(),
            applyType: $('applyCustomBtn').type,
            applyText: $('applyCustomBtn').textContent.trim(),
            headerTag: document.querySelector('.header-tag').textContent,
            brandIconLoaded: document.querySelector('.brand-icon').naturalWidth > 0,
            buttonsWithoutType: Array.from(document.querySelectorAll('button')).filter((b) => !b.getAttribute('type')).length
          };
        }"""
    )

    chk.eq(len(info["presets"]), 8, "eight preset buttons are rendered")
    for (pid, name, w, h), dom in zip(PRESETS, info["presets"]):
        chk.eq(dom["id"], pid, f"preset order/id {pid}")
        chk.eq(dom["name"], name, f"preset name {name}")
        chk.eq(dom["dims"], f"{w} × {h}", f"preset dimensions {w} × {h}")
        chk.eq(dom["type"], "button", f"preset {pid} has type=button")
        chk.eq(dom["pressed"], "false", f"preset {pid} starts with aria-pressed=false")
        chk.contains(dom["title"], f"{w} × {h}", f"preset {pid} has a descriptive tooltip")
        chk.eq(dom["disabled"], False, f"preset {pid} is enabled")

    chk.eq(info["lang"], "en", "html lang is set")
    chk.contains(info["title"], "RESO", "document title contains RESO")
    chk.eq(info["brandTitle"], "RESO", "brand title RESO")
    chk.eq(info["brandSubtitle"], "Resolution Controller", "brand subtitle Resolution Controller")
    chk.eq(info["footer"], "RESO v1.0.0", "footer version RESO v1.0.0")
    chk.eq(info["rangeHint"], "320–7680 × 240–4320 px", "custom range hint reflects the configured limits")
    chk.eq(info["badgeRole"], "status", "status badge has role=status")
    chk.eq(info["badgeLive"], "polite", "status badge is an aria-live region")
    chk.eq(info["bannerRole"], "alert", "error banner has role=alert")
    chk.eq(info["errorRole"], "alert", "custom error has role=alert")
    chk.eq(info["widthDescribedBy"], "customError", "width input is described by the error element")
    chk.eq(info["heightDescribedBy"], "customError", "height input is described by the error element")
    chk.eq(info["widthAutocomplete"], "off", "width input disables browser autocomplete")
    chk.eq(info["inputMode"], "numeric", "width input requests a numeric keyboard")
    chk.eq(info["formNoValidate"], True, "custom form uses custom validation (novalidate)")
    chk.eq(info["nativeType"], "button", "native button has type=button")
    chk.eq(info["nativePressed"], "false", "native button starts with aria-pressed=false")
    chk.eq(info["nativeLabel"], "Native / Default", "Native / Default control is present")
    chk.eq(info["restoreType"], "button", "restore button has type=button")
    chk.contains(info["restoreText"], "Restore Original", "RESTORE ORIGINAL control is present")
    chk.eq(info["applyType"], "submit", "apply custom button submits the form")
    chk.contains(info["applyText"], "Apply Resolution", "APPLY RESOLUTION control is present")
    chk.eq(info["headerTag"], "No zoom", "header states that RESO does not zoom")
    chk.eq(info["brandIconLoaded"], True, "brand icon image loads")
    chk.eq(info["buttonsWithoutType"], 0, "every button has an explicit type")
    labels = {item["for"]: item["text"] for item in info["labels"]}
    chk.eq(labels.get("customWidth"), "Width", "Width input has a visible label")
    chk.eq(labels.get("customHeight"), "Height", "Height input has a visible label")

    # Fresh state view.
    chk.eq(v["badge"], "native", "fresh: badge status native")
    chk.eq(v["badgeText"], "Native", "fresh: badge text Native")
    chk.eq(v["numberKind"], "value", "fresh: number kind value")
    chk.eq(v["prefix"], "", "fresh: no estimate prefix")
    chk.eq(v["number"], "1350 × 780", "fresh: measured real viewport is shown")
    chk.eq(v["requested"], "—", "fresh: requested is empty")
    chk.eq(v["actual"], "1350 × 780", "fresh: actual is shown")
    chk.eq(v["status"], "Native", "fresh: status Native")
    chk.contains(v["note"], "Pick a preset", "fresh: hint explains how to start")
    chk.eq(v["selected"], [], "fresh: no preset highlighted")
    chk.eq(v["selectedPressed"], [], "fresh: no preset aria-pressed")
    chk.eq(v["customActiveChip"], False, "fresh: custom Active chip hidden")
    chk.eq(v["width"], "1080", "fresh: width prefilled with the default example")
    chk.eq(v["height"], "760", "fresh: height prefilled with the default example")
    chk.eq(v["applyDisabled"], False, "fresh: custom apply enabled")
    chk.eq(v["restoreDisabled"], True, "fresh: restore disabled when nothing is saved")
    chk.contains(v["restoreMeta"], "saved automatically before the first resize", "fresh: restore hint explains the save point")
    chk.eq(v["nativeHint"], "Original window size", "fresh: native hint")
    chk.eq(v["banner"], "", "fresh: no error banner")
    chk.eq(v["busy"], "false", "fresh: not busy")
    chk.eq(v["messages"][0]["type"], "reso:getState", "fresh: popup requested a state snapshot")
    layout_fits(chk, s, "fresh")
    check_no_console_errors(chk, s, "fresh")
    s.close()


def test_presets(browser, chk: Checker) -> None:
    chk.start("Preset buttons: every preset applies its resolution and stays highlighted")
    s = PopupSession(browser, "fresh")
    expected_apply_count = 0
    for pid, name, w, h in PRESETS:
        expected_apply_count += 1
        s.set_mock(applyBehavior="match")
        s.click_preset(pid)
        s.wait_idle()
        v = s.view()
        last = last_message(v["messages"], "reso:apply")
        chk.eq(last.get("type"), "reso:apply", f"{pid}: popup sent reso:apply")
        chk.eq(
            last.get("resolution"),
            {"type": "preset", "id": pid, "name": name, "width": w, "height": h},
            f"{pid}: apply request carries the preset identity and dimensions",
        )
        chk.eq(last.get("windowId"), 1, f"{pid}: apply request targets the active window")
        chk.eq(last.get("tabId"), 11, f"{pid}: apply request targets the active tab")
        chk.eq(v["counts"]["apply"], expected_apply_count, f"{pid}: exactly one apply request per click")
        chk.eq(v["badge"], "matched", f"{pid}: badge status matched")
        chk.eq(v["badgeText"], "Matched", f"{pid}: badge text Matched")
        chk.eq(v["number"], f"{w} × {h}", f"{pid}: measured viewport shown")
        chk.eq(v["requested"], f"{w} × {h}", f"{pid}: requested viewport shown")
        chk.eq(v["actual"], f"{w} × {h}", f"{pid}: actual viewport shown")
        chk.eq(v["status"], "Matched", f"{pid}: status Matched")
        chk.eq(v["note"], "", f"{pid}: no warning note when matched")
        chk.eq(v["selected"], [f"preset:{pid}"], f"{pid}: only this preset highlighted")
        chk.eq(v["selectedPressed"], [f"preset:{pid}"], f"{pid}: aria-pressed reflects selection")
        chk.eq(v["customActiveChip"], False, f"{pid}: custom chip hidden")
        chk.eq(v["restoreDisabled"], False, f"{pid}: restore button enabled after the first resize")
        chk.eq(v["restoreMeta"], "Saved original: 1366 × 900", f"{pid}: saved original geometry shown")
        chk.eq(v["nativeHint"], "1366 × 900 saved", f"{pid}: native hint shows the saved original")
        chk.eq(v["busy"], "false", f"{pid}: idle after applying")
        chk.eq(v["pending"], [], f"{pid}: no pending styles left behind")
        chk.eq(v["mock"]["original"]["width"], 1366, f"{pid}: original width is never overwritten")
        chk.eq(v["mock"]["original"]["height"], 900, f"{pid}: original height is never overwritten")
        chk.check(v["docHeight"] <= 600, f"{pid}: popup still fits in 600px", f"height={v['docHeight']}")
    layout_fits(chk, s, "presets (last state)")
    check_no_console_errors(chk, s, "presets")
    s.close()


def test_custom_validation(browser, chk: Checker) -> None:
    chk.start("Custom resolution validation")
    s = PopupSession(browser, "fresh")
    p = s.page

    def fill(width: str, height: str) -> None:
        p.fill("#customWidth", width)
        p.fill("#customHeight", height)

    def submit_with_enter(field: str = "#customHeight") -> None:
        p.focus(field)
        p.keyboard.press("Enter")
        p.wait_for_timeout(60)

    cases = [
        ("abc", "760", "Width must be a whole number using digits only.", "customWidth", "widthInvalid", "widthFieldError"),
        ("12.5", "760", "Width must be a whole number using digits only.", "customWidth", "widthInvalid", "widthFieldError"),
        ("1e3", "760", "Width must be a whole number using digits only.", "customWidth", "widthInvalid", "widthFieldError"),
        ("-100", "760", "Width must be a whole number using digits only.", "customWidth", "widthInvalid", "widthFieldError"),
        ("", "760", "Width is required.", "customWidth", "widthInvalid", "widthFieldError"),
        ("1080px", "760", "Width must be a whole number using digits only.", "customWidth", "widthInvalid", "widthFieldError"),
        ("319", "760", "Width must be between 320 and 7680 px.", "customWidth", "widthInvalid", "widthFieldError"),
        ("7681", "760", "Width must be between 320 and 7680 px.", "customWidth", "widthInvalid", "widthFieldError"),
        ("1080", "abc", "Height must be a whole number using digits only.", "customHeight", "heightInvalid", "heightFieldError"),
        ("1080", "", "Height is required.", "customHeight", "heightInvalid", "heightFieldError"),
        ("1080", "239", "Height must be between 240 and 4320 px.", "customHeight", "heightInvalid", "heightFieldError"),
        ("1080", "4321", "Height must be between 240 and 4320 px.", "customHeight", "heightInvalid", "heightFieldError"),
        ("1080", "76.5", "Height must be a whole number using digits only.", "customHeight", "heightInvalid", "heightFieldError"),
    ]

    for width, height, message, focus_id, invalid_key, field_key in cases:
        fill(width, height)
        submit_with_enter("#customHeight" if focus_id == "customHeight" else "#customWidth")
        v = s.view()
        chk.eq(v["customError"], message, f"validation '{width} × {height}': {message}")
        chk.eq(v["activeId"], focus_id, f"validation '{width} × {height}': focus moves to the invalid field")
        chk.eq(v[invalid_key], "true", f"validation '{width} × {height}': aria-invalid set on the invalid field")
        other_invalid = "heightInvalid" if invalid_key == "widthInvalid" else "widthInvalid"
        chk.eq(v[other_invalid], None, f"validation '{width} × {height}': the other field is not marked invalid")
        chk.eq(v[field_key], True, f"validation '{width} × {height}': error styling on the invalid field")
        chk.eq(v["counts"]["apply"], 0, f"validation '{width} × {height}': no apply request is sent")
        chk.eq(v["mock"]["window"], {"width": 1366, "height": 900, "state": "normal"}, f"validation '{width} × {height}': window untouched")
        chk.eq(v["width"], width, f"validation '{width} × {height}': width input left as typed")
        chk.eq(v["height"], height, f"validation '{width} × {height}': height input left as typed")

    # Invalid values entered via the Apply button behave the same.
    fill("9000", "600")
    p.click("#applyCustomBtn")
    p.wait_for_timeout(60)
    v = s.view()
    chk.eq(v["customError"], "Width must be between 320 and 7680 px.", "Apply button validates too")
    chk.eq(v["counts"]["apply"], 0, "Apply button does not send invalid values")

    # Editing the input clears the error.
    p.fill("#customWidth", "900")
    p.wait_for_timeout(50)
    v = s.view()
    chk.eq(v["customError"], "", "typing clears the validation error")
    chk.eq(v["widthInvalid"], None, "typing clears aria-invalid")
    chk.eq(v["widthFieldError"], False, "typing clears the error styling")

    # Height invalid while width is fine, then Enter inside the width field submits the form too.
    fill("900", "600")
    submit_with_enter("#customWidth")
    s.wait_idle()
    v = s.view()
    chk.eq(v["counts"]["apply"], 1, "Enter in the Width field submits the form")
    last = last_message(v["messages"], "reso:apply")
    chk.eq(last.get("resolution"), {"type": "custom", "width": 900, "height": 600}, "custom apply carries numeric dimensions")
    chk.eq(v["badgeText"], "Matched", "custom resolution matches")
    chk.eq(v["number"], "900 × 600", "custom viewport shown")
    chk.eq(v["requested"], "900 × 600", "custom requested shown")
    chk.eq(v["selected"], ["custom"], "custom selection is highlighted")
    chk.eq(v["selectedPressed"], ["custom"], "custom active state is set on the form")
    chk.eq(v["customActiveChip"], True, "custom Active chip is visible")
    chk.eq(v["width"], "900", "width input kept after apply")
    chk.eq(v["height"], "600", "height input kept after apply")
    chk.eq(v["customError"], "", "no error after a valid apply")
    chk.eq(v["mock"]["custom"]["width"], 900, "last custom resolution stored (width)")
    chk.eq(v["mock"]["custom"]["height"], 600, "last custom resolution stored (height)")
    layout_fits(chk, s, "custom matched")

    # Leading/trailing spaces are trimmed and normalized, then the values are remembered.
    fill(" 1024 ", " 640 ")
    p.click("#applyCustomBtn")
    s.wait_idle()
    v = s.view()
    chk.eq(v["counts"]["apply"], 2, "Apply button submits a valid custom resolution")
    chk.eq(last_message(v["messages"], "reso:apply").get("resolution"), {"type": "custom", "width": 1024, "height": 640}, "whitespace is trimmed before applying")
    chk.eq(v["width"], "1024", "width normalized after apply")
    chk.eq(v["height"], "640", "height normalized after apply")
    chk.eq(v["mock"]["custom"], {"width": 1024, "height": 640, "updatedAt": v["mock"]["custom"]["updatedAt"]}, "last custom resolution updated")
    chk.eq(v["badgeText"], "Matched", "second custom resolution matched")

    # Boundary values are accepted by the popup validator too.
    fill("320", "240")
    submit_with_enter("#customHeight")
    s.wait_idle()
    v = s.view()
    chk.eq(v["badgeText"], "Matched", "minimum custom resolution 320 × 240 accepted")
    chk.eq(v["number"], "320 × 240", "minimum resolution displayed")
    fill("7680", "4320")
    submit_with_enter("#customHeight")
    s.wait_idle()
    v = s.view()
    chk.eq(v["badgeText"], "Matched", "maximum custom resolution 7680 × 4320 accepted")
    chk.eq(v["number"], "7680 × 4320", "maximum resolution displayed")
    chk.eq(v["customError"], "", "no validation error for boundary values")

    check_no_console_errors(chk, s, "custom validation")
    s.close()


def test_remembered_custom(browser, chk: Checker) -> None:
    chk.start("Remembered custom resolution on reopen")
    s = PopupSession(browser, "after-custom")
    v = s.view()
    chk.eq(v["width"], "1000", "remembered width prefilled")
    chk.eq(v["height"], "700", "remembered height prefilled")
    chk.eq(v["badgeText"], "Matched", "remembered custom resolution is shown as matched")
    chk.eq(v["requested"], "1000 × 700", "requested custom resolution restored")
    chk.eq(v["number"], "1000 × 700", "actual viewport measured on reopen")
    chk.eq(v["selected"], ["custom"], "custom selection highlighted on reopen")
    chk.eq(v["customActiveChip"], True, "custom Active chip shown on reopen")
    chk.eq(v["restoreDisabled"], False, "restore enabled because an original is saved")
    chk.eq(v["restoreMeta"], "Saved original: 1366 × 900", "saved original shown on reopen")
    layout_fits(chk, s, "after-custom")
    check_no_console_errors(chk, s, "after-custom")
    s.close()


def test_inexact_and_drift(browser, chk: Checker) -> None:
    chk.start("Inexact results and manual drift are reported honestly")
    s = PopupSession(browser, "inexact")
    v = s.view()
    chk.eq(v["badge"], "inexact", "inexact: badge status inexact")
    chk.eq(v["badgeText"], "Inexact", "inexact: badge text Inexact")
    chk.eq(v["status"], "Inexact", "inexact: status Inexact")
    chk.eq(v["number"], "1920 × 1040", "inexact: actual measured viewport shown")
    chk.eq(v["requested"], "1920 × 1080", "inexact: requested viewport shown")
    chk.eq(v["actual"], "1920 × 1040", "inexact: actual row differs from requested")
    chk.eq(v["noteTone"], "warn", "inexact: note uses the warning tone")
    chk.contains(v["note"], "Requested 1920 × 1080, but the viewport settled at 1920 × 1040", "inexact: note explains the mismatch")
    chk.contains(v["note"], "stopped after 5 resize passes", "inexact: note explains why corrections stopped")
    chk.eq(v["selected"], ["preset:fhd"], "inexact: requested preset stays highlighted")
    chk.check(v["note"] != "", "inexact: a visible explanation is shown")
    layout_fits(chk, s, "inexact")
    s.screenshot("popup-inexact")

    # Clicking the preset again re-applies and remains honest about the limitation.
    s.set_mock(applyBehavior="inexact")
    s.click_preset("fhd")
    s.wait_idle()
    v = s.view()
    chk.eq(v["counts"]["apply"], 1, "inexact: clicking the preset re-applies")
    chk.eq(v["badgeText"], "Inexact", "inexact: re-apply still reports Inexact")
    chk.eq(v["number"], "1920 × 1040", "inexact: re-apply reports the real viewport")
    check_no_console_errors(chk, s, "inexact")
    s.close()

    s = PopupSession(browser, "drift")
    v = s.view()
    chk.eq(v["badge"], "inexact", "drift: badge status inexact")
    chk.eq(v["number"], "984 × 580", "drift: current measured viewport shown")
    chk.eq(v["requested"], "640 × 480", "drift: requested resolution shown")
    chk.eq(v["status"], "Inexact", "drift: status Inexact")
    chk.contains(v["note"], "was probably resized manually", "drift: note explains the manual resize")
    chk.contains(v["note"], "click the preset again", "drift: note tells the user how to fix it")
    chk.eq(v["selected"], ["preset:vga"], "drift: selected preset remains highlighted")
    s.set_mock(applyBehavior="match")
    s.click_preset("vga")
    s.wait_idle()
    v = s.view()
    chk.eq(v["badgeText"], "Matched", "drift: re-applying corrects the drift")
    chk.eq(v["number"], "640 × 480", "drift: corrected viewport shown")
    chk.eq(v["note"], "", "drift: warning note disappears after correction")
    layout_fits(chk, s, "drift corrected")
    check_no_console_errors(chk, s, "drift")
    s.close()


def test_estimated_and_restricted(browser, chk: Checker) -> None:
    chk.start("Restricted pages: estimated / unmeasurable states")
    s = PopupSession(browser, "estimated")
    v = s.view()
    chk.eq(v["badge"], "estimated", "estimated: badge status estimated")
    chk.eq(v["badgeText"], "Estimated", "estimated: badge text Estimated")
    chk.eq(v["status"], "Estimated", "estimated: status Estimated (not Matched)")
    chk.eq(v["numberKind"], "estimated", "estimated: number uses the estimated style")
    chk.eq(v["prefix"], "≈", "estimated: number is prefixed with ≈")
    chk.eq(v["number"], "1080 × 760", "estimated: estimated viewport shown")
    chk.eq(v["requested"], "1080 × 760", "estimated: requested shown")
    chk.eq(v["actual"], "≈ 1080 × 760", "estimated: actual is marked as approximate")
    chk.contains(v["note"], "could not be verified", "estimated: note says the viewport is unverified")
    chk.contains(v["note"], "Estimated at about 1080 × 760", "estimated: note gives the estimate")
    chk.eq(v["selected"], ["preset:customhd"], "estimated: selected preset highlighted")
    chk.eq(v["noteTone"], "warn", "estimated: warning tone")
    chk.check(v["badgeText"] != "Matched", "estimated: never claims an exact match")
    layout_fits(chk, s, "estimated")
    s.screenshot("popup-estimated")
    check_no_console_errors(chk, s, "estimated")
    s.close()

    s = PopupSession(browser, "restricted-fresh")
    v = s.view()
    chk.eq(v["badge"], "unmeasurable", "restricted fresh: badge status unmeasurable")
    chk.eq(v["badgeText"], "Unmeasurable", "restricted fresh: badge text Unmeasurable")
    chk.eq(v["numberKind"], "empty", "restricted fresh: no number shown")
    chk.eq(v["number"], "— × —", "restricted fresh: placeholder number shown")
    chk.eq(v["requested"], "—", "restricted fresh: no requested resolution")
    chk.eq(v["actual"], "Not measurable", "restricted fresh: actual reported as not measurable")
    chk.eq(v["status"], "Unverified", "restricted fresh: status Unverified")
    chk.contains(v["note"], "does not allow RESO to measure this page", "restricted fresh: note explains the restriction")
    chk.eq(v["presetsDisabled"], False, "restricted fresh: presets remain usable")
    chk.eq(v["restoreDisabled"], True, "restricted fresh: restore disabled without a save point")
    chk.eq(v["banner"], "", "restricted fresh: no error banner for restricted pages")
    layout_fits(chk, s, "restricted fresh")

    # Applying a preset on a restricted page ends as Estimated, never Matched.
    s.set_mock(applyBehavior="estimated")
    s.click_preset("vga")
    s.wait_idle()
    v = s.view()
    chk.eq(v["counts"]["apply"], 1, "restricted: preset click still sends the apply request")
    chk.eq(v["badgeText"], "Estimated", "restricted: result reported as Estimated")
    chk.eq(v["numberKind"], "estimated", "restricted: estimated number style")
    chk.eq(v["prefix"], "≈", "restricted: ≈ prefix shown")
    chk.eq(v["number"], "640 × 480", "restricted: estimate computed from window size")
    chk.eq(v["requested"], "640 × 480", "restricted: requested resolution shown")
    chk.eq(v["actual"], "≈ 640 × 480", "restricted: actual marked approximate")
    chk.eq(v["status"], "Estimated", "restricted: status Estimated")
    chk.eq(v["selected"], ["preset:vga"], "restricted: selected preset highlighted")
    chk.eq(v["restoreDisabled"], False, "restricted: restore available after resizing (safe fallback)")
    check_no_console_errors(chk, s, "restricted fresh")
    s.close()


def test_restore(browser, chk: Checker) -> None:
    chk.start("Restore Original and Native / Default")
    s = PopupSession(browser, "matched")
    v = s.view()
    chk.eq(v["selected"], ["preset:customhd"], "matched: selected preset highlighted")
    chk.eq(v["restoreDisabled"], False, "matched: restore enabled")
    chk.eq(v["restoreMeta"], "Saved original: 1366 × 900", "matched: saved original displayed")
    chk.eq(v["nativeHint"], "1366 × 900 saved", "matched: native hint displays the save point")
    chk.eq(v["badgeText"], "Matched", "matched: badge Matched")
    chk.eq(v["number"], "1080 × 760", "matched: viewport shown")
    chk.eq(v["requested"], "1080 × 760", "matched: requested shown")
    chk.eq(v["actual"], "1080 × 760", "matched: actual shown")
    chk.eq(v["status"], "Matched", "matched: status Matched")
    layout_fits(chk, s, "matched")
    s.screenshot("popup-matched")

    # Busy state while restoring.
    s.set_mock(restoreBehavior="delay-restore")
    s.page.click("#restoreBtn")
    s.page.wait_for_timeout(180)
    v = s.view()
    chk.eq(v["busy"], "true", "restore busy: app marked busy")
    chk.eq(v["ariaBusy"], "true", "restore busy: aria-busy set")
    chk.eq(v["badge"], "busy", "restore busy: badge status busy")
    chk.eq(v["badgeText"], "Restoring…", "restore busy: badge text Restoring…")
    chk.eq(v["status"], "In progress", "restore busy: status In progress")
    chk.contains(v["note"], "Restoring original window size", "restore busy: loading message shown")
    chk.eq(v["restorePending"], True, "restore busy: pending style on the restore button")
    chk.eq(v["pending"], ["restoreBtn"], "restore busy: only the restore button is pending")
    chk.eq(v["restoreDisabled"], True, "restore busy: restore disabled while running")
    chk.eq(v["presetsDisabled"], True, "restore busy: presets disabled while running")
    chk.eq(v["inputsDisabled"], True, "restore busy: inputs disabled while running")
    chk.eq(v["applyDisabled"], True, "restore busy: apply disabled while running")
    chk.eq(v["nativeDisabled"], True, "restore busy: native disabled while running")

    s.wait_idle()
    v = s.view()
    chk.eq(v["badge"], "native", "restored: badge status native")
    chk.eq(v["badgeText"], "Native", "restored: badge text Native")
    chk.eq(v["number"], "1350 × 780", "restored: original viewport measured")
    chk.eq(v["requested"], "Native", "restored: requested shows Native")
    chk.eq(v["actual"], "1350 × 780", "restored: actual viewport shown")
    chk.eq(v["status"], "Native", "restored: status Native")
    chk.eq(v["note"], "Original window size restored.", "restored: note confirms the restoration")
    chk.eq(v["selected"], ["native"], "restored: Native / Default highlighted")
    chk.eq(v["selectedPressed"], ["native"], "restored: aria-pressed set on Native / Default")
    chk.eq(v["restoreDisabled"], True, "restored: restore disabled after the saved state is cleared")
    chk.eq(v["restoreMeta"], "Original size is saved automatically before the first resize.", "restored: restore hint restored")
    chk.eq(v["nativeHint"], "Original window size", "restored: native hint reset")
    chk.eq(v["busy"], "false", "restored: idle again")
    chk.eq(v["pending"], [], "restored: pending styles cleared")
    restore_message = last_message(v["messages"], "reso:restore")
    chk.eq(restore_message.get("type"), "reso:restore", "restored: popup sent reso:restore")
    chk.eq(restore_message.get("windowId"), 1, "restored: restore targets the active window")
    chk.eq(restore_message.get("tabId"), 11, "restored: restore targets the active tab")
    chk.eq(v["inputsDisabled"], False, "restored: controls re-enabled")
    chk.eq(v["customError"], "", "restored: validation state untouched")
    layout_fits(chk, s, "restored")
    check_no_console_errors(chk, s, "restore")
    s.close()

    # Restore failure: error is shown, the save point is kept and dismissing restores the view.
    s = PopupSession(browser, "matched")
    s.set_mock(restoreBehavior="error")
    s.page.click("#restoreBtn")
    s.wait_idle()
    v = s.view()
    chk.eq(v["banner"], "The browser window is no longer available. Reopen the popup and try again.", "restore error: banner shows the failure")
    chk.eq(v["badge"], "error", "restore error: badge status error")
    chk.eq(v["badgeText"], "Error", "restore error: badge text Error")
    chk.eq(v["status"], "Failed", "restore error: status Failed")
    chk.contains(v["note"], "could not be completed", "restore error: note explains the failure")
    chk.eq(v["number"], "1080 × 760", "restore error: measured viewport is still shown")
    chk.eq(v["restoreDisabled"], False, "restore error: restore stays enabled because the save point was kept")
    chk.eq(v["restorePending"], False, "restore error: pending style cleared")
    chk.eq(v["busy"], "false", "restore error: controls re-enabled")
    s.page.click("#errorBannerClose")
    s.page.wait_for_timeout(60)
    v = s.view()
    chk.eq(v["banner"], "", "restore error: dismissing hides the banner")
    chk.eq(v["badge"], "matched", "restore error: view returns to the measured matched state")
    chk.eq(v["status"], "Matched", "restore error: status returns to Matched")
    check_no_console_errors(chk, s, "restore error")
    s.close()

    # Native / Default without a saved original: informational, no resize.
    s = PopupSession(browser, "fresh")
    s.page.click("#nativeBtn")
    s.wait_idle()
    v = s.view()
    chk.eq(v["counts"]["restore"], 1, "native without original: reso:restore sent")
    chk.eq(v["badge"], "native", "native without original: badge native")
    chk.eq(v["selected"], ["native"], "native without original: Native / Default highlighted")
    chk.eq(v["note"], "No original size is saved — this window is already at its native size.", "native without original: informative note")
    chk.eq(v["restoreDisabled"], True, "native without original: restore still disabled")
    check_no_console_errors(chk, s, "native without original")
    s.close()


def test_busy(browser, chk: Checker) -> None:
    chk.start("Busy state, popup reopen during resize, and errors")
    s = PopupSession(browser, "fresh")
    s.set_mock(applyBehavior="delay-match")
    s.click_preset("fhd")
    s.page.wait_for_timeout(180)
    v = s.view()
    chk.eq(v["busy"], "true", "busy: app marked busy")
    chk.eq(v["badge"], "busy", "busy: badge status busy")
    chk.eq(v["badgeText"], "Resizing…", "busy: badge text Resizing…")
    chk.eq(v["status"], "In progress", "busy: status In progress")
    chk.contains(v["note"], "Applying Full HD · 1920 × 1080", "busy: loading message names the preset")
    chk.contains(v["note"], "close this popup", "busy: note explains the job survives closing the popup")
    chk.eq(v["pending"], ["preset:fhd"], "busy: clicked preset marked pending")
    chk.eq(v["presetsDisabled"], True, "busy: all presets disabled")
    chk.eq(v["inputsDisabled"], True, "busy: custom inputs disabled")
    chk.eq(v["applyDisabled"], True, "busy: apply disabled")
    chk.eq(v["nativeDisabled"], True, "busy: native disabled")
    chk.eq(v["restoreDisabled"], True, "busy: restore disabled")

    # Clicking another preset while busy must not start a second job.
    s.page.evaluate("() => { const b = document.querySelector('.preset[data-preset-id=\"vga\"]'); b.disabled = false; b.click(); }")
    s.page.wait_for_timeout(40)
    chk.eq(s.view()["counts"]["apply"], 1, "busy: a click while busy does not start another job")

    s.wait_idle()
    v = s.view()
    chk.eq(v["badge"], "matched", "busy: completes with Matched")
    chk.eq(v["number"], "1920 × 1080", "busy: final viewport shown")
    chk.eq(v["selected"], ["preset:fhd"], "busy: completed preset highlighted")
    chk.eq(v["pending"], [], "busy: pending cleared")
    chk.eq(v["busy"], "false", "busy: idle after completion")

    # Error after a pending action.
    s.set_mock(applyBehavior="delay-error")
    s.click_preset("720p")
    s.page.wait_for_timeout(180)
    v = s.view()
    chk.eq(v["badge"], "busy", "delayed error: busy while running")
    chk.eq(v["pending"], ["preset:720p"], "delayed error: clicked preset pending")
    s.wait_idle()
    v = s.view()
    chk.eq(v["banner"], "Firefox rejected the requested window dimensions. Try a smaller resolution.", "delayed error: banner shows the failure")
    chk.eq(v["badge"], "error", "delayed error: badge status error")
    chk.eq(v["badgeText"], "Error", "delayed error: badge text Error")
    chk.eq(v["status"], "Failed", "delayed error: status Failed")
    chk.contains(v["note"], "The last request could not be completed", "delayed error: note explains")
    chk.eq(v["selected"], ["preset:fhd"], "delayed error: previous selection is unchanged")
    chk.eq(v["number"], "1920 × 1080", "delayed error: viewport still displayed")
    chk.eq(v["pending"], [], "delayed error: pending cleared")
    chk.eq(v["presetsDisabled"], False, "delayed error: controls are usable again")
    chk.eq(v["busy"], "false", "delayed error: not busy")
    s.page.click("#errorBannerClose")
    s.page.wait_for_timeout(60)
    v = s.view()
    chk.eq(v["banner"], "", "delayed error: banner dismissed")
    chk.eq(v["badge"], "matched", "delayed error: previous matched state restored")
    check_no_console_errors(chk, s, "busy")
    s.close()

    # Popup opened while a background job is already running: polls until it finishes.
    s = PopupSession(browser, "busy-at-open")
    v = s.view()
    chk.eq(v["badge"], "busy", "busy at open: badge status busy")
    chk.eq(v["badgeText"], "Resizing…", "busy at open: badge text Resizing…")
    chk.eq(v["status"], "In progress", "busy at open: status In progress")
    chk.contains(v["note"], "Full HD 1920 × 1080", "busy at open: note names the running job")
    chk.contains(v["note"], "updates automatically", "busy at open: note explains polling")
    chk.eq(v["presetsDisabled"], True, "busy at open: presets disabled")
    chk.eq(v["busy"], "true", "busy at open: app busy")
    s.wait_idle()
    v = s.view()
    chk.eq(v["badge"], "matched", "busy at open: completes with Matched")
    chk.eq(v["number"], "1920 × 1080", "busy at open: final viewport shown")
    chk.eq(v["requested"], "1920 × 1080", "busy at open: requested shown")
    chk.eq(v["selected"], ["preset:fhd"], "busy at open: finished preset highlighted")
    chk.eq(v["counts"]["apply"], 0, "busy at open: popup did not start a second apply")
    chk.eq(v["counts"]["restore"], 0, "busy at open: popup did not start a restore")
    chk.check(v["counts"]["getState"] >= 3, "busy at open: popup polled the state until completion", f"getState={v['counts']['getState']}")
    chk.eq(v["busy"], "false", "busy at open: idle at the end")
    layout_fits(chk, s, "busy at open done")
    check_no_console_errors(chk, s, "busy at open")
    s.close()


def test_error_states(browser, chk: Checker) -> None:
    chk.start("Startup error states")
    s = PopupSession(browser, "no-tab")
    v = s.view()
    chk.contains(v["banner"], "No active browser window was found", "no-tab: banner explains the problem")
    chk.eq(v["badge"], "error", "no-tab: badge status error")
    chk.eq(v["badgeText"], "Error", "no-tab: badge text Error")
    chk.eq(v["status"], "Unavailable", "no-tab: status Unavailable")
    chk.eq(v["number"], "— × —", "no-tab: no viewport shown")
    chk.eq(v["presetsDisabled"], True, "no-tab: presets disabled")
    chk.eq(v["inputsDisabled"], True, "no-tab: inputs disabled")
    chk.eq(v["restoreDisabled"], True, "no-tab: restore disabled")
    layout_fits(chk, s, "no-tab")
    check_no_console_errors(chk, s, "no-tab")
    s.close()

    s = PopupSession(browser, "background-down")
    v = s.view()
    chk.contains(v["banner"], "background script is not responding", "background-down: banner explains the failure")
    chk.eq(v["badge"], "error", "background-down: badge status error")
    chk.eq(v["badgeText"], "Error", "background-down: badge text Error")
    chk.eq(v["actual"], "Unavailable", "background-down: actual reported unavailable")
    chk.eq(v["status"], "Unavailable", "background-down: status Unavailable")
    chk.eq(v["note"], "", "background-down: no redundant note under the banner")
    chk.eq(v["presetsDisabled"], True, "background-down: presets disabled")
    chk.eq(v["inputsDisabled"], True, "background-down: inputs disabled")
    chk.eq(v["restoreDisabled"], True, "background-down: restore disabled")
    layout_fits(chk, s, "background-down")
    check_no_console_errors(chk, s, "background-down")
    s.close()


def test_layout_all_scenarios(browser, chk: Checker) -> None:
    chk.start("Layout: fits the 600px popup height across scenarios and capture screenshots")
    shots = {"fresh": "popup-fresh", "matched": "popup-matched", "inexact": "popup-inexact", "estimated": "popup-estimated", "after-custom": "popup-custom"}
    for scenario in ["fresh", "matched", "inexact", "estimated", "restricted-fresh", "after-custom", "drift"]:
        s = PopupSession(browser, scenario, dsf=2)
        layout_fits(chk, s, scenario)
        v = s.view()
        chk.eq(v["banner"], "", f"{scenario}: no unexpected error banner")
        if scenario in shots:
            s.screenshot(shots[scenario])
            chk.check((SHOTS / f"{shots[scenario]}.png").exists(), f"{scenario}: screenshot captured")
        s.close()


def test_content_script(browser, chk: Checker) -> None:
    chk.start("content/viewport.js measures the real page viewport")
    source = (ROOT / "content" / "viewport.js").read_text(encoding="utf-8")
    ctx = browser.new_context(viewport={"width": 1000, "height": 640})
    page = ctx.new_page()
    errors: list[str] = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.goto("about:blank")
    page.evaluate(
        """() => {
          window.__listeners = [];
          window.browser = { runtime: { onMessage: { addListener(fn) { window.__listeners.push(fn); } } } };
        }"""
    )
    result = page.evaluate("(src) => window.eval(src)", source)
    chk.eq(result.get("innerWidth"), 1000, "content script returns innerWidth")
    chk.eq(result.get("innerHeight"), 640, "content script returns innerHeight")
    chk.eq(result.get("clientWidth"), 1000, "content script returns clientWidth")
    chk.eq(result.get("clientHeight"), 640, "content script returns clientHeight")
    chk.eq(result.get("dpr"), 1, "content script returns devicePixelRatio")
    chk.eq(result.get("scrollbarWidth"), 0, "content script reports scrollbar width")
    chk.eq(page.evaluate("() => window.__listeners.length"), 1, "content script registers exactly one message listener")

    measured = page.evaluate("() => window.__listeners[0]({ type: 'reso:measure' })")
    chk.eq(measured.get("innerWidth"), 1000, "message measurement returns innerWidth")
    chk.eq(measured.get("innerHeight"), 640, "message measurement returns innerHeight")
    unrelated = page.evaluate("() => window.__listeners[0]({ type: 'something-else' })")
    chk.eq(unrelated, None, "unrelated messages are ignored by the content script")
    malformed = page.evaluate("() => window.__listeners[0](null)")
    chk.eq(malformed, None, "malformed messages are ignored by the content script")

    # Re-injection must not stack listeners, and measurements must follow live resizes.
    page.evaluate("(src) => window.eval(src)", source)
    chk.eq(page.evaluate("() => window.__listeners.length"), 1, "re-injection does not add a second listener")
    page.set_viewport_size({"width": 820, "height": 510})
    page.wait_for_timeout(80)
    measured = page.evaluate("() => window.__listeners[0]({ type: 'reso:measure' })")
    chk.eq(measured.get("innerWidth"), 820, "live measurement follows a resize (width)")
    chk.eq(measured.get("innerHeight"), 510, "live measurement follows a resize (height)")
    chk.check(not errors, "content script raised no page errors", "; ".join(errors))
    ctx.close()


def main() -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    chk = Checker()
    started = time.time()
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        try:
            test_structure(browser, chk)
            test_presets(browser, chk)
            test_custom_validation(browser, chk)
            test_remembered_custom(browser, chk)
            test_inexact_and_drift(browser, chk)
            test_estimated_and_restricted(browser, chk)
            test_restore(browser, chk)
            test_busy(browser, chk)
            test_error_states(browser, chk)
            test_content_script(browser, chk)
            test_layout_all_scenarios(browser, chk)
        finally:
            browser.close()

    elapsed = time.time() - started
    print("\n" + "=" * 64)
    print(f"Popup UI checks: {chk.passed} passed, {chk.failed} failed in {elapsed:.1f}s")
    if chk.failures:
        print("\nFailures:")
        for failure in chk.failures:
            print("  -", failure)
    print("=" * 64)
    return 0 if chk.failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
