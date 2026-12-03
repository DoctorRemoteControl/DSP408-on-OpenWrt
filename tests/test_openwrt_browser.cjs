const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { readFile } = require("node:fs/promises");
const path = require("node:path");
const test = require("node:test");
const { chromium } = require("playwright-core");

const web = path.resolve(__dirname, "../web");
const devicesPage = execFileSync("python3", ["-c", [
  "import sys",
  "from run_web_service import console_files",
  'sys.stdout.buffer.write(console_files(b"browser fixture", 8443)["www/devices.html"][0])',
].join("\n")], { cwd: __dirname });

async function serveConsole(route, file, url) {
  const isPage = file === "devices.html";
  if (/\.(?:js|css)$/.test(file)) assert.match(url.searchParams.get("v") ?? "", /^[0-9a-f]{12}$/);
  // Account assets are installed beside the shared console on the C50.
  const source = ["accounts.css", "accounts-surfaces.js"].includes(file) ? path.join(web, "accounts", file) : path.join(web, file);
  const body = isPage ? devicesPage : await readFile(source);
  await route.fulfill({ body, contentType: isPage ? "text/html" : file.endsWith(".css") ? "text/css" :
    file.endsWith(".svg") ? "image/svg+xml" : "text/javascript" });
}

test("OpenWrt opens USB preset controls from the multi-device overview and forwards checked writes", async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  page.on("dialog", dialog => dialog.accept());
  const tcp = { id: "default", label: "Rack amplifier", transport: "tcp", firmware: "DSP204 V0104" };
  const mini = { id: "mini", label: "Stage Mini", transport: "usb", firmware: "4x4MINI V010" };
  const rows = [{ slot: "U01", name: "Live", available: true }, { slot: "U02", name: "", available: false }];
  const presets = ["U01", "U02"];
  const writes = [];
  let active = "U01";
  await page.route("https://openwrt.test/**", async route => {
    const request = route.request();
    const url = new URL(request.url());
    const file = url.pathname.slice(1);
    const base = "cgi-bin/dsp/v1/devices";
    if (file === "cgi-bin/dsp/v1/account/session") return route.fulfill({ json: { username: "admin", role: "admin" } });
    if (file.startsWith(base)) {
      const [id, operation] = file.slice(base.length + 1).split("/");
      const device = id === mini.id ? mini : tcp;
      const { firmware } = device;
      const ids = ["InA", "InB", ...(id === mini.id ? ["InC", "InD"] : []), "Out1", "Out2", "Out3", "Out4"];
      const channels = ids.map(id => ({ id, name: id, gain_db: 0, muted: false, delay_ms: 0, phase: "normal",
        level_db: device === mini ? -25 : -12, clip: false, limiter_active: false }));
      const json = result => route.fulfill({ json: result });
      if (!id) return json({ devices: [tcp, mini].map(({ id, label, transport }) => ({ id, label, transport })) });
      if (!operation) return json({ write_enabled: true, read: { "presets-json": {}, "active-preset-slot": {}, "mini-links-json": {} },
        write: { "preset-recall": {}, "preset-store": {} } });
      if (operation === "capabilities") return json({ firmware,
        preset_write: true, preset_slots: ["F00", ...presets], write_channels: { "--set-gain": [], "--set-mute": [] } });
      if (operation === "status" || operation === "live-meters") return json({ firmware, channels, preset_name: rows.find(row => row.slot === active).name });
      if (operation === "presets-json") return json({ firmware, slots: rows, active_name: rows.find(row => row.slot === active).name });
      if (operation === "active-preset-slot") return json({ firmware, slot: active });
      const form = Object.fromEntries(new URLSearchParams(request.postData()));
      writes.push({ id, operation, form });
      active = form.value;
      if (operation === "preset-store") Object.assign(rows.find(row => row.slot === active), { name: form.arg1, available: true });
      return json({ ok: true });
    }
    return serveConsole(route, file, url);
  });
  await page.goto("https://openwrt.test/devices.html?account=1&lang=en");
  const overview = page.locator("#host-overview");
  for (const device of [tcp, mini]) await overview.locator(`[data-device-id="${device.id}"] meter`).first().waitFor();
  await overview.getByRole("button", { name: "Stage Mini" }).click();
  await page.locator("#connection").getByText("DSP connected", { exact: true }).waitFor();
  await page.locator("#active-device-trigger").getByText("Stage Mini", { exact: true }).waitFor();
  await page.locator("#open-presets").click();
  const panel = page.locator("#presets-panel");
  const load = panel.getByRole("button", { name: "Load preset" });
  const save = panel.getByRole("button", { name: "Save preset" });
  const select = panel.getByLabel("Select preset");
  await panel.locator('[data-slot="U01"]').waitFor();
  assert(await load.isEnabled());
  await select.selectOption("U02");
  assert(await load.isDisabled());
  await panel.getByLabel("New preset name").fill("Backup");
  assert(await save.isEnabled());
  await save.click();
  await panel.locator('[data-slot="U02"]').getByText("Backup").waitFor();
  await panel.locator('[data-slot="U02"][data-active="true"]').waitFor();
  await select.selectOption("U01");
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith("/mini/preset-recall") && response.ok()),
    load.click(),
  ]);
  await panel.locator('[data-slot="U01"][data-active="true"]').waitFor();
  assert.deepEqual(writes, [
    { id: "mini", operation: "preset-store", form: { value: "U02", arg1: "Backup", arg2: "", occupied: "0" } },
    { id: "mini", operation: "preset-recall", form: { value: "U01", arg1: "Live" } },
  ]);
  await page.setViewportSize({ width: 360, height: 740 });
  await page.locator("#navigation-menu").click();
  const drawer = page.locator("#navigation-drawer");
  await drawer.getByRole("button", { name: "admin · Sign out", exact: true }).waitFor();
  const users = drawer.getByRole("button", { name: "Users", exact: true });
  await page.route("https://openwrt.test/accounts.html?*", route => route.fulfill({ contentType: "text/html", body: "" }));
  await users.click();
  await page.waitForURL(url => url.pathname === "/accounts.html");
  assert.equal(new URL(page.url()).searchParams.get("lang"), "en");
});

test("administrator can manage users and sign out from the connection screen without a working DSP", async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  for (const devices of [[], [{ id: "default", label: "Rack", transport: "tcp" }]]) {
    await t.test(devices.length ? "unresponsive registered DSP" : "empty registry", async t => {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      t.after(() => page.close());
      page.setDefaultTimeout(4000);
      const origin = "https://openwrt.test";
      const entry = origin + "/devices.html?account=1&lang=en";
      let signedOut = false;
      await page.route(origin + "/**", async route => {
        const request = route.request();
        const url = new URL(request.url());
        const file = url.pathname.slice(1);
        if (file === "cgi-bin/dsp/v1/devices") return route.fulfill({ json: { devices } });
        if (file.startsWith("cgi-bin/dsp/v1/devices/")) return route.fulfill({ status: 503, json: { error: "DSP offline" } });
        if (file === "cgi-bin/dsp/v1/account/session") return route.fulfill({ json: { username: "Alex", role: "admin" } });
        if (file === "cgi-bin/dsp/v1/account/logout" && request.method() === "POST") {
          signedOut = true;
          return route.fulfill({ json: { ok: true } });
        }
        if (file === "accounts.html" || !file) return route.fulfill({ contentType: "text/html", body: "<title>Account fixture</title>" });
        return serveConsole(route, file, url);
      });
      const offline = async () => {
        await page.goto(entry);
        await page.locator("#host-connection #host-connect").waitFor();
        assert.equal(await page.locator("main").isVisible(), false);
      };
      await offline();
      const users = page.getByRole("button", { name: "Users", exact: true })
        .or(page.getByRole("link", { name: "Users", exact: true }));
      await users.click();
      await page.waitForURL(url => url.pathname === "/accounts.html" && url.searchParams.get("lang") === "en");
      await offline();
      await page.getByRole("button", { name: "Alex · Sign out", exact: true }).click();
      await page.waitForURL(url => url.pathname === "/" && url.searchParams.get("lang") === "en");
      assert.ok(signedOut);
    });
  }
});
