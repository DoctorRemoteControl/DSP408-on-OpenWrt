// Optional browser regression. Requires playwright-core and CHROMIUM_PATH.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const test = require("node:test");
const { chromium } = require("playwright-core");

async function openEditor(browser, options) {
  const page = await browser.newPage(options);
  await page.route("http://eq.test/**", async route => {
    const filename = new URL(route.request().url()).pathname.slice(1);
    if (filename) {
      await route.fulfill({ body: await fs.readFile(path.join(__dirname, "../web", path.basename(filename))),
        contentType: filename.endsWith(".css") ? "text/css" : "text/javascript" });
      return;
    }
    await route.fulfill({ contentType: "text/html", body: `
      <meta name="viewport" content="width=device-width,initial-scale=1,interactive-widget=resizes-content">
      <link rel="stylesheet" href="style.css"><button id="open">EQ</button>
      <nav class="view-nav"><div class="level-leds" id="level-leds"></div></nav>
      <script type="module">
        import { openEqEditor } from "./settings-eq-editor.js";
        import { filterFields } from "./settings-channel.js";
        import { createLevelLeds } from "./level-leds.js";
        const ids = Array.from({length: 8}, (_, i) => "Out" + (i + 1));
        const leds = createLevelLeds(document.querySelector("#level-leds"), ["InA","InB","InC","InD"], ids);
        leds.rememberClips(new Map([["Out6", {clip: true}]]), new Date());
        const bands = Array.from({length: 9}, (_, index) => ({ frequency_hz: 40 * 2 ** index,
          q: 1, gain_db: index === 2 ? 9 : index === 5 ? -6 : 0, type: "peak", bypass: index === 2 }));
        document.querySelector("#open").onclick = () => openEqEditor(
          {channels: new Map(), queueTask: task => task()}, {
            channel: "Out1", count: bands.length, specs: filterFields, readBands: () => ({bands}),
            canEdit: () => true, isCurrent: () => true, onStatusUpdate: () => () => {},
          });
      </script>` });
  });
  await page.goto("http://eq.test/");
  await page.locator("#open").click();
  await page.locator(".eq-editor-layout").waitFor();
  return page;
}

test("landscape phone gives both PEQ pages the screen and preserves band drafts on rotation", async context => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  context.after(() => browser.close());
  const viewport = { width: 844, height: 390 };
  const page = await openEditor(browser, { viewport, hasTouch: true, isMobile: true });
  const dialog = page.locator(".eq-editor");
  const graph = dialog.locator("canvas");
  const bandButton = dialog.locator('[aria-controls="eq-band-page"]');
  const field = dialog.locator('input[type="number"]').first();
  const bounds = await graph.boundingBox();
  assert(bounds.width > viewport.width * .95);
  assert(bounds.height > viewport.height * .70);
  for (const width of [568, 667, 844, 915]) {
    await page.setViewportSize({width, height: 390});
    const close = await dialog.locator('[data-icon="close"]').boundingBox();
    const lamps = await dialog.locator(".led-bank").last().boundingBox();
    const switcher = await dialog.locator(".eq-page-switch").boundingBox();
    assert(close.x + close.width <= width, "Close stays in view at " + width);
    assert(lamps.x >= 0 && (lamps.x + lamps.width <= switcher.x || lamps.y >= switcher.y + switcher.height),
      "The LED banks and page switcher fit at " + width);
  }
  await page.setViewportSize(viewport);
  const points = await dialog.locator(".eq-point").count();
  await dialog.locator(".eq-phone-mode").selectOption("phase");
  assert.equal(await dialog.locator(".eq-point:visible").count(), 0);
  await dialog.locator(".eq-phone-mode").selectOption("bands");
  assert.equal(await dialog.locator(".eq-band-table tbody tr").count(), points);
  await dialog.locator(".eq-band-table tbody button").nth(2).click();
  await dialog.locator(".eq-phone-mode").selectOption("magnitude");
  assert.match(await dialog.locator(".eq-curve-legend").innerText(), /Band 3 · Bypass preview/);
  const heights = await graph.evaluate(canvas => {
    const pixels = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
    const green = [], amber = [];
    for (let i = 0; i < pixels.length; i += 4) {
      const y = Math.floor(i / 4 / canvas.width);
      if (pixels[i] === 163 && pixels[i + 1] === 255 && pixels[i + 2] === 98) green.push(y);
      if (pixels[i] === 255 && pixels[i + 1] === 210 && pixels[i + 2] === 142) amber.push(y);
    }
    return [green, amber].map(rows => Math.max(...rows) - Math.min(...rows));
  });
  assert(heights.every(height => height > 10), "Both the active cut and bypassed boost draw non-flat traces");
  await bandButton.click();
  assert.equal(await graph.isVisible(), false);
  assert.equal(await dialog.locator(".eq-band-list button").nth(2).getAttribute("aria-pressed"), "true");
  assert((await field.boundingBox()).height >= 50);
  await field.fill("725");
  await page.setViewportSize({width: 390, height: 844});
  await dialog.locator(".eq-view-switch").waitFor();
  assert.equal(await bandButton.isVisible(), false);
  assert.equal(await field.isVisible(), true);
  await page.setViewportSize(viewport);
  await bandButton.waitFor();
  assert.equal(await field.inputValue(), "725");
  assert.equal(await bandButton.getAttribute("aria-pressed"), "true");
});

test("a mouse-operated landscape window keeps both PEQ panels visible", async context => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  context.after(() => browser.close());
  const page = await openEditor(browser, {viewport: {width: 844, height: 390}});
  assert.equal(await page.locator(".eq-page-switch").isVisible(), false);
  assert.equal(await page.locator(".eq-editor-plot").isVisible(), true);
  assert.equal(await page.locator(".eq-editor-controls").isVisible(), true);
});
