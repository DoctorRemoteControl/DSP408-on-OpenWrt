// Run after 'make' with playwright-core and CHROMIUM_PATH available.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { once } = require("node:events");
const path = require("node:path");
const { createInterface } = require("node:readline");
const test = require("node:test");
const tls = require("node:tls");
const { setTimeout: delay } = require("node:timers/promises");
const { chromium } = require("playwright-core");

test("native account sessions route all five roles and enforce Anna's selected outputs and −6 dB ceiling", async t => {
  const server = spawn("python3", [path.join(__dirname, "account_browser_fixture.py"), "--prime-old-panel"],
    { stdio: ["pipe", "pipe", "inherit"] });
  const exit = once(server, "exit");
  t.after(async () => { server.stdin.end(); await exit; });
  const lines = createInterface({ input: server.stdout });
  const [origin] = await Promise.race([once(lines, "line"), exit.then(() => { throw Error("Account fixture exited"); })]);
  lines.close();

  // Trust only this fixture's temporary certificate so Chromium uses its normal cache.
  const { hostname, port } = new URL(origin);
  const socket = tls.connect({ host: hostname, port, rejectUnauthorized: false });
  t.after(() => socket.destroy());
  await once(socket, "secureConnect");
  const spki = socket.getPeerX509Certificate().publicKey.export({ type: "spki", format: "der" });
  socket.end();
  const pin = createHash("sha256").update(spki).digest("base64");
  const chrome = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH,
    args: ["--ignore-certificate-errors-spki-list=" + pin] });
  t.after(() => chrome.close());
  const page = await chrome.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(7500);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const password = "browser-fixture-password";

  async function login(username, landing, lang = "en", entry = "/") {
    await page.goto(origin + entry + "?lang=" + lang);
    const form = page.locator("#login");
    await form.getByLabel(lang === "de" ? "Benutzername" : "Username", { exact: true }).fill(username);
    await form.getByLabel(lang === "de" ? "Passwort" : "Password", { exact: true }).fill(password);
    await form.getByRole("button", { name: lang === "de" ? "Anmelden" : "Sign in" }).click();
    await page.waitForURL(url => url.pathname === landing && url.searchParams.get("lang") === lang);
    if (landing === "/devices.html") {
      assert.equal(new URL(page.url()).searchParams.get("account"), "1");
      await page.locator("#navigation-menu").click();
    }
  }

  async function logout(username, lang = "en") {
    await page.getByRole("button", { name: username + " · " + (lang === "de" ? "Abmelden" : "Sign out"), exact: true }).click();
    await page.locator("#login input[name=username]:enabled").waitFor();
    assert.equal((await api("account/session")).status, 401);
  }

  async function api(endpoint, form) {
    return page.evaluate(async ({ endpoint, form }) => {
      const method = form ? "POST" : "GET";
      const r = await fetch("/cgi-bin/dsp/v1/" + endpoint, { method,
        headers: { "X-HTTP-Method-Override": method }, body: form ? new URLSearchParams(form) : undefined });
      return { status: r.status, data: await r.json() };
    }, { endpoint, form });
  }
  async function seed(resource, fields) {
    const response = await api("account/" + resource, { action: "save", ...fields });
    assert.equal(response.status, 200, JSON.stringify(response.data));
  }

  const oldPanel = origin + "/devices.html?account=1&lang=en";
  // The fixture serves the previous document only once. The second navigation
  // must still find it in the browser's HTTP cache before we test the update.
  for (let visit = 0; visit < 2; visit++) {
    await page.goto(origin + "/");
    await page.evaluate(url => { location.assign(url); }, oldPanel);
    await page.waitForURL(oldPanel);
    assert.equal(await page.title(), "Previous control panel");
  }
  await login("admin", "/accounts.html", "de", "/accounts.html");
  await page.locator("#accounts-admin:visible").waitFor();
  const legacy = await page.goto(origin + "/login.html?view=menu&lang=de");
  assert.equal(legacy.request().redirectedFrom()?.url(), origin + "/login.html?view=menu&lang=de");
  await page.locator("#accounts-admin:visible").waitFor();
  await logout("admin", "de");
  await login("admin", "/devices.html");
  await page.getByRole("button", { name: "Users", exact: true }).click();
  await page.waitForURL(url => url.pathname === "/accounts.html");
  await page.locator("#accounts-admin:visible").waitFor();
  const uiVersion = new URL(page.url()).searchParams.get("v");
  assert.match(uiVersion ?? "", /^[0-9a-f]{12}$/);
  const back = page.getByRole("link", { name: "Control panel", exact: true });
  const target = new URL(await back.getAttribute("href"));
  assert.equal(target.searchParams.get("v"), uiVersion);
  assert.equal(target.searchParams.get("lang"), "en");
  assert.equal(target.searchParams.get("account"), "1");
  await page.setViewportSize({ width: 1280, height: 900 });
  await back.click();
  await page.locator("#sidebar-slot #nav-inputs:visible").waitFor();
  await page.locator("#sidebar-slot #nav-users").click();
  await back.click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("#navigation-menu").click();
  await page.locator("#navigation-drawer #nav-users").click();
  const catalog = page.locator("#areas-admin");
  await catalog.locator("summary").click();
  await catalog.getByRole("button", { name: "New area", exact: true }).click();
  const area = page.locator("#area-form");
  await area.getByLabel("Area ID", { exact: true }).fill("booth");
  await area.getByLabel("Name", { exact: true }).fill("Main rack");
  await area.getByRole("combobox", { name: /^Device\b/ }).selectOption("default");
  await area.getByLabel("Allowed channels", { exact: true }).fill("*");
  await area.getByRole("button", { name: "Save area", exact: true }).click();
  await area.waitFor({ state: "hidden" });
  for (const [username, role, area] of [["Pat", "tech", "booth"], ["Alex", "read", "booth"], ["Sam", "surface", ""], ["Lee", "surface", ""]]) {
    await seed("users", { username, role, area, password, enabled: "1" });
  }

  const panel = { version: 1, id: "booth-level", name: "Booth signal", columns: 1,
    profile: { version: 1, name: "Signal", nodes: [], bindings: [] }, scenes: [],
    widgets: [{ id: "signal", type: "meter", label: "Booth level", channel: "Out8" }] };
  await page.setViewportSize({ width: 1280, height: 900 });
  await back.click();
  await page.locator("#input-tabs [data-channel-tab]").first().waitFor({ state: "attached" });
  await page.locator("#nav-surfaces").click();
  const library = page.locator(".surface-library:visible");
  await library.locator('input[type="file"]').setInputFiles({
    name: "booth.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(panel)),
  });
  await library.getByRole("button", { name: "Edit", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "UI editor" });
  await editor.getByRole("button", { name: "Share", exact: true }).click();
  const sharing = page.locator("dialog:modal").last();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await sharing.evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth + 1));
  await sharing.getByRole("combobox").selectOption("booth");
  for (const username of ["Sam", "Lee"])
    await sharing.getByRole("checkbox", { name: username, exact: true }).check();
  await sharing.getByRole("button", { name: "Share surface", exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll("dialog:modal").length === 1);
  assert.deepEqual((await api("account/surface-grants")).data.grants.map(g => [g.username, g.widgets]).sort(),
    [["Lee", ["signal"]], ["Sam", ["signal"]]]);
  await editor.getByRole("button", { name: "Close UI editor" }).click();
  await page.locator("#navigation-menu").click();
  await page.locator("#nav-users").click();
  await page.getByRole("button", { name: "New account", exact: true }).click();
  const user = page.locator("#user-form");
  await user.getByLabel("Username", { exact: true }).fill("Anna");
  await user.getByLabel("Password", { exact: true }).fill(password);
  await user.getByLabel("Permissions", { exact: true }).selectOption("volume");
  await user.getByRole("button", { name: "New area", exact: true }).click();
  assert.equal(await area.getByLabel("Area ID", { exact: true }).isVisible(), false);
  assert.equal(await area.getByRole("combobox", { name: /^Device\b/ }).isVisible(), false);
  await area.getByLabel("Name", { exact: true }).fill("Booth");
  await area.getByRole("checkbox", { name: "Out8", exact: true }).check();
  await area.getByLabel("Minimum volume (dB)").fill("-30");
  await area.getByLabel("Maximum volume (dB)").fill("-6");
  // A second administrator creates the next candidate after this page loaded its area list.
  await seed("areas", { id: "booth-2", name: "Another booth", device: "default",
    channels: "Out7", min_gain: "-60", max_gain: "-12" });
  const creates = [];
  const recordCreate = response => {
    const request = response.request();
    if (new URL(request.url()).pathname.endsWith("/account/areas") && request.method() === "POST") {
      const form = new URLSearchParams(request.postData());
      creates.push([form.get("action"), form.get("id"), response.status()]);
    }
  };
  page.on("response", recordCreate);
  await area.getByRole("button", { name: "Save area", exact: true }).click();
  await page.waitForFunction(() => document.querySelector("#user-area").value === "booth-3");
  page.off("response", recordCreate);
  assert.deepEqual(creates, [["create", "booth-2", 409], ["create", "booth-3", 200]]);
  assert.equal(await user.getByLabel("Username", { exact: true }).inputValue(), "Anna");
  await user.getByRole("button", { name: "Save account", exact: true }).click();
  const edit = page.getByRole("button", { name: "Edit Anna", exact: true });
  await edit.waitFor();
  await edit.click();
  assert.equal(await user.getByLabel("Permissions", { exact: true }).inputValue(), "volume");
  assert.equal(await user.getByLabel("Area", { exact: true }).inputValue(), "booth-3");
  const areas = (await api("account/areas")).data.areas;
  assert.deepEqual(areas.map(({ id, name, channels }) => [id, name, channels]).sort(),
    [["booth", "Main rack", "*"], ["booth-2", "Another booth", "Out7"], ["booth-3", "Booth", "Out8"]]);
  assert.equal(await user.locator("#user-outputs").innerText(), "Out8");
  assert.equal(await user.locator("#user-max").innerText(), "−6.0 dB");
  await logout("admin");

  await login("Anna", "/operator.html", "en", "/accounts.html");
  await page.locator("#operator-channels .channel-id").getByText("Out8", { exact: true }).waitFor();
  assert.deepEqual(await page.locator("#operator-channels .channel-id").allTextContents(), ["Out8"]);
  assert.match(await page.locator("#operator-limits").innerText(), /−30\.0 dB.*−6\.0 dB/);
  const session = (await api("account/session")).data;
  assert.equal(session.area.max_gain, -6);
  assert.equal((await api("account/users")).status, 403);
  // Await each real CGI response while the fixture's broker synchronizes.
  const deadline = Date.now() + 10000;
  let revision;
  do {
    const { status, data } = await api("devices/default/cached-status");
    if (status === 200 && data.state === "ready" && typeof data.settings_version === "string") {
      revision = data.settings_version;
      break;
    }
    await delay(150);
  } while (Date.now() < deadline);
  assert.match(revision ?? "", /^[1-9][0-9]{0,18}$/, "The broker must supply a ready settings revision");
  const gain = { channel: "Out8", value: "-5", settings_version: revision, readback: "1" };
  assert.equal((await api("devices/default/gain", gain)).status, 403);
  assert.equal((await api("devices/default/gain", { ...gain, channel: "Out7", value: "-6" })).status, 403);
  const permitted = await api("devices/default/gain", { ...gain, value: "-6" });
  assert.equal(permitted.status, 200, JSON.stringify(permitted.data));
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.locator("#operator-channels .channel-gain").getByText("−6.0 dB", { exact: true }).waitFor();
  assert.equal(await page.locator("#operator-channels .gain-up").getAttribute("aria-disabled"), "true");
  await logout("Anna");

  await login("Pat", "/devices.html", "de");
  assert.equal(await page.getByRole("button", { name: "Benutzer", exact: true }).count(), 0);
  assert.equal((await api("account/users")).status, 403);
  await page.locator("#input-tabs [data-channel-tab]").first().waitFor({ state: "attached" });
  await page.locator("#nav-surfaces").click();
  await page.locator('.surface-library:visible [data-edit-surface]').first().click();
  assert.equal(await page.locator("dialog:modal [data-surface-publish]:visible").count(), 0);
  await page.goto(origin + "/login.html?view=menu&lang=de");
  await page.waitForURL(url => url.pathname === "/devices.html" && url.searchParams.get("lang") === "de");
  await page.locator("#navigation-menu").click();
  await logout("Pat", "de");

  for (const name of ["Alex", "Sam"]) {
    await login(name, "/operator.html");
    assert.equal(await page.getByRole("button", { name: "Users", exact: true }).count(), 0);
    if (name === "Sam") {
      const surface = page.getByRole("region", { name: "Booth signal", exact: true }).locator('[data-surface-widget="signal"]');
      await surface.waitFor();
      assert.equal(await page.getByLabel("Surface", { exact: true }).isVisible(), false);
    }
    await logout(name);
  }
  assert.deepEqual(errors, []);
});
