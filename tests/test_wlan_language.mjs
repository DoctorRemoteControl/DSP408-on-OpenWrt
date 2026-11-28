import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

class Control extends EventTarget {
  children = [];
  dataset = {};
  value = "";
  append(...nodes) { this.children.push(...nodes); }
  querySelectorAll() { return []; }
  setCustomValidity(text) { this.validationMessage = text; }
}

test("German Wi-Fi display keeps the selected SSID and password intact until an explicit join", async (context) => {
  const controls = new Map();
  const document = Object.assign(new Control(), {
    documentElement: {}, body: { dataset: { liveEditPort: "8443" } },
    createElement: () => new Control(),
    getElementById(id) {
      if (!controls.has(id)) controls.set(id, new Control());
      return controls.get(id);
    },
  });
  const get = (id) => document.getElementById(id);
  const window = new EventTarget();
  const ssid = "Close {0} <&>";
  const key = "Scan {0} & Open";
  const posts = [];
  let phase = { ok: true, phase: "idle" };
  const fetch = async (url, options) => {
    let result;
    if (url.endsWith("/wlan-status")) {
      result = phase;
    } else if (url.endsWith("/wlan-scan")) {
      result = { ok: true, networks: [{ ssid, band: "2g", channel: 6, signal: -57, secure: true }] };
    } else {
      assert.equal(url, "/cgi-bin/dsp/v1/wlan-connect");
      assert.equal(options.method, "POST");
      posts.push(options.body);
      // The router may have started the join even if its HTTP reply was lost.
      throw new TypeError("Connection closed");
    }
    return { ok: true, json: async () => result };
  };
  for (const [name, value] of Object.entries({ document, window, fetch, location: new URL("https://router.test:8443/wlan.html?lang=de") })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    context.after(() => previous ? Object.defineProperty(globalThis, name, previous) : delete globalThis[name]);
  }
  context.after(() => window.dispatchEvent(new Event("pagehide")));
  await import("../web/wlan/wlan.js");
  await setImmediate();
  get("scan").dispatchEvent(new Event("click"));
  await setImmediate();

  const [radio, label, meta] = get("networks").children[0].children;
  assert.equal(label.textContent, ssid);
  assert.match(meta.textContent, /2,4 GHz · Kanal 6/);
  radio.checked = true;
  radio.dispatchEvent(new Event("change"));
  get("password").value = key;
  let question;
  window.confirm = (message) => { question = message; return false; };
  get("ui-language").value = "en";
  get("ui-language").dispatchEvent(new Event("change"));
  assert.match(question, /Sprache/);
  assert.equal(get("ui-language").value, "de");
  assert.equal(get("password").value, key);
  assert.equal(posts.length, 0);

  get("join").dispatchEvent(new Event("submit", { cancelable: true }));
  await setImmediate();
  assert.equal(posts.length, 1);
  assert.deepEqual(Object.fromEntries(posts[0]), { channel: "2g", value: ssid, arg1: key, arg2: "6" });
  assert.equal(get("password").value, "");
  assert.equal(get("ui-language").disabled, true);
  question = undefined;
  get("ui-language").value = "en";
  get("ui-language").dispatchEvent(new Event("change"));
  assert.equal(question, undefined);
  assert.equal(get("ui-language").value, "de");

  // Reading the previous idle state does not resolve this join.
  get("refresh").dispatchEvent(new Event("click"));
  await setImmediate();
  assert.equal(get("ui-language").disabled, true);
  phase = { ok: true, phase: "rolled-back", ssid };
  get("refresh").dispatchEvent(new Event("click"));
  await setImmediate();
  assert.equal(get("ui-language").disabled, false);
  assert.match(get("status").textContent, /wiederhergestellt/);
});
