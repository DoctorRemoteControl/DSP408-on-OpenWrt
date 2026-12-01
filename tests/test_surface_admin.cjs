const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const test = require("node:test");
const { chromium } = require("playwright-core");

const routerWeb = path.resolve(__dirname, "../web");
const assets = process.env.DSP408_SURFACE_ASSETS ?? routerWeb;
const origin = "https://c50.test";

function surface(id, name) {
  return { version: 1, id, name, columns: 2, scenes: [], profile: {
    version: 1, name, nodes: [{ id: "trim", type: "fader", min: -10, max: 0, initial: 0 }],
    bindings: [{ source: "trim", deviceId: "@selected", channel: "Out1", parameter: "gain" }],
  }, widgets: [{ id: "master", type: "fader", control: "trim", label: "Master" },
    { id: "meter", type: "meter", channel: "Out1", label: "Level" }] };
}

test("an administrator publishes a surface and gives a staff account access to multiple surfaces and chosen elements", async t => {
  const chrome = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => chrome.close());
  const page = await chrome.newPage({ viewport: { width: 390, height: 800 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(7500);
  const published = [], granted = [];
  const area = { id: "stage", device: "rack", name: "Stage rack", channels: "Out1", min_gain: -40, max_gain: 0 };
  await page.route(origin + "/**", async route => {
    const request = route.request();
    const file = new URL(request.url()).pathname.slice(1);
    if (file.startsWith("cgi-bin/")) {
      const op = file.split("/").at(-1);
      if (request.method() === "POST") {
        const body = Object.fromEntries(new URLSearchParams(request.postData()));
        if (op === "surfaces") published.push({ id: body.id, area: body.area, surface: JSON.parse(body.json), policy: body.policy });
        else if (op === "surface-grants") granted.push({ username: body.username, surface: body.id, widgets: body.widgets.split(",") });
        else return route.fulfill({ status: 404 });
        return route.fulfill({ json: { ok: true } });
      }
      const reply = {
        session: { username: "dsp", role: "admin" }, users: { users: [{ username: "operator", role: "surface", enabled: true }] },
        areas: { areas: [area] }, devices: { devices: [{ id: "rack", label: "Main", transport: "tcp" }] },
        surfaces: { surfaces: published }, "surface-grants": { grants: granted },
      }[op];
      return reply ? route.fulfill({ json: reply }) : route.fulfill({ status: 404 });
    }
    const filename = path.basename(file);
    if (!filename) return route.fulfill({ status: 404 });
    const body = await fs.readFile(path.join(routerWeb, "accounts", filename)).catch(() => fs.readFile(path.join(assets, filename)));
    const mime = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript" }[path.extname(filename)];
    return route.fulfill({ body, contentType: mime });
  });
  await page.goto(origin + "/accounts.html?lang=en");
  const panel = page.locator("#surface-admin");
  await panel.waitFor().catch(async error => assert.fail([error.message, ...errors,
    await page.locator("[data-account-status]").textContent()].join("\n")));
  const publication = panel.getByLabel("Select a published surface", {exact: true});
  const staff = panel.getByLabel("Staff account", {exact: true});
  const selected = panel.getByLabel("Control surface", {exact: true});
  for (const [id, name, widget] of [["stage", "Stage", "Master"], ["bar", "Bar", "Level"]]) {
    await publication.selectOption("");
    await panel.getByLabel("Area", {exact: true}).selectOption("stage");
    await panel.getByLabel("Surface JSON", {exact: true}).fill(JSON.stringify(surface(id, name)));
    await panel.getByRole("button", {name: "Publish surface", exact: true}).click();
    await panel.getByText("Surface published.", {exact: true}).waitFor();
    await staff.selectOption("operator");
    await selected.selectOption(id);
    await panel.getByRole("checkbox", {name: widget, exact: true}).check();
    await panel.getByRole("button", {name: "Save grant", exact: true}).click();
    await panel.getByText("Grant saved.", {exact: true}).waitFor();
  }
  assert.deepEqual(published.map(record => [record.id, record.area, record.policy]), [
    ["stage", "stage", "master,gain,Out1,-60,12"], ["bar", "stage", "master,gain,Out1,-60,12"],
  ]);
  assert.deepEqual(granted, [
    { username: "operator", surface: "stage", widgets: ["master"] },
    { username: "operator", surface: "bar", widgets: ["meter"] },
  ]);
  const assignments = panel.getByRole("list", {name: "Assigned surfaces"});
  await assignments.getByRole("button", {name: "Stage", exact: true}).click();
  assert.equal(await panel.getByRole("checkbox", {name: "Master", exact: true}).isChecked(), true);
  assert.equal(await panel.getByRole("checkbox", {name: "Level", exact: true}).isChecked(), false);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
});
