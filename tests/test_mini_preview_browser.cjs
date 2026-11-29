// Optional browser check: run with playwright-core and CHROMIUM_PATH configured.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { createInterface } = require("node:readline");
const { chromium } = require("playwright-core");
const test = require("node:test");

for (const lang of ["en", "de"]) {
  for (const model of ["mini", "mini-pro"]) {
    test(model + " presets in " + lang, async (context) => {
      const server = spawn("python3", ["tests/run_mini_preview.py", "--port", "0"], { stdio: ["ignore", "pipe", "inherit"] });
      context.after(async () => {
        server.kill("SIGTERM");
        if (server.exitCode === null && server.signalCode === null) await once(server, "exit");
      });
      const lines = createInterface({ input: server.stdout });
      const [line] = await once(lines, "line");
      lines.close();
      const base = line.match(/http:\/\/[^/]+/)[0] + "/" + model + "/";
      const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, headless: true });
      context.after(() => browser.close());
      const page = await browser.newPage({ viewport: lang === "de" ? { width: 390, height: 844 } : { width: 844, height: 390 } });
      page.setDefaultTimeout(6000);
      const errors = [], writes = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      page.on("request", (r) => { if (r.method() !== "GET") writes.push(new URL(r.url()).pathname); });
      const clickConfirm = async (button, message, accept = true) => {
        const dialog = page.waitForEvent("dialog");
        const click = button.click();
        const prompt = await dialog;
        const text = prompt.message();
        if (accept) await prompt.accept(); else await prompt.dismiss();
        await click;
        assert.match(text, message);
      };
      const topic = page.locator("#mini-topic");
      const slot = page.locator("#mini-preset-slot");
      const name = page.locator("#mini-preset-name");
      const save = page.getByRole("button", { name: lang === "de" ? "Preset speichern" : "Save preset" });
      const load = page.getByRole("button", { name: lang === "de" ? "Preset laden" : "Load preset" });
      const success = page.locator("#mini-values [data-state=success]");
      const summary = page.locator("#mini-values > div > p").first();
      await page.goto(base + "?lang=" + lang);
      await page.locator("#mini-open:visible").waitFor();
      assert.equal(await page.locator("#mini-sim-model").inputValue(), model);
      assert.match(await page.locator(".brand .preview").innerText(), /simulator/i);
      await page.locator("#mini-open").click();
      await slot.waitFor();
      assert.match(await page.locator("#mini-title").innerText(), /simulator/i);
      assert.match(await summary.innerText(), /U07.*Unsaved Live/);
      assert.equal(await slot.locator("option").count(), 31);
      await slot.selectOption("U02");
      assert.ok(await load.isDisabled());
      assert.ok(await save.isEnabled());
      await slot.selectOption("F00");
      assert.ok(await save.isDisabled());
      await slot.selectOption("U30");
      await clickConfirm(load, /U30.*Syn U30 recall/);
      await success.filter({ hasText: "U30" }).waitFor();
      await topic.selectOption("channels");
      await page.locator("#mini-values td").filter({ hasText: "InA U30" }).waitFor();
      await topic.selectOption("presets");
      await slot.selectOption("U02");
      await name.fill("漢");
      assert.ok(await save.isDisabled());
      await name.fill("Bühne");
      await save.click();
      await success.filter({ hasText: "U02" }).waitFor();
      assert.match(await summary.innerText(), /U02.*Bühne/);
      await page.locator("#mini-close").click();
      await page.locator("#mini-open").click();
      await slot.waitFor();
      assert.equal(await name.inputValue(), "Bühne");
      assert.match(await slot.locator("option:checked").textContent(), /U02.*Bühne/);
      await name.fill("Bühne 2");
      await clickConfirm(save, /U02.*[“„]Bühne[”“].*Bühne 2/);
      await success.filter({ hasText: "U02" }).waitFor();
      assert.match(await summary.innerText(), /U02.*Bühne 2/);
      await slot.selectOption("U01");
      await name.fill("Changed");
      await clickConfirm(save, /U01.*Syn U01 recall.*Changed/, false);
      assert.match(await summary.innerText(), /U02.*Bühne 2/);
      await clickConfirm(save, /U01.*Syn U01 recall.*Changed/);
      await success.filter({ hasText: "U01" }).waitFor();
      const row = page.locator("#mini-values tbody tr").first();
      assert.match(await row.innerText(), /U01[\s\S]*Changed/);
      await slot.selectOption("F00");
      await clickConfirm(load, /F00/);
      await success.filter({ hasText: "F00" }).waitFor();
      assert.match(await summary.innerText(), /F00.*Default Preset/);
      await topic.selectOption("channels");
      await page.locator("#mini-values tbody tr").first().waitFor();
      assert.equal((await page.locator("#mini-values td").first().innerText()).trim(), "InA");
      await topic.selectOption("presets");
      await slot.selectOption("U01");
      await clickConfirm(load, /Changed/);
      await success.filter({ hasText: "U01" }).waitFor();
      await topic.selectOption("channels");
      await page.locator("#mini-values td").filter({ hasText: "InA U30" }).waitFor();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert.deepEqual(writes, ["recall", "store", "store", "store", "recall", "recall"].map((op) => "/" + model + "/simulation/" + op));

      await topic.selectOption("presets");
      await slot.selectOption("U02");
      await page.route("**/cgi-bin/dsp/v1/channel-status", async (route) => {
        const response = await route.fetch();
        await route.fulfill({ json: { ...await response.json(), preset_name: "Unverified" } });
      });
      await clickConfirm(load, /U02/);
      await page.locator("#mini-values [data-state=error]").waitFor();
      assert.ok(await load.isDisabled());
      assert.ok(await save.isDisabled());
      await page.unroute("**/cgi-bin/dsp/v1/channel-status");
      await page.locator("#read-mini-settings").click();
      await slot.waitFor();
      assert.equal(await slot.inputValue(), "U02");
      await page.locator("#mini-close").click();
      const other = model === "mini" ? "mini-pro" : "mini";
      await page.locator("#mini-sim-model").selectOption(other);
      await page.waitForURL("**/" + other + "/**");
      await page.locator("#mini-open").click();
      await slot.waitFor();
      assert.match(await summary.innerText(), /U07.*Unsaved Live/);
      assert.equal(await page.locator("html").getAttribute("lang"), lang);

      // The exact same reads without the simulator marker must render the physical read-only view.
      await page.route(base, async (route) => {
        const response = await route.fetch();
        await route.fulfill({ response, body: (await response.text()).replace('data-mini-simulation="true"', "") });
      });
      await page.goto(base);
      await page.locator("#mini-open").click();
      await topic.selectOption("presets");
      await page.locator("#mini-values tbody tr").first().waitFor();
      assert.equal(await page.locator("#mini-values tbody tr").count(), 30);
      assert.equal(await page.locator("#mini-values button").count(), 0);
      assert.ok(await page.locator("#mini-sim-model").isHidden());
      assert.deepEqual(errors, []);
    });
  }
}
