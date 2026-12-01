const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const path = require("node:path");
const test = require("node:test");
const { chromium } = require("playwright-core");

const web = path.resolve(__dirname, "../web");
const channel = "Out1";
const firmware = "FIR408 V0113P";
const widgets = [
  { id: "fader", type: "fader", label: "Master", control: "level" },
  { id: "quiet", type: "button", label: "Quiet scene", scene: "quiet" },
  { id: "meter", type: "meter", label: "Signal", channel },
  { id: "value", type: "value", label: "Current gain", channel, parameter: "gain" },
];

function published(id, device, grants) {
  return {
    id, device, area: id, revision: (id === "stage" ? "a" : "b").repeat(64),
    channels: channel, min_gain: -42, max_gain: -6, widgets: grants,
    surface: { version: 1, id, name: id === "stage" ? "Stage" : "Foyer", widgets,
      scenes: [{ id: "quiet", name: "Quiet", values: { level: -6 } }],
      profile: { version: 1, name: "Profile", nodes: [{ id: "level", type: "fader", min: -24, max: 12, initial: 0 }],
        bindings: [{ source: "level", channel, parameter: "gain", deviceId: "@selected" }] } },
  };
}

test("staff switches scoped surfaces and writes only through the live widget within the area limits", async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  const stage = published("stage", "stage-dsp", ["fader", "quiet", "value"]);
  const foyer = published("foyer", "foyer-dsp", ["meter"]);
  const writes = [];
  let version = 41;
  let gain = -12;
  await page.route("https://surface-staff.test/**", async route => {
    const request = route.request();
    const file = new URL(request.url()).pathname.slice(1);
    const api = "cgi-bin/dsp/v1/";
    if (file === `${api}account/session`) return route.fulfill({ json: { username: "staff", role: "surface" } });
    if (file === `${api}account/surfaces`) return route.fulfill({ json: { surfaces: [stage, foyer] } });
    if (!file.startsWith(`${api}devices/`)) {
      const accountAssets = ["accounts.css", "accounts.js", "operator.html", "surface-operator.js"];
      const asset = accountAssets.includes(file) ? path.join(web, "accounts", file) : path.join(web, file);
      const contentType = file.endsWith(".html") ? "text/html" : file.endsWith(".css") ? "text/css" : "text/javascript";
      return route.fulfill({ contentType, body: await readFile(asset) });
    }
    const [, device, operation] = file.slice(api.length).split("/");
    const current = [stage, foyer].find(record => record.device === device);
    const headers = request.headers();
    assert.equal(headers["x-dsp408-surface"], current.id);
    assert.equal(headers["x-dsp408-surface-revision"], current.revision);
    assert.equal(headers["x-http-method-override"], request.method());
    if (request.method() === "GET") assert.equal(headers["x-dsp408-surface-widget"], undefined);
    if (current === foyer) {
      if (operation === "cached-status") return route.fulfill({ status: 404, json: { error: "Unavailable" } });
      assert(["status", "live-meters"].includes(operation));
      return route.fulfill({ json: { firmware: "4x4MINI V010", channels: [{ id: channel, level_db: -26 }] } });
    }
    if (operation === "cached-status") return route.fulfill({ json: { state: "ready", settings_version: String(version),
      status: { firmware, channels: [{ id: channel, name: "Stage", gain_db: gain, muted: false, delay_ms: 0, phase: "normal" }] } } });
    if (operation === "links-json") return route.fulfill({ json: { settings_version: String(version), firmware,
      inputs: [], outputs: [{ channel, state: "independent", owner: null, members: [] }] } });
    assert.equal(operation, "gain");
    const form = Object.fromEntries(new URLSearchParams(request.postData()));
    writes.push({ widget: headers["x-dsp408-surface-widget"], form });
    gain = Number(form.value);
    return route.fulfill({ json: { ok: true, settings_version: String(++version) } });
  });
  await page.goto("https://surface-staff.test/operator.html?lang=en");
  await page.getByText("Signed in as staff").waitFor();
  const stageTitle = page.getByRole("heading", { name: "Stage", exact: true });
  await stageTitle.waitFor();
  assert.equal(await page.locator('[data-surface-widget="meter"]').count(), 0);
  const scene = page.getByRole("button", { name: "Quiet scene" });
  await scene.click();
  assert.deepEqual(writes, []);
  await page.getByRole("button", { name: "Read DSP values" }).click();
  await page.getByRole("button", { name: "Enable live" }).click();
  await scene.click();
  await page.getByText("Surface changes verified").waitFor();
  assert.deepEqual(writes, [{ widget: "quiet", form: { channel, value: "-18", settings_version: "41", fader_guard: "1", readback: "1" } }]);
  await page.getByRole("slider", { name: "Master" }).fill("12");
  await page.getByText("This control cannot set Out1 to that value.").waitFor();
  assert.equal(writes.length, 1);
  await page.getByLabel("Surface", { exact: true }).selectOption("foyer");
  await page.getByRole("heading", { name: "Foyer", exact: true }).waitFor();
  await page.locator('[data-surface-widget="meter"]').getByText("-26 dB").waitFor();
  assert.equal(await scene.count(), 0);
  await page.getByLabel("Surface", { exact: true }).selectOption("stage");
  await stageTitle.waitFor();
  assert.equal(await page.getByRole("button", { name: "Enable live" }).count(), 0);
  assert.equal(writes.length, 1);
});
