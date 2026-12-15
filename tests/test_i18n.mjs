import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chooseLanguage, formatMessage } from "../web/i18n.js";

test("manual language wins, then the first supported browser preference, then English", () => {
  assert.equal(chooseLanguage("en", ["de-AT"]), "en");
  assert.equal(chooseLanguage("de", ["en-GB"]), "de");
  assert.equal(chooseLanguage("fr", ["fr-FR", "DE-ch", "en-US"]), "de");
  assert.equal(chooseLanguage(null, ["en-US", "de-DE"]), "en");
  assert.equal(chooseLanguage(null, ["fr"]), "en");
});

test("formatting treats channel names, SSIDs and diagnostic details as literal data", () => {
  assert.equal(formatMessage("{1} · {0} · {1}", ["Gain", "$& {0} <Out8>"]), "$& {0} <Out8> · Gain · $& {0} <Out8>");
});

test("manually packaged meter modules include their complete import graph", async () => {
  const script = await readFile(new URL("./run_web_live.py", import.meta.url), "utf8");
  const files = new Set((script.match(/^LIVE_ASSETS = \(([^)]+)\)/m)?.[1] ?? "").match(/[\w.-]+\.js/g));
  const checked = new Set();
  async function verify(name) {
    if (checked.has(name)) return;
    checked.add(name);
    assert.ok(files.has(name), "missing from meter preview: " + name);
    const code = await readFile(new URL("../web/" + name, import.meta.url), "utf8");
    for (const match of code.matchAll(/from "\.\/([\w.-]+\.js)"/g)) await verify(match[1]);
  }
  await verify("live.js");
});

test("a cancelled switch preserves the selection; blocked storage still allows an explicit URL choice", async (context) => {
  const previous = ["document", "location", "localStorage"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  context.after(() => {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  let navigated;
  let change;
  const select = { addEventListener(type, handler) { if (type === "change") change = handler; } };
  globalThis.document = { documentElement: {}, querySelectorAll: () => [], getElementById: () => select };
  globalThis.location = { href: "http://router:8080/?test=1&lang=de#ui", search: "?test=1&lang=de", replace(url) { navigated = url; } };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw new Error("Storage unavailable"); } });
  const { initLanguage, languageLink } = await import("../web/language.js?blocked-storage");
  let allow = false;
  initLanguage({ canSwitch: () => allow });
  assert.equal(select.value, "de");
  assert.equal(document.documentElement.lang, "de");
  assert.equal(languageLink("https://router:8443/wlan.html"), "https://router:8443/wlan.html?lang=de");
  select.value = "en";
  change();
  assert.equal(select.value, "de");
  assert.equal(navigated, undefined);
  allow = true;
  select.value = "en";
  change();
  assert.equal(navigated, "http://router:8080/?test=1&lang=en#ui");
});

test("a stored port-to-port language handoff leaves a bookmark with the current browser preference", async (context) => {
  const old = ["document", "location", "localStorage", "history"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  context.after(() => {
    for (const [key, descriptor] of old) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  let stored;
  let cleanUrl;
  globalThis.document = { documentElement: {}, querySelectorAll: () => [], getElementById: () => ({ addEventListener() {} }) };
  globalThis.location = { href: "https://router:8443/wlan.html?test=1&lang=de#networks", search: "?test=1&lang=de" };
  globalThis.localStorage = { setItem(key, value) { stored = value; } };
  globalThis.history = { state: null, replaceState(state, unused, url) { cleanUrl = String(url); } };
  const { initLanguage } = await import("../web/language.js?persisted-handoff");
  initLanguage();
  assert.equal(stored, "de");
  assert.equal(cleanUrl, "https://router:8443/wlan.html?test=1#networks");
});
