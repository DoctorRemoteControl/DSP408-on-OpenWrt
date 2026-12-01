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

async function openAdmin(t, { published = [], rejectFirstGrant = false, initialAreas, session } = {}) {
  const chrome = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => chrome.close());
  const page = await chrome.newPage({ viewport: { width: 390, height: 800 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(7500);
  const granted = [], changes = [];
  const users = [{ username: "dsp", role: "admin", enabled: true, bootstrap: true },
    { username: "operator", role: "surface", enabled: true, area: "" }];
  const area = { id: "stage", device: "rack", name: "Stage rack", channels: "Out1", min_gain: -40, max_gain: 0 };
  const areas = initialAreas ?? [area];
  if (session) users.push({ ...session, enabled: true, area: "" });
  await page.route(origin + "/**", async route => {
    const request = route.request();
    const file = new URL(request.url()).pathname.slice(1);
    if (file.startsWith("cgi-bin/")) {
      const op = file.split("/").at(-1);
      if (request.method() === "POST") {
        const body = Object.fromEntries(new URLSearchParams(request.postData()));
        if (op === "surfaces") published.push({ id: body.id, area: body.area, surface: JSON.parse(body.json), policy: body.policy });
        else if (op === "surface-grants") {
          if (rejectFirstGrant) {
            rejectFirstGrant = false;
            return route.fulfill({ status: 409, json: { error: "Could not set the grant." } });
          }
          granted.push({ username: body.username, surface: body.id, widgets: body.widgets.split(",") });
        } else if (op === "users") {
          changes.push(body);
          const user = users.find(item => item.username === body.username);
          if (body.action === "save") {
            const enabled = body.enabled === undefined ? user.enabled : body.enabled === "1";
            const record = { username: body.username, role: body.role, area: body.area, enabled };
            if (user) Object.assign(user, record);
            else users.push(record);
          } else if (body.action === "enabled" && user) user.enabled = body.enabled === "1";
          else if (body.action !== "password") return route.fulfill({ status: 400 });
        } else if (op === "areas" && body.action === "save") areas.push(body);
        else return route.fulfill({ status: 404 });
        return route.fulfill({ json: { ok: true } });
      }
      const reply = {
        session: session ?? { username: "dsp", role: "admin" }, users: { users },
        areas: { areas }, devices: { devices: [{ id: "rack", label: "Main", transport: "tcp" }] },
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
  return { page, panel, published, granted, changes, errors };
}

test("an administrator publishes a surface and gives a staff account access to multiple surfaces and chosen elements", async t => {
  const { page, panel, published, granted } = await openAdmin(t);
  const publication = panel.getByLabel("Select a published surface", {exact: true});
  const staff = panel.getByLabel("Staff account", {exact: true});
  const selected = panel.getByLabel("Control surface", {exact: true});
  for (const [id, name, widget] of [["stage", "Stage", "Master"], ["bar", "Bar", "Level"]]) {
    await publication.selectOption("");
    await panel.getByLabel("Area", {exact: true}).selectOption("stage");
    await panel.getByLabel("Surface JSON", {exact: true}).fill(JSON.stringify(surface(id, name)));
    await panel.getByRole("button", {name: "Publish surface", exact: true}).click();
    await panel.getByText("Surface published.", {exact: true}).waitFor();
    await page.getByRole("button", { name: "Surface permissions for operator", exact: true }).click();
    assert.equal(await staff.inputValue(), "operator");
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

test("an administrator can create a scoped user, reset its password and deactivate it", async t => {
  const { page, changes, errors } = await openAdmin(t);
  const editor = page.locator("#user-form");
  await page.getByRole("button", { name: "New account", exact: true }).click();
  await editor.getByLabel("Username", { exact: true }).fill("helper");
  await editor.getByLabel("Password", { exact: true }).fill("initial-staff-password");
  const permissions = editor.getByLabel("Permissions", { exact: true });
  assert.equal(await permissions.inputValue(), "read");
  await permissions.selectOption("volume");
  await editor.getByLabel("Area", { exact: true }).selectOption("stage");
  await editor.getByRole("button", { name: "Save account", exact: true }).click();
  await page.getByText("Account saved.", { exact: true }).waitFor();

  const helper = page.locator("#user-list li").filter({ hasText: "helper" });
  await helper.getByRole("button", { name: "Set password for helper" }).click();
  assert.equal(await permissions.isVisible(), false);
  await editor.getByLabel("Password", { exact: true }).fill("replacement-staff-password");
  await editor.getByRole("button", { name: "Save password", exact: true }).click();
  await page.getByText("Password updated.", { exact: true }).waitFor();
  await helper.getByRole("button", { name: "Deactivate helper", exact: true }).click();
  await helper.getByRole("button", { name: "Activate helper", exact: true }).waitFor();
  assert.match(await helper.innerText(), /Volume only.*Disabled/s);
  await helper.getByRole("button", { name: "Edit permissions for helper", exact: true }).click();
  await permissions.selectOption("read");
  await editor.getByRole("button", { name: "Save permissions", exact: true }).click();
  await helper.getByText("Read-only · Disabled · Stage rack", { exact: true }).waitFor();
  assert.deepEqual(changes, [
    { action: "save", username: "helper", role: "volume", area: "stage", enabled: "1", password: "initial-staff-password" },
    { action: "password", username: "helper", password: "replacement-staff-password" },
    { action: "enabled", username: "helper", enabled: "0" },
    { action: "save", username: "helper", role: "read", area: "stage" },
  ]);
  assert.deepEqual(errors, []);
});

test("the account editor can open a missing area form while keeping the account draft", async t => {
  const { page, changes, errors } = await openAdmin(t, { initialAreas: [] });
  const editor = page.locator("#user-form");
  await page.getByRole("button", { name: "New account", exact: true }).click();
  await editor.getByLabel("Username", { exact: true }).fill("helper");
  await editor.getByLabel("Password", { exact: true }).fill("staff-password");
  await editor.getByLabel("Permissions", { exact: true }).selectOption("volume");
  await editor.getByRole("button", { name: "New area", exact: true }).click();
  const area = page.locator("#area-form");
  await area.getByLabel("Area ID", { exact: true }).fill("stage");
  await area.getByLabel("Name", { exact: true }).fill("Stage rack");
  await area.getByLabel("Device").selectOption("rack");
  await area.getByLabel("Allowed channels", { exact: true }).fill("Out1");
  await area.getByRole("button", { name: "Save area", exact: true }).click();
  await page.getByText("Area saved.", { exact: true }).waitFor();
  assert.equal(await editor.getByLabel("Username", { exact: true }).inputValue(), "helper");
  assert.equal(await editor.getByLabel("Password", { exact: true }).inputValue(), "staff-password");
  await editor.getByLabel("Area", { exact: true }).selectOption("stage");
  await editor.getByRole("button", { name: "Save account", exact: true }).click();
  await page.getByText("Account saved.", { exact: true }).waitFor();
  assert.equal(changes[0].area, "stage");
  assert.deepEqual(errors, []);
});

test("the account editor can assign initial control surface permissions and recover from a failed grant", async t => {
  const { page, panel, changes, granted, errors } = await openAdmin(t, {
    published: [{ id: "stage", area: "stage", surface: surface("stage", "Stage") }],
    rejectFirstGrant: true,
  });
  const editor = page.locator("#user-form");
  await page.getByRole("button", { name: "New account", exact: true }).click();
  await editor.getByLabel("Username", { exact: true }).fill("staff");
  await editor.getByLabel("Password", { exact: true }).fill("staff-password");
  await editor.getByLabel("Permissions", { exact: true }).selectOption("surface");
  await editor.getByLabel("First surface", { exact: true }).selectOption("stage");
  await editor.getByRole("checkbox", { name: "Master", exact: true }).check();
  await editor.getByRole("button", { name: "Save account", exact: true }).click();
  await page.getByText("Account saved. Its surface permissions still need to be saved.", { exact: true }).waitFor();
  assert.equal(await panel.getByLabel("Staff account", { exact: true }).inputValue(), "staff");
  assert.equal(await panel.getByLabel("Control surface", { exact: true }).inputValue(), "stage");
  assert.ok(await panel.getByRole("checkbox", { name: "Master", exact: true }).isChecked());
  await panel.getByRole("button", { name: "Save grant", exact: true }).click();
  await panel.getByText("Grant saved.", { exact: true }).waitFor();
  assert.equal(changes.length, 1);
  assert.deepEqual(granted, [{ username: "staff", surface: "stage", widgets: ["master"] }]);
  assert.deepEqual(errors, []);
});

test("an administrator cannot remove their own rights partway through assigning a surface", async t => {
  const { page, changes, granted } = await openAdmin(t, {
    published: [{ id: "stage", area: "stage", surface: surface("stage", "Stage") }],
    session: { username: "another-admin", role: "admin" },
  });
  await page.getByRole("button", { name: "Edit permissions for another-admin", exact: true }).click();
  const editor = page.locator("#user-form");
  await editor.getByLabel("Permissions", { exact: true }).selectOption("surface");
  await editor.getByLabel("First surface", { exact: true }).selectOption("stage");
  await editor.getByRole("checkbox", { name: "Master", exact: true }).check();
  await editor.getByRole("button", { name: "Save permissions", exact: true }).click();
  await page.getByText("Ask another administrator to change your permissions and assign a surface.", { exact: true }).waitFor();
  assert.deepEqual(changes, []);
  assert.deepEqual(granted, []);
});
