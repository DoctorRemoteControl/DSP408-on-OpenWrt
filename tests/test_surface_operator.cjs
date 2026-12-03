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
  assert.ok(await stageWindow.getByRole("group", { name: "Surface", exact: true }).isVisible());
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
  const stagePicker = stageWindow.getByRole("group", { name: "Surface", exact: true });
  assert.ok(await stagePicker.isVisible());
  await tools(stageWindow).click();
  await stageWindow.getByRole("button", { name: "Full screen", exact: true }).click();
  await page.waitForFunction(() => document.fullscreenElement === document.documentElement);
  await stagePicker.getByRole("button", { name: "Foyer", exact: true }).click();
  await foyerWindow.waitFor();
  await assertVisibleNotice(foyerWindow, "This surface is no longer available. Reload the page to check your assignments.");
  foyerAvailable = true;
  await foyerWindow.locator('[data-surface-widget="meter"]').getByText("-26 dB").waitFor();
  assert.equal(await scene.count(), 0);
  assert.ok(await foyerWindow.getByRole("group", { name: "Surface", exact: true }).isVisible());
  await tools(foyerWindow).click();
  await foyerWindow.getByRole("button", { name: "Exit full screen", exact: true }).click();
  await page.waitForFunction(() => !document.fullscreenElement);
  await foyerWindow.getByRole("group", { name: "Surface", exact: true }).getByRole("button", { name: "Stage", exact: true }).click();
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
  await stageWindow.getByRole("group", { name: "Oberfläche", exact: true }).waitFor();
  const signOut = stageWindow.getByRole("button", { name: "staff · Abmelden", exact: true });
  await signOut.click();
  await assertVisibleNotice(stageWindow, "Abmeldung fehlgeschlagen.");
  await signOut.click();
  await page.getByText("Signed out").waitFor();

  assignedSurfaces = [foyer];
  await page.goto("https://surface-staff.test/operator.html?lang=en");
  await foyerWindow.locator('[data-surface-widget="meter"]').getByText("-26 dB").waitFor();
  assert.equal(await page.getByRole("group", { name: "Surface", exact: true }).isVisible(), false);
  assert.equal(await foyerWindow.getByRole("button", { name: "Full screen", exact: true }).isVisible(), false);
  await page.getByRole("button", { name: "staff · Sign out", exact: true }).waitFor();

  assignedSurfaces = [];
  await page.goto("https://surface-staff.test/operator.html?lang=en");
  await page.getByText("No surfaces are assigned to your account.").waitFor();
  assert.equal(await page.getByRole("dialog").count(), 0);
  await page.getByRole("button", { name: "staff · Sign out", exact: true }).waitFor();
  assert.equal(writes.length, 2);
});

test("staff adjusts an assigned leaf directly and retains access to a published surface and account management", async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const recipient = "d".repeat(64);
  const stage = published("stage", "stage-dsp", ["value"]);
  const session = { username: "staff", role: "surface", manage_accounts: true, recipient_revision: recipient,
    functions: [
      { operation: "gain", channels: ["Out1", "Out2"], device: "stage-dsp", min: -24, max: -6 },
      { operation: "peq-gain-3", channels: ["Out2"], device: "stage-dsp", min: -3, max: 3 },
      { operation: "mute", channels: ["Out1"], device: "stage-dsp", min: 1, max: 1 },
      { operation: "limiter", channels: ["Out1"], device: "stage-dsp", min: -21, max: 0 },
      { operation: "matrix-route-InA", channels: ["Out1"], device: "stage-dsp", min: 0, max: 1 },
      { operation: "gain", channels: ["Out3"], device: "stage-dsp", min: -19, max: -6 },
    ] };
  const booth = published("booth", "stage-dsp", ["value"]);
  booth.surface.name = "Stage";
  let surfaces = [stage, booth];
  let gain = -18, muted = false, synchronized = true;
  let threshold = -9, routeA = false;
  let version = 21;
  const writes = [];
  const pageOrigin = "https://function-staff.test";
  await page.route(pageOrigin + "/**", async route => {
    const req = route.request();
    const url = new URL(req.url());
    const file = url.pathname.slice(1);
    const api = "cgi-bin/dsp/v1/";
    if (file === api + "account/session") return route.fulfill({ json: session });
    if (file === api + "account/surfaces") return route.fulfill({ json: { surfaces } });
    if (!file.startsWith(api)) {
      let body;
      try { body = await readFile(path.join(web, "accounts", file)); }
      catch { body = await readFile(path.join(web, file)); }
      const contentType = file.endsWith(".html") ? "text/html" : file.endsWith(".css") ? "text/css" :
        file.endsWith(".svg") ? "image/svg+xml" : "text/javascript";
      return route.fulfill({ contentType, body });
    }
    const operation = file.slice(api.length).split("/")[2];
    const headers = req.headers();
    const scope = headers["x-dsp408-surface"];
    assert.equal(headers["x-dsp408-surface-revision"], surfaces.find(record => record.id === scope)?.revision ?? recipient);
    if (req.method() === "GET") assert.equal(headers["x-dsp408-surface-widget"], undefined);
    const status = { firmware, channels: [{ id: "Out1", name: "Main", gain_db: gain, muted },
      { id: "Out2", name: "Fill", gain_db: -12 }, { id: "Out3", name: "Other", gain_db: -9 }] };
    const settings_version = String(version);
    if (operation === "cached-status") return route.fulfill({ json: synchronized ?
      { state: "ready", settings_version, status } : { state: "pending" } });
    if (operation === "status") return route.fulfill({ json: status });
    if (operation === "links-json") return route.fulfill({ json: { firmware, settings_version, inputs: [],
      outputs: ["Out1", "Out2"].map(channel => ({ channel, state: "independent", owner: null, members: [] })) } });
    if (operation === "peq-json") {
      assert.equal(url.searchParams.get("channel"), "Out2");
      assert.equal(scope, "@function-1");
      return route.fulfill({ json: { channel: "Out2", firmware, settings_version, bands: [{ band: 3, gain_db: -1.5 }] } });
    }
    if (operation === "limiters-json") return route.fulfill({ json: { firmware, settings_version,
      outputs: [{ channel: "Out1", threshold_db: threshold, ratio: 15, attack_ms: 5, release_ms: 30, knee_db: 0 }] } });
    if (operation === "matrix-json") return route.fulfill({ json: { firmware, settings_version, outputs: [{
      channel: "Out1", inputs: ["InA", "InB", "InC", "InD"].map(channel => ({
        channel, enabled: channel === "InA" ? routeA : channel === "InD", gain_db: 0 })) }] } });
    assert.equal(req.method(), "POST");
    const form = Object.fromEntries(new URLSearchParams(req.postData()));
    writes.push({ operation, scope, widget: headers["x-dsp408-surface-widget"], form });
    if (operation === "gain") gain = Number(form.value);
    else if (operation === "mute") muted = form.value === "on";
    else if (operation === "limiter") threshold = Number(form.value);
    else if (operation === "route") routeA = form.value.split("+").includes("InA");
    else throw Error(operation);
    return route.fulfill({ json: { ok: true, settings_version: String(++version) } });
  });
  const open = lang => page.goto(pageOrigin + "/operator.html?lang=" + lang);
  await open("en");
  const manager = page.getByRole("link", { name: "Users", exact: true });
  await manager.waitFor();
  assert.equal(new URL(await manager.getAttribute("href")).searchParams.get("lang"), "en");
  const main = page.getByRole("group", { name: "Out1 · Main" });
  await main.getByText("-18 dB", { exact: true }).waitFor();
  const field = main.getByRole("spinbutton");
  assert.equal(await field.inputValue(), "-18");
  assert.equal(await field.getAttribute("min"), "-24");
  assert.equal(await field.getAttribute("max"), "-6");
  assert.equal(await page.getByRole("spinbutton").count(), 2);
  assert.equal(await page.getByText("Other", { exact: true }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Apply" }).count(), 0);
  await field.fill("-5");
  await field.press("Enter");
  assert.deepEqual(writes, []);
  await field.fill("-16");
  await field.press("Enter");
  await main.getByText("-16 dB", { exact: true }).waitFor();
  assert.deepEqual(writes, [{ operation: "gain", scope: "@function-0", widget: "out1",
    form: { channel: "Out1", value: "-16", settings_version: "21", fader_guard: "1", readback: "1" } }]);

  const picker = page.getByRole("combobox", { name: "DSP functions", exact: true });
  await picker.selectOption({ label: "Gain · stage-dsp · Out3" });
  await page.getByRole("group", { name: "Out3 · Other" }).getByText("-9 dB", { exact: true }).waitFor();
  await picker.selectOption({ label: "Gain · stage-dsp · Out1, Out2" });
  await main.getByText("-16 dB", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Stage · booth", exact: true }).click();
  await page.locator('[data-surface-widget="value"]').getByText("-16 dB").waitFor();
  assert.equal(await page.getByRole("button", { name: "Stage · booth", exact: true }).getAttribute("aria-current"), "true");
  await page.getByRole("button", { name: "Stage · stage", exact: true }).click();
  assert.equal(await page.getByRole("button", { name: "Stage · stage", exact: true }).getAttribute("aria-current"), "true");
  assert.equal(await picker.getByRole("option", { name: "Mute · stage-dsp", exact: true }).count(), 1);
  await picker.selectOption("@function-1");
  await page.getByRole("group", { name: "Out2 · Fill" }).getByText("-1.5 dB", { exact: true }).waitFor();
  assert.equal(await page.getByRole("spinbutton").count(), 1);
  await picker.selectOption("@function-2");
  await main.locator("output").filter({ hasText: /^Off$/ }).waitFor();
  await main.getByRole("button", { pressed: false }).click();
  await main.locator("output").filter({ hasText: /^On$/ }).waitFor();
  assert.equal(await main.getByRole("button", { name: "Mute", pressed: true }).isDisabled(), true);
  assert.deepEqual(writes[1], { operation: "mute", scope: "@function-2", widget: "out1",
    form: { channel: "Out1", value: "on", settings_version: "22", fader_guard: "1", fader_target: "mute", readback: "1" } });
  await picker.selectOption("@function-3");
  await main.getByText("-9 dB", { exact: true }).waitFor();
  await field.fill("-12");
  await field.press("Tab");
  await main.getByText("-12 dB", { exact: true }).waitFor();
  assert.deepEqual(writes[2], { operation: "limiter", scope: "@function-3", widget: "out1",
    form: { channel: "Out1", value: "-12", arg1: "15", arg2: "5", arg3: "30", arg4: "0", fader_guard: "1", settings_version: "23" } });
  await picker.selectOption("@function-4");
  await main.locator("output").filter({ hasText: /^Off$/ }).waitFor();
  await main.getByRole("button", { pressed: false }).click();
  await main.locator("output").filter({ hasText: /^On$/ }).waitFor();
  assert.deepEqual(writes[3], { operation: "route", scope: "@function-4", widget: "out1",
    form: { channel: "Out1", value: "InA+InD", settings_version: "24", fader_guard: "1", fader_target: "matrix-route-InA" } });
  await picker.selectOption("@function-0");
  await main.getByText("-16 dB", { exact: true }).waitFor();
  await field.fill("-9");
  gain = -20;
  version++;
  await field.press("Tab");
  await main.getByText("DSP settings changed. Review the current values before applying again.").waitFor();
  assert.equal(await field.inputValue(), "-20");
  assert.equal(writes.length, 4);
  const slider = main.getByRole("slider", { name: "Gain" });
  await slider.press("ArrowRight");
  await main.getByText("-19.9 dB", { exact: true }).waitFor();
  assert.equal(await field.inputValue(), "-19.9");
  assert.equal(writes.length, 5);
  await main.locator('input[type="range"]:enabled').waitFor();
  assert.equal(await slider.evaluate(input => document.activeElement === input), true);
  await page.getByRole("button", { name: "Stage · stage", exact: true }).click();
  await page.locator('[data-surface-widget="value"]').getByText("-19.9 dB").waitFor();
  assert.equal(await page.getByRole("spinbutton").count(), 0);

  session.manage_accounts = false;
  session.functions.length = 1;
  surfaces = [];
  synchronized = false;
  await open("de");
  await main.getByText("-19,9 dB", { exact: true }).waitFor();
  assert.equal(await main.getByRole("spinbutton").isDisabled(), true);
  await page.getByText(/Die Live-Steuerung benötigt synchronisierte Einstellungen/).waitFor();
  assert.equal(await page.getByRole("link", { name: "Benutzer" }).count(), 0);
  assert.equal(await page.getByRole("combobox", { name: "DSP-Funktionen" }).count(), 0);

  session.manage_accounts = true;
  session.functions = [];
  await open("de");
  const managerOnly = page.getByRole("link", { name: "Benutzer", exact: true });
  await managerOnly.waitFor();
  assert.equal(new URL(await managerOnly.getAttribute("href")).pathname, "/accounts.html");
  assert.equal(await page.getByRole("spinbutton").count(), 0);
  assert.deepEqual(errors, []);
});
