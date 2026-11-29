import { t } from "./i18n.js";
import { displayDecimal } from "./settings-fields.js";

export const dsp408V0104 = "DSP408 V0104";
export const dsp408V0104P = "DSP408 V0104P";

const testToneWriteModels = new Set([dsp408V0104, "DSP204 V0104", "DSP204 V0104P", "DSP206 V0104", "DSP206 V0104P"]);
export const writableTestToneFirmware = (firmware) => testToneWriteModels.has(firmware);
export const dsp408ToneFirmware = (firmware) => firmware === dsp408V0104 || firmware === dsp408V0104P;

export const testToneSources = [
  ["analog", t("Analog input")], ["pink", t("Pink noise")], ["white", t("White noise")], ["sine", t("Sine")],
];
const sineFrequencies = [
  20, 25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630,
  800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500, 16000, 20000,
];
const frequencyLabel = (frequency) => `${displayDecimal(frequency)} Hz`;
export const testToneSineChoices = sineFrequencies.map((frequency, selector) => [String(selector), frequencyLabel(frequency)]);

const rawWord = (value) => Number.isInteger(value) && value >= 0 && value <= 65535;

export function checkedTestTone(data) {
  const firmware = data?.firmware;
  if ((!writableTestToneFirmware(firmware) && firmware !== dsp408V0104P &&
       firmware !== "4x4MINI V010" && firmware !== "4x4MINIPRO V010") ||
      !rawWord(data.source_raw) || !rawWord(data.sine_selector_raw) ||
      data.source !== (testToneSources[data.source_raw]?.[0] ?? null) ||
      data.sine_frequency_hz !== (sineFrequencies[data.sine_selector_raw] ?? null)) {
    throw new Error(t("Invalid test-tone response from the DSP"));
  }
  return data;
}

export function testToneValues(data) {
  return [
    testToneSources[data.source_raw]?.[1] ?? t("Unknown ({0})", data.source_raw),
    data.sine_frequency_hz === null ? t("Unknown ({0})", data.sine_selector_raw) : frequencyLabel(data.sine_frequency_hz),
  ];
}
