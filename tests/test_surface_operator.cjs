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

async function assertVisibleNotice(workspace, text) {
  const notice = workspace.getByText(text, { exact: true });
  await notice.waitFor();
  const unobscured = await notice.evaluate(node => {
    const { x, y, width, height } = node.getBoundingClientRect();
    return node.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  });
  assert.ok(unobscured, text);
}

test("staff switches scoped surfaces and writes only through the live widget within the area limits", async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(6000);
  const stage = published("stage", "stage-dsp", ["fader", "quiet", "value"]);
  const foyer = published("foyer", "foyer-dsp", ["meter"]);
  stage.surface.widgets = [...stage.surface.widgets,
    { id: "band", label: "Band 2", type: "value", parameter: "peq-gain", band: 2, channel },
    { id: "silence", label: "Silence", type: "button", control: "mute" }];
  stage.surface.profile.nodes.push({ id: "mute", type: "switch", initial: false });
  stage.surface.profile.bindings.push({ source: "mute", deviceId: "@selected", channel, parameter: "mute" });
  stage.widgets.push("band", "silence");
  let muted = false;
  const writes = [];
  let assignedSurfaces = [stage, foyer, {}];
  let linkReads = 0;
  let logoutAttempts = 0;
  let foyerAvailable = false;
  let version = 41;
  let gain = -12;
  await page.route("https://surface-staff.test/**", async route => {
    const request = route.request();
    const file = new URL(request.url()).pathname.slice(1);
    const api = "cgi-bin/dsp/v1/";
    if (file === `${api}account/session`) return route.fulfill({ json: { username: "staff", role: "surface" } });
    if (file === `${api}account/surfaces`) return route.fulfill({ json: { surfaces: assignedSurfaces } });
    if (file === `${api}account/logout`) {
      assert.equal(request.method(), "POST");
      if (++logoutAttempts === 1) return route.fulfill({ status: 503, json: { error: "Unavailable" } });
      return route.fulfill({ json: { ok: true } });
    }
    if (!file) return route.fulfill({ contentType: "text/html", body: "<p>Signed out</p>" });
    if (!file.startsWith(`${api}devices/`)) {
      const accountAssets = ["accounts.css", "accounts.js", "operator.html", "surface-operator.js"];
      const asset = accountAssets.includes(file) ? path.join(web, "accounts", file) : path.join(web, file);
      const contentType = file.endsWith(".html") ? "text/html" : file.endsWith(".css") ? "text/css" :
        file.endsWith(".svg") ? "image/svg+xml" : "text/javascript";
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
      if (!foyerAvailable) return route.fulfill({ status: 403, json: { error: "Forbidden" } });
      return route.fulfill({ json: { firmware: "4x4MINI V010", channels: [{ id: channel, level_db: -26 }] } });
    }
    if (operation === "cached-status") return route.fulfill({ json: { state: "ready", settings_version: String(version),
      status: { firmware, channels: [{ id: channel, name: "Stage", gain_db: gain, muted, delay_ms: 0, phase: "normal" }] } } });
    if (operation === "links-json") {
      linkReads++;
      return route.fulfill({ json: { settings_version: String(version), firmware,
        inputs: [], outputs: [{ channel, state: "independent", owner: null, members: [] }] } });
    }
    if (operation === "peq-json") {
      assert.equal(new URL(request.url()).searchParams.get("channel"), channel);
      return route.fulfill({ json: { channel, firmware, settings_version: String(version), bands: [{ band: 2, gain_db: 3 }] } });
    }
    assert.ok(["gain", "mute"].includes(operation));
    const form = Object.fromEntries(new URLSearchParams(request.postData()));
    writes.push({ widget: headers["x-dsp408-surface-widget"], form });
    if (operation === "mute") muted = form.value === "on";
    else gain = Number(form.value);
    return route.fulfill({ json: { ok: true, settings_version: String(++version) } });
  });
  await page.goto("https://surface-staff.test/operator.html?lang=en");
  const stageWindow = page.locator("[data-surface-workspace]").and(page.getByRole("region", { name: "Stage", exact: true }));
  const foyerWindow = page.locator("[data-surface-workspace]").and(page.getByRole("region", { name: "Foyer", exact: true }));
  const tools = workspace => workspace.locator("[data-surface-tools-toggle]");
  await stageWindow.waitFor();
  assert.equal(await tools(stageWindow).getAttribute("aria-label"), "Surface tools");
  await assertVisibleNotice(stageWindow, "Some assigned surfaces are unavailable.");
  assert.equal(await stageWindow.locator('[data-surface-widget="meter"]').count(), 0);
  const scene = stageWindow.getByRole("button", { name: "Quiet scene" });
  await scene.click();
  assert.ok(await stageWindow.getByLabel("Surface", { exact: true }).isVisible());
  assert.equal(linkReads, 0);
  assert.deepEqual(writes, []);
  await tools(stageWindow).click();
  await stageWindow.getByRole("button", { name: "Read DSP values" }).click();
  await stageWindow.getByRole("button", { name: "Enable live" }).click();
  await stageWindow.getByRole("button", { name: "Disable live" }).waitFor();
  assert.ok(linkReads > 0);
  assert.deepEqual(writes, []);
  const written = page.waitForResponse(response => response.url().endsWith("/gain"));
  await scene.click();
  await written;
  assert.deepEqual(writes, [{ widget: "quiet", form: { channel, value: "-18", settings_version: "41", fader_guard: "1", readback: "1" } }]);
  await stageWindow.getByRole("slider", { name: "Master" }).fill("12");
  await stageWindow.getByText("This control cannot set Out1 to that value.").waitFor();
  const readsAfterWrite = linkReads;
  assert.equal(writes.length, 1);
  const stagePicker = stageWindow.getByLabel("Surface", { exact: true });
  assert.ok(await stagePicker.isVisible());
  await tools(stageWindow).click();
  await stageWindow.getByRole("button", { name: "Full screen", exact: true }).click();
  await page.waitForFunction(() => document.fullscreenElement === document.documentElement);
  await stagePicker.selectOption("foyer");
  await foyerWindow.waitFor();
  await assertVisibleNotice(foyerWindow, "This surface is no longer available. Reload the page to check your assignments.");
  foyerAvailable = true;
  await foyerWindow.locator('[data-surface-widget="meter"]').getByText("-26 dB").waitFor();
  assert.equal(await scene.count(), 0);
  assert.ok(await foyerWindow.getByLabel("Surface", { exact: true }).isVisible());
  await tools(foyerWindow).click();
  await foyerWindow.getByRole("button", { name: "Exit full screen", exact: true }).click();
  await page.waitForFunction(() => !document.fullscreenElement);
  await foyerWindow.getByLabel("Surface", { exact: true }).selectOption("stage");
  await stageWindow.waitFor();
  assert.equal(await stageWindow.locator("[data-surface-disable]").isVisible(), false);
  await scene.click();
  assert.equal(linkReads, readsAfterWrite);
  assert.equal(writes.length, 1);

  assert.equal(await page.getByRole("dialog").count(), 0);
  assert.equal(await page.getByRole("button", { name: "Open control window" }).count(), 0);
  await page.getByRole("button", { name: "staff · Sign out", exact: true }).waitFor();

  await stageWindow.locator('[data-surface-widget="band"]').getByText("3 dB").waitFor();
  await tools(stageWindow).click();
  await stageWindow.getByRole("button", { name: "Read DSP values" }).click();
  await stageWindow.getByRole("button", { name: "Enable live" }).click();
  const muteResponse = page.waitForResponse(response => response.url().endsWith("/mute"));
  await stageWindow.getByRole("button", { name: /Silence/ }).click();
  await muteResponse;
  assert.equal(writes.length, 2);
  assert.equal(writes[1].widget, "silence");
  assert.equal(writes[1].form.fader_target, "mute");
  assert.equal(muted, true);

  await page.goto("https://surface-staff.test/operator.html?lang=de");
  await stageWindow.waitFor();
  assert.equal(await tools(stageWindow).getAttribute("aria-label"), "Bedienwerkzeuge");
  await stageWindow.getByLabel("Oberfläche", { exact: true }).waitFor();
  const signOut = stageWindow.getByRole("button", { name: "staff · Abmelden", exact: true });
  await signOut.click();
  await assertVisibleNotice(stageWindow, "Abmeldung fehlgeschlagen.");
  await signOut.click();
  await page.getByText("Signed out").waitFor();

  assignedSurfaces = [foyer];
  await page.goto("https://surface-staff.test/operator.html?lang=en");
  await foyerWindow.locator('[data-surface-widget="meter"]').getByText("-26 dB").waitFor();
  assert.equal(await page.getByLabel("Surface", { exact: true }).isVisible(), false);
  assert.equal(await foyerWindow.getByRole("button", { name: "Full screen", exact: true }).isVisible(), false);
  await page.getByRole("button", { name: "staff · Sign out", exact: true }).waitFor();

  assignedSurfaces = [];
  await page.goto("https://surface-staff.test/operator.html?lang=en");
  await page.getByText("No surfaces are assigned to your account.").waitFor();
  assert.equal(await page.getByRole("dialog").count(), 0);
  await page.getByRole("button", { name: "staff · Sign out", exact: true }).waitFor();
  assert.equal(writes.length, 2);
});
