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
  const { formatFirBackup, testToneSineField, testToneSourceField } = await import("../web/settings-diagnostics.js");
  const { checkedTestTone, testToneValues, writableTestToneFirmware } = await import("../web/test-tone.js");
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
  assert.deepEqual(testToneSourceField.choices, [
    ["analog", "Analogeingang"], ["pink", "Rosa Rauschen"], ["white", "Weißes Rauschen"], ["sine", "Sinus"],
  ]);
  assert.deepEqual(testToneSineField.choices[2], ["2", "31,5 Hz"]);
  const tone = { firmware: "DSP204 V0104P", source: "pink", source_raw: 1, sine_selector_raw: 2, sine_frequency_hz: 31.5 };
  assert.equal(checkedTestTone(tone), tone);
  const classic = { ...tone, firmware: "DSP408 V0104P" };
  const ordinary = { ...tone, firmware: "DSP408 V0104" };
  assert.equal(checkedTestTone(classic), classic);
  assert.equal(checkedTestTone(ordinary), ordinary);
  assert.deepEqual(testToneValues(classic), ["Rosa Rauschen", "31,5 Hz"]);
  assert.ok(writableTestToneFirmware(tone.firmware));
  assert.ok(writableTestToneFirmware(ordinary.firmware));
  assert.ok(!writableTestToneFirmware(classic.firmware));
  const corrupt = { ...tone, source: null, source_raw: 259, sine_selector_raw: 258, sine_frequency_hz: null };
  assert.equal(checkedTestTone(corrupt), corrupt);
  assert.deepEqual(testToneValues({ ...corrupt, firmware: classic.firmware }), ["Unbekannt (259)", "Unbekannt (258)"]);
  assert.throws(() => checkedTestTone({ ...tone, source_raw: 2 }));
  assert.throws(() => checkedTestTone({ ...tone, sine_frequency_hz: 40 }));
  assert.throws(() => checkedTestTone({ ...tone, firmware: "DSP204 V0104X" }));
  assert.throws(() => checkedTestTone({ ...classic, firmware: "dsp408 V0104" }));
  assert.throws(() => checkedTestTone({ ...classic, firmware: "DSP408 V0104PX" }));
  const fir = { firmware: "FIR408 V0113P", channel: "InA", name: "Output", coefficients: Array(512).fill(-0) };
  const backup = formatFirBackup(fir, fir.channel);
  assert.equal(JSON.parse(backup.json).name, "Output");
  assert.ok(backup.text.startsWith("-0.0\n"));
});
