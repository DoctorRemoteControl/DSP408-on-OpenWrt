import assert from "node:assert/strict";
import { test } from "node:test";
import { eqResponse } from "../web/settings-eq-curve.js";

const peakingBand = { frequency_hz: 1000, q: 1, gain_db: 6, type: "peak", bypass: false };
const band = (type, overrides = {}) => ({ ...peakingBand, type, ...overrides });
const db = (value, expected) => assert.ok(Math.abs(value - expected) < 0.0001, `${value} ≠ ${expected}`);

test("combines active bands and shows the selected response separately", () => {
  const [total, selected] = eqResponse([
    peakingBand, band("peak", { gain_db: -3 }), band("peak", { gain_db: 12, bypass: true }),
  ], 1000, 1);
  db(total, 3);
  db(selected, -3);
  assert.deepEqual(eqResponse([band("allpass1"), band("allpass2")], 1000, 1), [0, 0]);
  assert.deepEqual(eqResponse([band("peak", { bypass: true })], 1000, 0), [0, 0]);
});

test("models cutoffs and shelf midpoints at the band frequencies", () => {
  for (const type of ["lp6", "hp6"]) db(eqResponse([band(type)], 1000, 0)[0], -3.0103);
  for (const type of ["lp12", "hp12"]) {
    db(eqResponse([band(type, { q: Math.SQRT1_2 })], 1000, 0)[0], -3.0103);
  }
  for (const type of ["low-shelf", "high-shelf"]) db(eqResponse([band(type)], 1000, 0)[0], 3);
  assert.ok(eqResponse([band("lp12")], 20000, 0)[0] < -45);
  assert.ok(eqResponse([band("hp12")], 20, 0)[0] < -60);
  assert.ok(eqResponse([band("low-shelf")], 20, 0)[0] > 5.9);
  assert.ok(eqResponse([band("high-shelf")], 20000, 0)[0] > 5.9);
});

test("the bypassed band's preview shows its filter shape without changing the total EQ", () => {
  const bands = [band("peak", { gain_db: -3 }), band("peak", { gain_db: 9, bypass: true })];
  const [total, preview] = eqResponse(bands, 1000, 1, "magnitude", true);
  db(total, -3);
  db(preview, 9);
  assert(eqResponse(bands, 200, 1, "magnitude", true)[1] < 1);
  const [totalPhase, bandPhase] = eqResponse([band("allpass1", { bypass: true })], 1000, 0, "phase", true);
  db(totalPhase, 0);
  db(bandPhase, -90);
});

test("models phase in degrees at filter cutoffs", () => {
  for (const [type, phase] of [
    ["lp6", -45], ["hp6", 45], ["lp12", -90], ["hp12", 90],
    ["allpass1", -90], ["allpass2", -180], ["peak", 0],
  ]) {
    const [total, selected] = eqResponse([band(type)], 1000, 0, "phase");
    db(total, phase);
    db(selected, phase);
  }
});

test("adds phase without wrapping and ignores bypassed filters", () => {
  const [total, selected] = eqResponse([
    band("allpass1"), band("allpass2"), band("hp12", { bypass: true }),
  ], 1000, 1, "phase");
  db(total, -270);
  db(selected, -180);
  assert.ok(eqResponse([band("allpass2")], 8000, 0, "phase")[0] < -340);
  db(eqResponse([band("low-shelf"), band("low-shelf", { gain_db: -6 })], 700, 0, "phase")[0], 0);
  db(eqResponse([band("high-shelf"), band("high-shelf", { gain_db: -6 })], 1400, 0, "phase")[0], 0);
});
