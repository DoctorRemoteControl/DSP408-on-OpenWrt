import { t } from "./i18n.js";
import { element, numberField, selectField } from "./settings-fields.js";

const settingsVersionPattern = /^[1-9][0-9]{0,18}$/;

export const firMode = {
  title: t("Signal path"),
  op: "fir-mode",
  fields: [selectField(t("FIR/IIR mode"), [["iir", "IIR"], ["fir", "FIR"]])],
};

function usbReadOnlyMessage(device) {
  if ((device.host?.transport ?? device.host?.target?.transport) === "usb")
    return t("Read-only over this USB connection");
}

export async function populateFirMode(panel, device, settings, forms, channel, token, { onMode, onReadBack, canEdit } = {}) {
  const { cachedSettings } = device;
  const { sameView, readStructured } = settings;
  const { valueFields } = forms;
  let settingsVersion;
  const read = async () => {
    settingsVersion = undefined;
    const data = await readStructured("fir-mode-json", { channel });
    if (data.channel !== channel || !firMode.fields[0].choices.some(([mode]) => mode === data.mode)) {
      throw new Error(t("Invalid FIR/IIR mode for {0}", channel));
    }
    if (cachedSettings && (typeof data.settings_version !== "string" ||
        !settingsVersionPattern.test(data.settings_version))) {
      throw new Error(t("The DSP settings snapshot is unavailable"));
    }
    settingsVersion = data.settings_version;
    if (sameView(token)) onMode?.(data.mode);
    return [data.mode];
  };
  const readMode = () => read().catch(error => {
    if (sameView(token)) onMode?.("unknown");
    throw error;
  });
  const values = await readMode();
  if (!sameView(token)) return;
  const update = valueFields(panel, {
    op: firMode.op, channel, token, specs: firMode.fields, values, fromCache: cachedSettings,
    requireDraft: true, canEdit,
    readOnlyMessage: usbReadOnlyMessage(device),
    getSettingsVersion: (cachedSettings || device.host) ? () => settingsVersion : undefined,
    async readBack() {
      const current = await readMode();
      await onReadBack?.();
      return current;
    },
  });
  return async () => {
    const current = await readMode();
    if (sameView(token)) update(current);
  };
}

export async function populateFirGenerator(panel, device, settings, forms, channel, token, { onFilter } = {}) {
  const { cachedSettings } = device;
  const { sameView, readStructured, settingSupported } = settings;
  const { valueFields } = forms;
  const specs = [
    selectField(t("Filter type"), [["bypass", "Bypass"], ["lowpass", t("Low-pass")],
      ["highpass", t("High-pass")], ["bandpass", t("Band-pass")]]),
    selectField(t("Window function"), [["rect", t("Rectangular")], ["0x01", "Bartlett"], ["0x02", "Hanning"],
      ["hamming", "Hamming"], ["blackman", "Blackman"], ["sine", t("Sine")], ["sinc", "Sinc"],
      ["nuttall", "Nuttall"], ["kaiser", "Kaiser"], ["blackman-nuttall", "Blackman-Nuttall"],
      ["blackman-harris", "Blackman-Harris"]]),
    numberField(t("High-pass (Hz)"), 19.686266, 20160),
    numberField(t("Low-pass (Hz)"), 19.686266, 20160),
    numberField("Taps", 256, 1024, 32),
  ];
  const info = element("p", "control-feedback");
  let version;
  const read = async () => {
    version = undefined;
    const data = await readStructured("fir-json");
    const row = data.outputs?.find((item) => item.channel === channel);
    if (!row || (row.type !== "external" && !specs[0].choices.some(([type]) => type === row.type)))
      throw new Error(t("Missing {0} settings for {1}", t("FIR generator"), channel));
    if (cachedSettings && (typeof data.settings_version !== "string" || !settingsVersionPattern.test(data.settings_version)))
      throw new Error(t("The DSP settings snapshot is unavailable"));
    version = data.settings_version;
    const external = row.type === "external";
    if (sameView(token)) onFilter?.(row);
    info.hidden = !external;
    info.textContent = external ? t("External FIR · {0} taps · {1}", row.taps, row.filename || "—") : "";
    if (external && settingSupported("fir-generator", channel))
      info.textContent += " " + t("Choose a filter type to replace the external FIR.");
    return [external ? "" : row.type, row.window ?? (row.window_raw === undefined ? "" : "0x" + row.window_raw.toString(16)),
      row.hp_hz ?? "", row.lp_hz ?? "", external ? "" : row.taps ?? ""];
  };
  const values = await read();
  if (!sameView(token)) return;
  panel.append(info);
  valueFields(panel, { op: "fir-generator", channel, token, specs, values, readBack: read,
    fromCache: cachedSettings, getSettingsVersion: (cachedSettings || device.host) ? () => version : undefined,
    requireDraft: true, action: t("Apply FIR generator"), readOnlyMessage: usbReadOnlyMessage(device),
    onDraftChange: onFilter && ((active, [type, , hp, lp]) => {
      if (active && specs[0].choices.some(([choice]) => choice === type)) {
        onFilter({ type, hp_hz: hp === "" ? undefined : Number(hp), lp_hz: lp === "" ? undefined : Number(lp) }, true);
      } else onFilter(undefined, true);
    }),
  });
}
