import test from "node:test";
import assert from "node:assert/strict";
import { createLevelLeds, displayedMeterLevel } from "../web/level-leds.js";
import { createMeterIndicators } from "../web/meter-indicators.js";

function fixture() {
  const doc = { createElement: () => ({
    ownerDocument: doc, children: [], dataset: {},
    append(...children) { this.children.push(...children); },
    setAttribute(name, value) { this[name] = value; },
  }) };
  const row = doc.createElement("div");
  const leds = createLevelLeds(row, ["InA", "InB"], ["Out1"]);
  const lamp = row.children[0].children.find(node => node.dataset.channel === "InA");
  return { leds, lamp, marker: row.children[2] };
}

test("only reported clips update the remembered channels and sample time", () => {
  const { leds, marker } = fixture();
  const at = new Date(2026, 10, 29, 14, 32, 8);
  const levels = new Map([["Out1", { clip: true }], ["InA", { clip: true }], ["InB", { level_db: 3, clip: null }]]);
  leds.setFirmware("FIR408");
  assert.equal(marker.hidden, true);
  leds.rememberClips(levels, at);
  assert.match(marker.textContent, /Last clip · InA \+1 · 14:32:08/);
  assert.match(marker.title, /InA, Out1/);
  const saved = marker.textContent;
  leds.setCurrent(false);
  leds.setFirmware("FIR408");
  leds.rememberClips(new Map([["InA", { level_db: 4, clip: false }]]), new Date());
  assert.equal(marker.textContent, saved);
  levels.get("InA").clip = false;
  leds.rememberClips(levels, new Date(2026, 10, 29, 14, 33, 2));
  assert.equal(marker.textContent, "Last clip · Out1 · 14:33:02");
  leds.setFirmware("DSP408");
  assert.equal(marker.hidden, true);
});

test("zero is green, positive values are orange and reported clip takes precedence", () => {
  const { leds, lamp } = fixture();
  assert.equal(lamp.dataset.state, "unknown");
  leds.setCurrent(true);
  for (const [db, clip, expected] of [[-60, false, "normal"], [0, false, "normal"],
    [0.1, null, "over"], [0, true, "clip"], [null, true, "clip"], [null, false, "unknown"]]) {
    leds.update("InA", db, clip);
    assert.equal(lamp.dataset.state, expected);
    assert.match(lamp["aria-label"], /Input A/i);
  }
});

test("old samples stay neutral until a current reading is available", () => {
  const { leds, lamp } = fixture();
  leds.update("InA", 4, true);
  assert.equal(lamp.dataset.state, "unknown");
  leds.setCurrent(true);
  assert.equal(lamp.dataset.state, "clip");
  leds.setCurrent(false);
  assert.equal(lamp.dataset.state, "unknown");
  leds.update("InA", -1, false);
  assert.equal(lamp.dataset.state, "unknown");
  leds.setCurrent(true);
  assert.equal(lamp.dataset.state, "normal");
});

test("a newer manual sample extends its indication and then goes neutral", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { leds, lamp } = fixture();
  leds.update("InA", 0.2, false);
  leds.setCurrent(true, 2000);
  t.mock.timers.tick(1500);
  leds.setCurrent(true, 2000);
  t.mock.timers.tick(500);
  assert.equal(lamp.dataset.state, "over");
  t.mock.timers.tick(1500);
  assert.equal(lamp.dataset.state, "unknown");
});

test("clip hold expires into the level color even while the limiter stays on", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const { leds, lamp } = fixture();
  const clip = { dataset: {} };
  const limiter = { dataset: {} };
  const group = { querySelector: (name) => name === ".clip" ? clip : limiter };
  const sample = createMeterIndicators(group, 2000, (held) => leds.update("InA", 0.05, held));
  leds.setCurrent(true);
  sample({ clip: true, limiter_active: true });
  now = 600;
  sample({ clip: false, limiter_active: true });
  assert.equal(lamp.dataset.state, "clip");
  t.mock.timers.tick(1400);
  assert.equal(lamp.dataset.state, "over");
  assert.equal(limiter.hidden, false);
});
test("FIR408 editor levels, including unavailable readings, take precedence over legacy levels", () => {
  assert.equal(displayedMeterLevel({ level_db: 37.01, editor_level_db: -2.98 }), -2.98);
  assert.equal(displayedMeterLevel({ level_db: -60, editor_level_db: -106.14 }), -106.14);
  assert.equal(displayedMeterLevel({ level_db: -60, editor_level_db: null }), null);
  assert.equal(displayedMeterLevel({ level_db: -14.75 }), -14.75);
});
