import { storedDbStep } from "./db-steps.js";
import { t } from "./i18n.js";
import { element, numberField, selectField } from "./settings-fields.js";
import { openEqEditor } from "./settings-eq-editor.js";

const frequencyField = () => numberField(t("Frequency (Hz)"), 19.686266, 20160);
const settingsVersionPattern = /^[1-9][0-9]{0,18}$/;

export const filterFields = [
  frequencyField(),
  numberField("Q", 0.4, 128),
  { ...numberField(t("Gain (dB)"), -12, 12), storedDb: db => storedDbStep(db, "peq") },
  selectField(t("Filter type"), ["peak", "low-shelf", "high-shelf", "lp6", "lp12", "hp6", "hp12", "allpass1", "allpass2"]),
  selectField("Bypass", [["off", t("Off")], ["on", t("On")]]),
];
export function peqBands(isInput) {
  return Array.from({ length: isInput ? 8 : 9 }, (_, index) => String(index + 1));
}

function mountPeq(device, settings, controls, channel, token) {
  const count = device.host?.bandCounts?.[channel] ??
    (device.host && /^4x4MINI/i.test(device.firmware) ? 7 : peqBands(device.inputIds.includes(channel)).length);
  const readBands = async () => {
    if (!device.liveConsole && !device.writableStatus()) await settings.readDeviceStatus();
    const data = await settings.readStructured("peq-json", { channel });
    if (data.channel !== channel || !Array.isArray(data.bands) || data.bands.length !== count) {
      throw new Error(t("Incomplete EQ response for {0}", channel));
    }
    if (device.cachedSettings && (typeof data.settings_version !== "string" ||
        !settingsVersionPattern.test(data.settings_version))) {
      throw new Error(t("The current EQ settings version is unavailable"));
    }
    const bands = data.bands.map((band, index) => {
      if (device.host && (band == null || (band.band === index + 1 &&
          (band.frequency_hz == null || band.q == null || band.gain_db == null || band.type === "unknown" || band.bypass == null)))) return null;
      if (band?.band !== index + 1 || !Number.isFinite(band.frequency_hz) || !Number.isFinite(band.q) ||
          !Number.isFinite(band.gain_db) || !filterFields[3].choices.includes(band.type) ||
          typeof band.bypass !== "boolean") {
        throw new Error(t("Invalid EQ band {0} for {1}", index + 1, channel));
      }
      return band;
    });
    return { bands, channelBypass: data.global_bypass, settingsVersion: data.settings_version };
  };
  const { onStatusUpdate, sameView, settingSupported } = settings;
  return openEqEditor(device, {
    mount: controls,
    channel, count, specs: filterFields, readBands, onStatusUpdate,
    isCurrent: () => sameView(token),
    canEdit: () => device.writableStatus() && settingSupported("peq", channel),
  });
}

export function createEqView(device, settings, channelSelect, controls) {
  return function showEq() {
    const token = settings.beginView();
    const channel = channelSelect.value;
    controls.replaceChildren();
    if (!device.canRead("peq-json", channel)) {
      controls.append(element("p", "control-feedback", t("EQ is unavailable for {0}", channel)));
      return;
    }
    return mountPeq(device, settings, controls, channel, token);
  };
}
