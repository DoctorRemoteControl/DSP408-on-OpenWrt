import assert from "node:assert/strict";
import test from "node:test";
import { createMeterIndicators } from "../web/meter-indicators.js";

function indicators(holdMs) {
  const clip = { hidden: true, dataset: {} };
  const limiter = { hidden: true, dataset: {} };
  const group = { hidden: true, querySelector: (selector) => selector === ".clip" ? clip : limiter };
  return { clip, limiter, group, sample: createMeterIndicators(group, holdMs) };
}

test("clip hold expires independently while the limiter is still active", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const { clip, limiter, group, sample } = indicators(2000);
  sample({ clip: true, limiter_active: false });
  assert.equal(clip.hidden, false);
  assert.equal(limiter.hidden, true);
  now += 650;
  t.mock.timers.tick(650);
  sample({ clip: false, limiter_active: true });
  assert.equal(clip.dataset.active, "false");
  assert.equal(clip.hidden, false);
  t.mock.timers.tick(1349);
  assert.equal(clip.hidden, false);
  t.mock.timers.tick(1);
  assert.equal(clip.hidden, true);
  assert.equal(limiter.hidden, false);
  assert.equal(group.hidden, false);
  now += 1350;
  sample({ clip: false, limiter_active: null });
  assert.equal(group.hidden, true);
});

test("manual readings and unavailable indicators clear on the next sample", () => {
  for (const [duration, next] of [[0, false], [2000, null]]) {
    const { clip, limiter, group, sample } = indicators(duration);
    sample({ clip: true, limiter_active: true });
    assert.equal(group.hidden, false);
    sample({ clip: next, limiter_active: next });
    assert.equal(clip.hidden, true);
    assert.equal(limiter.hidden, true);
    assert.equal(group.hidden, true);
  }
});

test("the classic LIMIT badge follows its combined indicator", () => {
  const { clip, limiter, group, sample } = indicators(0);
  sample({ clip: true, limiter_active: false, output_dynamics: { overview_indicator: true } });
  assert.equal(clip.hidden, false);
  assert.equal(limiter.hidden, false);
  assert.equal(limiter.textContent, "LIMIT");
  for (const value of [false, null]) {
    sample({ clip: false, limiter_active: true, output_dynamics: { overview_indicator: value } });
    assert.equal(group.hidden, true);
  }
});
