const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const test = require("node:test");
const { chromium } = require("playwright-core");

const routerWeb = path.resolve(__dirname, "../web");
const assets = process.env.DSP408_SURFACE_ASSETS ?? routerWeb;
const origin = "https://c50.test";
const operatorRevision = "1".repeat(64);
const newRecipientRevision = "f".repeat(64);

function surface(id, name) {
  return { version: 1, id, name, columns: 2, scenes: [], profile: {
    version: 1, name, nodes: [{ id: "trim", type: "fader", min: -10, max: 0, initial: 0 }],
    bindings: [{ source: "trim", deviceId: "@selected", channel: "Out1", parameter: "gain" }],
  }, widgets: [{ id: "master", type: "fader", control: "trim", label: "Master" },
    { id: "meter", type: "meter", channel: "Out1", label: "Level" }] };
}

async function openAdmin(t, { published = [], granted = [], staff = [], otherAreas = [], legacy = [], rejectGrantOnce, session } = {}) {
  const chrome = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => chrome.close());
  const page = await chrome.newPage({ viewport: { width: 390, height: 800 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(7500);
  const grantWrites = [], changes = [];
  const users = [{ username: "dsp", role: "admin", enabled: true, bootstrap: true },
    { username: "operator", role: "surface", enabled: true, area: "", recipient_revision: operatorRevision },
    ...legacy, ...staff.map((username, index) => ({ username, role: "surface", enabled: true, area: "", recipient_revision: String(index + 2).repeat(64) }))];
  const area = { id: "stage", scope_revision: "c".repeat(64), device: "rack", name: "Stage rack", channels: "Out1", min_gain: -40, max_gain: 0 };
  const areas = [area, ...otherAreas];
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
          grantWrites.push(body);
          return route.fulfill({ status: 400 });
        } else if (op === "users") {
          changes.push(body);
          const assignments = body.assignments?.split("\n").map(row => row.split(":")) ?? [];
          if (assignments.some(([id]) => id === rejectGrantOnce)) {
            rejectGrantOnce = undefined;
            return route.fulfill({ status: 409, json: { error: "Could not set the grant." } });
          }
          const user = users.find(item => item.username === body.username);
          if (body.recipient_revision && user?.recipient_revision !== body.recipient_revision) {
            return route.fulfill({ status: 409, json: { error: "The selected account has changed. Reload and try again." } });
          }
          if (body.action === "create" && user) return route.fulfill({ status: 409 });
          if (body.action === "create" || body.action === "save") {
            const enabled = body.enabled === undefined ? user.enabled : body.enabled === "1";
            const record = { username: body.username, role: body.role, area: body.area, enabled };
            if (body.functions !== undefined) record.functions = body.functions.split("\n").filter(Boolean).map(row => {
              const [device, operation, channels, min, max] = row.split("|");
              return { device, operation, channels: channels.split(","), min: Number(min), max: Number(max) };
            });
            if (body.manage_accounts !== undefined) record.manage_accounts = body.manage_accounts === "1";
            if (user) Object.assign(user, record);
            else users.push(record);
          } else if (body.action === "enabled" && user) user.enabled = body.enabled === "1";
          else if (body.action === "delete" && user) users.splice(users.indexOf(user), 1);
          else if (body.action !== "password") return route.fulfill({ status: 400 });
          for (const [id, revision, , widgets, area, , json, policy] of assignments) {
            if (revision === "new") published.push({ id, area, surface: JSON.parse(decodeURIComponent(json)),
              policy: decodeURIComponent(policy) });
            const index = granted.findIndex(grant => grant.username === body.username && grant.surface === id);
            if (index >= 0) granted.splice(index, 1);
            if (widgets) granted.push({ username: body.username, surface: id, widgets: widgets.split(",") });
          }
          const saved = users.find(user => user.username === body.username);
          if (saved?.role === "surface") {
            saved.recipient_revision = newRecipientRevision;
            return route.fulfill({ json: { ok: true, recipient_revision: newRecipientRevision } });
          }
        } else if (op === "areas") {
          const index = areas.findIndex(area => area.id === body.id);
          if (body.action === "create" && index >= 0) return route.fulfill({ status: 409 });
          if (index >= 0) areas[index] = body;
          else areas.push(body);
        }
        else return route.fulfill({ status: 404 });
        return route.fulfill({ json: { ok: true } });
      }
      for (const record of published) record.revision ??= "b".repeat(64);
      const reply = {
        session: session ?? { username: "dsp", role: "admin" }, users: { users },
        areas: { areas }, devices: { devices: [{ id: "rack", label: "Main", transport: "tcp" }] },
        surfaces: { surfaces: published }, "surface-catalog": { surfaces: published }, "surface-grants": { grants: granted },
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
  await page.getByRole("button", { name: "Edit operator", exact: true }).waitFor().catch(async error => assert.fail([error.message, ...errors,
    await page.locator("[data-account-status]").textContent()].join("\n")));
  return { page, panel, published, granted, grantWrites, changes, users, errors };
}

test("an administrator publishes surfaces and grants selected widgets to an existing account inline", async t => {
  const { page, panel, published, granted, errors } = await openAdmin(t);
  await panel.locator("summary").getByText("Published control surfaces", { exact: true }).click();
  const publication = panel.getByLabel("Select a published surface", { exact: true });
  for (const [id, name] of [["stage", "Stage"], ["bar", "Bar"]]) {
    await publication.selectOption("");
    await panel.getByLabel("Area", { exact: true }).selectOption("stage");
    await panel.getByLabel("Surface JSON", { exact: true }).fill(JSON.stringify(surface(id, name)));
    await panel.getByRole("button", { name: "Publish surface", exact: true }).click();
    await panel.getByText("Surface published.", { exact: true }).waitFor();
  }
  assert.deepEqual(published.map(record => [record.id, record.area, record.policy]), [
    ["stage", "stage", "master,gain,Out1,-60,12"], ["bar", "stage", "master,gain,Out1,-60,12"],
  ]);
  const edit = page.getByRole("button", { name: "Edit operator", exact: true });
  await edit.click();
  const user = page.locator("#user-form");
  const stage = user.getByRole("group", { name: "Stage", exact: true });
  const bar = user.getByRole("group", { name: "Bar", exact: true });
  const wholeStage = stage.getByRole("checkbox", { name: "Stage", exact: true });
  assert.equal(await stage.locator("details").getAttribute("open"), null);
  await wholeStage.check();
  await stage.locator("summary").click();
  assert.ok(await stage.getByRole("checkbox", { name: "Master", exact: true }).isChecked());
  await stage.getByRole("checkbox", { name: "Level", exact: true }).uncheck();
  assert.ok(await wholeStage.evaluate(input => input.indeterminate));
  await bar.locator("summary").click();
  await bar.getByRole("checkbox", { name: "Level", exact: true }).check();
  const save = user.getByRole("button", { name: "Save account", exact: true });
  await save.click();
  await user.waitFor({ state: "hidden" });
  assert.deepEqual(granted, [
    { username: "operator", surface: "stage", widgets: ["master"] },
    { username: "operator", surface: "bar", widgets: ["meter"] },
  ]);
  await edit.click();
  assert.equal(await stage.locator("details").getAttribute("open"), null);
  await stage.locator("summary").click();
  assert.ok(await stage.getByRole("checkbox", { name: "Master", exact: true }).isChecked());
  assert.equal(await stage.getByRole("checkbox", { name: "Level", exact: true }).isChecked(), false);
  await stage.getByRole("checkbox", { name: "Master", exact: true }).uncheck();
  await save.click();
  await user.waitFor({ state: "hidden" });
  assert.deepEqual(granted, [{ username: "operator", surface: "bar", widgets: ["meter"] }]);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.deepEqual(errors, []);
});

test("a compact row opens one account editor for permissions, password, activation and deletion", async t => {
  const { page, changes, errors } = await openAdmin(t);
  const editor = page.locator("#user-form");
  await page.getByRole("button", { name: "New account", exact: true }).click();
  await editor.getByLabel("Username", { exact: true }).fill("helper");
  await editor.getByLabel("Password", { exact: true }).fill("initial-staff-password");
  assert.equal(await editor.getByLabel("Permissions", { exact: true }).count(), 0);
  await editor.getByRole("button", { name: "Add function", exact: true }).click();
  const fn = editor.locator(".account-function");
  assert.equal(await fn.evaluate(row => row.open), true);
  await fn.getByRole("checkbox", { name: "Out1", exact: true }).check();
  await fn.getByRole("checkbox", { name: "Out2", exact: true }).check();
  await fn.locator("[data-function-min]").fill("-30");
  await fn.locator("[data-function-max]").fill("-6");
  await editor.getByRole("checkbox", { name: "Manage accounts", exact: true }).check();
  const save = editor.getByRole("button", { name: "Save account", exact: true });
  await save.click();
  const row = page.locator("#user-list li").filter({ has: page.getByRole("button", { name: "Edit helper", exact: true }) });
  const toggle = row.getByRole("button", { name: "Edit helper", exact: true });
  await toggle.waitFor();
  assert.equal(await row.getByRole("button").count(), 1);
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  await toggle.click();
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  assert.ok(await row.locator("#user-form").isVisible());
  assert.equal(await fn.evaluate(row => row.open), false);
  assert.match(await fn.locator("summary").innerText(), /Gain.*Out1, Out2.*-30.*-6 dB/s);
  await fn.locator("summary").click();
  assert.ok(await fn.getByRole("checkbox", { name: "Out2", exact: true }).isChecked());
  assert.equal(await fn.locator("[data-function-max]").inputValue(), "-6");
  assert.ok(await editor.getByRole("checkbox", { name: "Manage accounts", exact: true }).isChecked());

  const password = editor.getByLabel("New password", { exact: true });
  await password.fill("replacement-staff-password");
  await save.click();
  await editor.waitFor({ state: "hidden" });
  await toggle.click();
  assert.equal(await password.inputValue(), "");
  const enabled = editor.getByRole("checkbox", { name: "Account enabled", exact: true });
  await enabled.uncheck();
  await save.click();
  await editor.waitFor({ state: "hidden" });
  await toggle.click();
  assert.equal(await enabled.isChecked(), false);
  await fn.locator("summary").click();
  await fn.getByRole("button", { name: "Remove function", exact: true }).click();
  await save.click();
  await editor.waitFor({ state: "hidden" });
  await toggle.click();
  assert.equal(await fn.count(), 0);
  page.once("dialog", dialog => dialog.accept());
  await editor.getByRole("button", { name: "Delete helper", exact: true }).click();
  await row.waitFor({ state: "detached" });
  assert.deepEqual(changes, [
    { action: "create", username: "helper", role: "surface", area: "", functions: "rack|gain|Out1,Out2|-30|-6", manage_accounts: "1", enabled: "1", password: "initial-staff-password" },
    { action: "password", username: "helper", password: "replacement-staff-password", recipient_revision: newRecipientRevision },
    { action: "enabled", username: "helper", enabled: "0", recipient_revision: newRecipientRevision },
    { action: "save", username: "helper", role: "surface", area: "", functions: "", manage_accounts: "1", recipient_revision: newRecipientRevision },
    { action: "delete", username: "helper", recipient_revision: newRecipientRevision },
  ]);
  assert.deepEqual(errors, []);
});

test("legacy areas remain assigned until the administrator switches to individual assignments", async t => {
  const { page, changes } = await openAdmin(t, { legacy: [
    { username: "volume", role: "volume", area: "stage", enabled: true },
  ] });
  const editor = page.locator("#user-form");
  const open = page.getByRole("button", { name: "Edit volume", exact: true });
  const save = editor.getByRole("button", { name: "Save account", exact: true });
  await open.click();
  assert.equal(await editor.getByLabel("Area", { exact: true }).inputValue(), "stage");
  assert.equal(await editor.getByRole("button", { name: "Add function", exact: true }).isVisible(), false);
  await editor.getByLabel("New password").fill("changed-legacy-password");
  await save.click();
  await editor.waitFor({ state: "hidden" });
  assert.deepEqual(changes[0], { action: "password", username: "volume", password: "changed-legacy-password" });
  await open.click();
  await editor.getByRole("button", { name: "Use individual assignments", exact: true }).click();
  await editor.getByRole("button", { name: "Add function", exact: true }).click();
  const fn = editor.locator(".account-function");
  await fn.locator("[data-function-parameter]").selectOption("peq-gain");
  await fn.locator("[data-function-selector]").selectOption("9");
  assert.equal(await fn.getByRole("checkbox", { name: "InA", exact: true }).count(), 0);
  await fn.getByRole("checkbox", { name: "Out8", exact: true }).check();
  await save.click();
  await editor.waitFor({ state: "hidden" });
  assert.equal(changes[1].functions, "rack|peq-gain-9|Out8|-12|12");
  assert.equal(changes[1].role, "surface");
  await open.click();
  assert.match(await fn.locator("summary").innerText(), /PEQ.*Gain.*Band 9.*Out8/s);
});

test("delegated account managers can assign controls to ordinary users", async t => {
  const { page, changes } = await openAdmin(t, {
    session: { username: "manager", role: "surface", manage_accounts: true },
    legacy: [{ username: "engineer", role: "tech", area: "stage", enabled: true }],
  });
  assert.equal(await page.getByRole("button", { name: "Edit manager", exact: true }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Edit engineer", exact: true }).count(), 0);
  assert.equal(await page.locator("#surface-admin").isVisible(), false);
  assert.equal(await page.locator("#areas-admin").isVisible(), false);
  await page.getByRole("button", { name: "Edit operator", exact: true }).click();
  const editor = page.locator("#user-form");
  assert.equal(await editor.getByRole("checkbox", { name: "Manage accounts" }).isVisible(), false);
  await editor.getByRole("button", { name: "Add function" }).click();
  const fn = editor.locator(".account-function");
  await fn.locator("[data-function-parameter]").selectOption("limiter-threshold");
  assert.equal(await fn.getByRole("checkbox", { name: "InA", exact: true }).count(), 0);
  await fn.getByRole("checkbox", { name: "Out6", exact: true }).check();
  await editor.getByRole("button", { name: "Save account" }).click();
  await editor.waitFor({ state: "hidden" });
  assert.equal(changes[0].functions, "rack|limiter|Out6|-90|20");
  assert.equal(changes[0].manage_accounts, "0");
});

test("editing another setting retains stored choice bounds and unsaved controls across refreshes", async t => {
  const { page, changes } = await openAdmin(t, { legacy: [
    { username: "mix", role: "surface", area: "", enabled: true, recipient_revision: operatorRevision,
      functions: [{ device: "rack", operation: "phase", channels: ["InB"], min: 0.5, max: 1 }] },
  ] });
  await page.getByRole("button", { name: "Edit mix", exact: true }).click();
  const editor = page.locator("#user-form");
  const controls = editor.locator(".account-function");
  assert.equal(await controls.locator("[data-function-min]").inputValue(), "0.5");
  await editor.getByRole("button", { name: "Add function" }).click();
  const added = controls.nth(1);
  await added.locator("[data-function-parameter]").selectOption("matrix-route");
  await added.locator("[data-function-selector]").selectOption("InC");
  await added.getByRole("checkbox", { name: "Out7", exact: true }).check();
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await editor.getByRole("button", { name: "Save account" }).click();
  await editor.waitFor({ state: "hidden" });
  assert.equal(changes[0].functions, "rack|phase|InB|0.5|1\nrack|matrix-route-InC|Out7|0|1");
  await page.getByRole("button", { name: "Edit mix", exact: true }).click();
  assert.match(await controls.nth(1).locator("summary").innerText(), /Matrix.*Route.*InC.*Out7.*Off.*On/s);
});

test("saving opens a collapsed function containing an invalid value", async t => {
  const { page, changes } = await openAdmin(t);
  await page.getByRole("button", { name: "Edit operator" }).click();
  const editor = page.locator("#user-form");
  await editor.getByRole("button", { name: "Add function" }).click();
  const fn = editor.locator(".account-function");
  const save = editor.getByRole("button", { name: "Save account" });
  await fn.locator("summary").click();
  await save.click();
  assert.equal(await fn.evaluate(row => row.open), true);
  await fn.getByRole("checkbox", { name: "Out1", exact: true }).check();
  await fn.locator("[data-function-max]").fill("15");
  await fn.locator("summary").click();
  await save.click();
  assert.equal(await fn.evaluate(row => row.open), true);
  assert.ok(await fn.locator("[data-function-max]").evaluate(field => field === document.activeElement));
  assert.deepEqual(changes, []);
});

test("a rejected assignment keeps the complete draft and retries the account in a single request", async t => {
  const { page, changes, granted, grantWrites, errors } = await openAdmin(t, {
    published: [{ id: "stage", area: "stage", surface: surface("stage", "Stage") },
      { id: "bar", area: "stage", surface: surface("bar", "Bar") }],
    rejectGrantOnce: "bar",
  });
  const user = page.locator("#user-form");
  await page.getByRole("button", { name: "New account", exact: true }).click();
  await user.getByLabel("Username", { exact: true }).fill("staff");
  await user.getByLabel("Password", { exact: true }).fill("staff-password");
  const choice = user.getByRole("group", { name: "Stage", exact: true }).getByRole("checkbox", { name: "Master", exact: true });
  await user.getByRole("group", { name: "Stage", exact: true }).locator("summary").click();
  await choice.check();
  const barLevel = user.getByRole("group", { name: "Bar", exact: true }).getByRole("checkbox", { name: "Level", exact: true });
  await user.getByRole("group", { name: "Bar", exact: true }).locator("summary").click();
  await barLevel.check();
  const save = user.getByRole("button", { name: "Save account", exact: true });
  const rejection = page.waitForResponse(response => response.url().includes("/users") && response.status() === 409);
  await save.click();
  await rejection;
  assert.deepEqual(granted, []);
  assert.ok(await user.getByLabel("Username", { exact: true }).isEditable());
  assert.ok(await choice.isChecked());
  assert.ok(await barLevel.isChecked());
  await save.click();
  await user.waitFor({ state: "hidden" });
  assert.equal(changes.length, 2);
  assert.deepEqual(changes[0], changes[1]);
  assert.deepEqual(grantWrites, []);
  assert.deepEqual(granted, [{ username: "staff", surface: "stage", widgets: ["master"] },
    { username: "staff", surface: "bar", widgets: ["meter"] }]);
  assert.deepEqual(errors, []);
});

test("administrators can edit their own password while retaining access to administration", async t => {
  const { page, changes } = await openAdmin(t, { session: { username: "another-admin", role: "admin" } });
  await page.getByRole("button", { name: "Edit another-admin", exact: true }).click();
  const editor = page.locator("#user-form");
  assert.equal(await editor.getByRole("button", { name: "Use individual assignments" }).isVisible(), false);
  assert.ok(await editor.getByRole("checkbox", { name: "Account enabled", exact: true }).isDisabled());
  const remove = editor.getByRole("button", { name: "Delete another-admin", exact: true });
  assert.ok(!await remove.isVisible() || await remove.isDisabled());
  await editor.getByLabel("New password", { exact: true }).fill("replacement-admin-password");
  await editor.getByRole("button", { name: "Save account", exact: true }).click();
  await editor.waitFor({ state: "hidden" });
  assert.deepEqual(changes, [{ action: "password", username: "another-admin", password: "replacement-admin-password" }]);
});

test("an account grant update uses the revision and the explicit selection the administrator opened", async t => {
  const { page, grantWrites, changes } = await openAdmin(t, {
    published: [{ id: "stage", area: "stage", revision: "a".repeat(64), surface: surface("stage", "Stage") }],
    granted: [{ username: "operator", surface: "stage", widgets: ["meter"] }],
  });
  await page.getByRole("button", { name: "Edit operator" }).click();
  const group = page.getByRole("group", { name: "Stage", exact: true });
  const whole = group.getByRole("checkbox", { name: "Stage", exact: true });
  assert.ok(await whole.evaluate(input => input.indeterminate));
  await whole.check();
  await page.getByRole("button", { name: "Save account" }).click();
  await page.locator("#user-form").waitFor({ state: "hidden" });
  assert.deepEqual(grantWrites, []);
  assert.equal(changes[0].recipient_revision, operatorRevision);
  assert.equal(changes[0].assignments, 'stage:' + "a".repeat(64) + ':meter:master,meter');
});

test("the password and grant edits use their corresponding recipient revisions", async t => {
  const { page, changes, grantWrites } = await openAdmin(t, {
    published: [{ id: "stage", area: "stage", revision: "a".repeat(64), surface: surface("stage", "Stage") }],
  });
  await page.getByRole("button", { name: "Edit operator" }).click();
  const user = page.locator("#user-form");
  await user.getByLabel("New password").fill("changed-surface-password");
  await user.getByRole("checkbox", { name: "Stage", exact: true }).check();
  await user.getByRole("button", { name: "Save account" }).click();
  await user.waitFor({ state: "hidden" });
  assert.equal(changes[0].recipient_revision, operatorRevision);
  assert.equal(changes.length, 1);
  assert.ok(changes[0].assignments);
  assert.deepEqual(grantWrites, []);
});

test("refreshing after an account is replaced discards its stale grant draft", async t => {
  const { page, users, granted } = await openAdmin(t, {
    published: [{ id: "stage", area: "stage", revision: "a".repeat(64), surface: surface("stage", "Stage") }],
  });
  const edit = page.getByRole("button", { name: "Edit operator" });
  await edit.click();
  const user = page.locator("#user-form");
  await user.getByRole("checkbox", { name: "Stage", exact: true }).check();
  users.find(user => user.username === "operator").recipient_revision = newRecipientRevision;
  await user.getByRole("button", { name: "Save account" }).click();
  await page.getByRole("status").getByText(/Reload to review/).waitFor();
  assert.deepEqual(granted, []);
  await page.getByRole("button", { name: "Refresh" }).click();
  await user.waitFor({ state: "hidden" });
  await edit.click();
  assert.equal(await user.getByRole("checkbox", { name: "Stage", exact: true }).isChecked(), false);
});

test("deleting an opened surface account cannot remove a replacement with the same username", async t => {
  const { page, users } = await openAdmin(t);
  await page.getByRole("button", { name: "Edit operator" }).click();
  users.find(user => user.username === "operator").recipient_revision = newRecipientRevision;
  page.once("dialog", dialog => dialog.accept());
  const removal = page.waitForResponse(response => response.url().endsWith("/account/users") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Delete operator" }).click();
  assert.equal((await removal).status(), 409);
  assert.ok(users.some(user => user.username === "operator"));
});

async function launchSharing(page, draft) {
  await page.evaluate(async draft => {
    const { openSurfaceSharing } = await import("./accounts-surfaces.js");
    const { compileSurface } = await import("./surface-layout.js");
    const account = async (op, body) => {
      const response = await fetch("./cgi-bin/dsp/v1/account/" + op,
        body === undefined ? {} : { method: "POST", body: new URLSearchParams(body) });
      const data = await response.json();
      if (!response.ok) throw Object.assign(new Error(data.error), { httpStatus: response.status });
      return data;
    };
    window.shareResult = openSurfaceSharing(compileSurface(draft), account, "rack");
  }, draft);
  const dialog = page.getByRole("dialog");
  await dialog.waitFor();
  return dialog;
}

test("sharing an edited surface submits one conditional publication for several accounts", async t => {
  const old = surface("stage", "Stage");
  old.widgets.push({ id: "retired", type: "meter", channel: "Out1", label: "Old" });
  const draft = surface("stage", "Stage");
  draft.widgets.push({ id: "new-meter", type: "meter", channel: "Out1", label: "Level" });
  const { page, errors } = await openAdmin(t, {
    published: [{ id: "stage", area: "stage", revision: "b".repeat(64), surface: old }],
    staff: ["monitor", "helper"],
    granted: [{ username: "operator", surface: "stage", widgets: ["master", "retired"] },
      { username: "monitor", surface: "stage", widgets: ["meter"] }],
    otherAreas: [{ id: "wrong-channel", device: "rack", name: "Monitor", channels: "Out2" },
      { id: "other-rack", device: "rack2", name: "Other rack", channels: "*" },
      { id: "backup", device: "rack", name: "Backup stage", channels: "*", scope_revision: "d".repeat(64) }],
  });
  const writes = [];
  let reject = true;
  await page.route("**/account/surfaces", async route => {
    if (route.request().method() === "GET") return route.fallback();
    writes.push(Object.fromEntries(new URLSearchParams(route.request().postData())));
    if (reject) {
      reject = false;
      return route.fulfill({ status: 409, json: { error: "Conflict" } });
    }
    await route.fulfill({ json: { ok: true } });
  });

  const modal = await launchSharing(page, draft);
  const area = modal.getByLabel("Area", { exact: true });
  await area.waitFor();
  assert.deepEqual(await area.locator("option").evaluateAll(options => options.map(option => option.value).filter(Boolean)), ["stage", "backup"]);
  assert.equal(await area.inputValue(), "stage");
  await area.selectOption("backup");
  assert.equal(await modal.getByRole("checkbox", { name: "dsp", exact: true }).count(), 0);
  const operator = modal.getByRole("group", { name: "operator", exact: true });
  const helper = modal.getByRole("group", { name: "helper", exact: true });
  assert.ok(await operator.getByRole("checkbox", { name: "operator", exact: true }).evaluate(input => input.indeterminate));
  assert.equal(await operator.locator("details").getAttribute("open"), null);
  await operator.locator("summary").click();
  assert.ok(await operator.getByRole("checkbox", { name: "Master", exact: true }).isChecked());
  assert.equal(await operator.getByRole("checkbox", { name: "Level new-meter", exact: true }).isChecked(), false);
  await operator.getByRole("checkbox", { name: "Level meter", exact: true }).check();
  await helper.getByRole("checkbox", { name: "helper", exact: true }).check();
  const save = modal.getByRole("button", { name: "Share surface", exact: true });
  await save.click();
  await modal.getByRole("status").getByText(/changed|update/i).waitFor();
  assert.ok(await helper.getByRole("checkbox", { name: "helper", exact: true }).isChecked());
  await save.click();
  assert.equal(await page.evaluate(() => window.shareResult), true);
  assert.equal(await modal.count(), 0);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1], writes[0]);
  const { json, ...posted } = writes[1];
  assert.deepEqual(JSON.parse(json).widgets.map(w => w.id), ["master", "meter", "new-meter"]);
  assert.deepEqual(posted, { action: "share", area: "backup", scope_revision: "d".repeat(64), id: "stage", revision: "b".repeat(64),
    policy: "master,gain,Out1,-60,12",
    grants: `operator:${operatorRevision}:master,retired:master,meter\nhelper:${"3".repeat(64)}::master,meter,new-meter` });
  await launchSharing(page, draft);
  await page.keyboard.press("Escape");
  assert.equal(await page.evaluate(() => window.shareResult), false);
  assert.equal(writes.length, 2);
  assert.deepEqual(errors, []);
});

test("cancelling while the sharing catalog loads leaves the editor open", async t => {
  const { page, errors } = await openAdmin(t);
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  await page.route("**/account/surfaces", async route => {
    await delayed;
    await route.fallback();
  });
  const result = await page.evaluate(async draft => {
    const { openSurfaceSharing } = await import("./accounts-surfaces.js");
    const { compileSurface } = await import("./surface-layout.js");
    const account = async op => (await fetch("./cgi-bin/dsp/v1/account/" + op)).json();
    const editor = document.createElement("dialog");
    editor.setAttribute("aria-label", "Example editor");
    document.body.append(editor);
    editor.showModal();
    window.shareResult = openSurfaceSharing(compileSurface(draft), account, "rack");
    return document.querySelectorAll("dialog:modal").length;
  }, surface("stage", "Stage"));
  try {
    assert.equal(result, 2);
    await page.keyboard.press("Escape");
    assert.equal(await page.evaluate(() => window.shareResult), false);
  } finally {
    release();
  }
  await page.waitForLoadState("networkidle");
  assert.equal(await page.getByRole("dialog").count(), 1);
  assert.ok(await page.getByRole("dialog", { name: "Example editor" }).isVisible());
  assert.deepEqual(errors, []);
});

test("importing a changed layout with a published ID identifies the version available for assignment", async t => {
  const saved = surface("stage", "Stage");
  const { page, granted } = await openAdmin(t, { published: [{ id: "stage", area: "stage", surface: saved }] });
  await page.getByRole("button", { name: "Edit operator" }).click();
  const user = page.locator("#user-form");
  await user.locator('input[type="file"]').setInputFiles({ name: "stage.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ ...saved, name: "Stage v2" })) });
  await user.getByText("This ID is already published. Update the layout under Published control surfaces before assigning the new version.").waitFor();
  assert.equal(await user.getByRole("checkbox", { name: "Stage", exact: true }).isChecked(), false);
  assert.deepEqual(granted, []);
});

test("publishing a second local layout still works after an administrator edits its former automatic area", async t => {
  const { page } = await openAdmin(t);
  const scopes = await page.evaluate(async layout => {
    const { encodeAssignments } = await import("./accounts-surfaces.js");
    const { compileSurface } = await import("./surface-layout.js");
    const areas = [];
    async function account(endpoint, body) {
      if (endpoint === "areas" && !body) return { areas };
      if (endpoint === "areas") areas.push({ ...body, scope_revision: "a".repeat(64) });
    }
    const change = { id: layout.id, revision: "new", previous: [], compiled: compileSurface(layout), widgets: ["master"], device: "rack" };
    await encodeAssignments(account, [change]);
    areas[0].channels = "Out2";
    await encodeAssignments(account, [change]);
    await encodeAssignments(account, [change]);
    return areas.map(row => row.channels);
  }, surface("stage", "Stage"));
  assert.deepEqual(scopes, ["Out2", "Out1"]);
});
