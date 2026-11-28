import assert from "node:assert/strict";
import test from "node:test";

test("German settings preserve DSP identifiers, option values and user-supplied names", async (context) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true, value: { language: "de-DE", languages: ["de-DE"] },
  });
  context.after(() => {
    if (previous) Object.defineProperty(globalThis, "navigator", previous);
    else delete globalThis.navigator;
  });
  const { filterFields } = await import("../web/settings-channel.js");
  const { crossoverFields, crossoverPasses } = await import("../web/settings-crossover.js");
  const { channelLabel, displayDecimal } = await import("../web/settings-fields.js");
  const { formatFirBackup } = await import("../web/settings-diagnostics.js");
  const { presetName } = await import("../web/settings-presets.js");

  assert.equal(crossoverFields[0].label, "Frequenz (Hz)");
  assert.equal(displayDecimal("139.40"), "139,40");
  assert.equal(displayDecimal("-0.0"), "-0,0");
  assert.equal(displayDecimal(1000), "1000");
  assert.deepEqual(crossoverPasses, [["hp", "Hochpass"], ["lp", "Tiefpass"]]);
  assert.deepEqual(crossoverFields[1].choices.find(([code]) => code === "lr24"),
    ["lr24", "Linkwitz-Riley · 24 dB/Okt."]);
  assert.deepEqual(filterFields[4].choices, [["off", "Aus"], ["on", "Ein"]]);
  assert.equal(presetName.label, "Neuer Preset-Name");
  assert.equal(channelLabel(new Map([["Out1", { name: "Read only" }]]), "Out1"), "Out1 · Read only");
  const fir = { firmware: "FIR408 V0113P", channel: "InA", name: "Output", coefficients: Array(512).fill(-0) };
  const backup = formatFirBackup(fir, fir.channel);
  assert.equal(JSON.parse(backup.json).name, "Output");
  assert.ok(backup.text.startsWith("-0.0\n"));
});
