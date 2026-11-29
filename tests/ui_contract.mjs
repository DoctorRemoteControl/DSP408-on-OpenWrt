import { basicFields, firImportName, firImportSize } from "../web/settings-channel.js";
import { crossoverFields, crossoverPasses } from "../web/settings-crossover.js";
import { compressor, dynamicsSettingsEditable, gate, limiter } from "../web/settings-dynamics.js";
import { filterFields, peqBands } from "../web/settings-eq.js";
import { firMode } from "../web/settings-fir.js";
import { formatFirBackup, firWindowField, testToneSineField, testToneSourceField } from "../web/settings-diagnostics.js";
import { presetName, userPresets } from "../web/settings-presets.js";
import { matrixGainField } from "../web/settings-routing.js";

const args = (fields) => Object.fromEntries(fields.map((field, index) => [index ? `arg${index}` : "value", field]));

const forms = {
  ...Object.fromEntries(basicFields.map(({ op, field }) => [op, args([field])])),
  ...Object.fromEntries([compressor, firMode, gate, limiter].map(({ op, fields }) => [op, args(fields)])),
  "matrix-gain": { arg1: matrixGainField("InA") },
  peq: args([{ choices: peqBands(false) }, ...filterFields]),
  crossover: args([{ choices: crossoverPasses }, ...crossoverFields]),
  "test-tone-source": args([testToneSourceField]),
  "test-tone-sine": args([testToneSineField]),
  "preset-store": args([{ choices: userPresets }, presetName]),
};

const firBackupExample = formatFirBackup({
  firmware: "FIR408 V0113P", channel: "InA", name: 'FIR"\\', coefficients: [-0, 1.40129846e-45, 3.40282347e38, ...Array(509).fill(0)],
}, "InA");

const dynamicsEditing = {
  limiterInRange: dynamicsSettingsEditable(limiter, ["-9.5", "15", "1", "1000", "12"]),
  limiterUnknownRatio: dynamicsSettingsEditable(limiter, ["-9.5", "260", "1", "1000", "6"]),
  compressorUnknownKnee: dynamicsSettingsEditable(compressor, ["0.0", "4", "300", "2000", "524", "1000", "7"]),
};

console.log(JSON.stringify({ forms, inputEqBands: peqBands(true), firBackupExample, firWindowField, firImportName,
  firImportSize, dynamicsEditing }));
