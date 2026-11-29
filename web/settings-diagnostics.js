import { t } from "./i18n.js";
import { appendButton, button, controlCard, displayDecimal, element, feedback, firTapCount,
  makeField, numberField, readOnlyValues, selectField, status } from "./settings-fields.js";
import { mountPresetControls } from "./settings-presets.js";

export const firWindowField = numberField(t("Window number"), 0, 39, 1);

export function formatFirBackup(data, channel) {
  const coefficients = data?.coefficients;
  if (data?.channel !== channel || typeof data.name !== "string" ||
      !Array.isArray(coefficients) || coefficients.length !== firTapCount ||
      coefficients.some((value) => typeof value !== "number" || !Number.isFinite(Math.fround(value)))) {
    throw new Error(t("Invalid FIR backup for {0}", channel));
  }
  // String(-0) formats as "0", but FIR verification compares each coefficient bit for bit.
  const values = coefficients.map((value) => Object.is(value, -0) ? "-0.0" : String(value));
  const metadata = JSON.stringify({ firmware: data.firmware, channel, name: data.name }, null, 2);
  return {
    text: values.join("\n") + "\n",
    json: metadata.slice(0, -2) + ',\n  "coefficients": [\n    ' + values.join(",\n    ") + "\n  ]\n}",
  };
}

const testToneSources = [
  ["analog", t("Analog input")], ["pink", t("Pink noise")], ["white", t("White noise")], ["sine", t("Sine")],
];
const sineFrequencies = [
  20, 25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630,
  800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500, 16000, 20000,
];
const frequencyLabel = (frequency) => `${displayDecimal(frequency)} Hz`;
const compactToneFirmware = (firmware) => /^DSP20[46] V0104P?$/.test(firmware);
const rawWord = (value) => Number.isInteger(value) && value >= 0 && value <= 65535;
export const testToneSourceField = selectField(t("Test-tone source"), testToneSources);
export const testToneSineField = selectField(t("Sine frequency"),
  sineFrequencies.map((frequency, selector) => [String(selector), frequencyLabel(frequency)]));

export function checkedTestTone(data) {
  if (!compactToneFirmware(data?.firmware) || !rawWord(data.source_raw) || !rawWord(data.sine_selector_raw) ||
      data.source !== (testToneSources[data.source_raw]?.[0] ?? null) ||
      data.sine_frequency_hz !== (sineFrequencies[data.sine_selector_raw] ?? null)) {
    throw new Error(t("Invalid test-tone response from the DSP"));
  }
  return data;
}

function mountTestTone(grid, device, settings, run) {
  const panel = controlCard(grid, t("Test tone"));
  const actions = element("div", "settings-actions");
  const readings = element("div");
  const display = readOnlyValues(readings, [
    { label: t("Active source") }, { label: t("Stored sine frequency") },
  ], []);
  const result = status(panel);
  panel.insertBefore(actions, result);
  panel.insertBefore(readings, result);

  let current;
  const read = appendButton(actions, t("Read test tone"), () => {
    run(result, t("Reading from the DSP…"), async () => {
      setCurrent(undefined);
      const reading = checkedTestTone(await settings.settingRead("test-tone"));
      setCurrent(reading);
    });
  });

  function addControl(operation, spec, label) {
    const form = element("form", "settings-fields");
    const { label: fieldLabel, field } = makeField(spec);
    const submit = button(label, "submit");
    const formActions = element("div", "settings-actions");
    formActions.append(submit);
    form.append(fieldLabel, formActions);
    panel.insertBefore(form, result);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const value = field.value;
      if (field.disabled || !field.reportValidity() || !current) return;
      const firmware = current.firmware;
      run(result, t("Sending change…"), async () => {
        setCurrent(undefined);
        const reply = await device.request(device.operationUrl(operation), {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ value }),
        });
        const actual = checkedTestTone(reply?.readback);
        const matches = operation === "test-tone-source" ? actual.source === value
          : actual.source === "sine" && actual.sine_selector_raw === Number(value);
        if (reply.ok !== true || actual.firmware !== firmware || !matches)
          throw new Error(t("The response did not confirm the change"));
        setCurrent(actual);
        feedback(result, "success", t("Change confirmed"));
      });
    });
    return { form, field, submit };
  }

  const source = addControl("test-tone-source", testToneSourceField, t("Apply source"));
  const sine = addControl("test-tone-sine", testToneSineField, t("Start sine"));

  function setCurrent(value) {
    current = value;
    if (current) {
      const frequency = current.sine_frequency_hz;
      display([
        testToneSources[current.source_raw]?.[1] ?? t("Unknown ({0})", current.source_raw),
        frequency === null ? t("Unknown ({0})", current.sine_selector_raw) : frequencyLabel(frequency),
      ]);
      source.field.value = frequency === null ? "analog" : current.source ?? "";
      sine.field.value = frequency === null ? "" : String(current.sine_selector_raw);
    }
    sync();
  }

  function sync() {
    const known = Boolean(current);
    const writingEnabled = device.liveWrites || !device.liveConsole;
    readings.hidden = !known;
    read.disabled = device.busy;
    for (const { form, field, submit } of [source, sine]) {
      form.hidden = !known || !writingEnabled;
      field.disabled = submit.disabled = !known || !writingEnabled || device.busy;
    }
    for (const option of source.field.options) {
      option.disabled = option.value === "" || (current?.sine_frequency_hz === null && option.value !== "analog");
    }
  }

  sync();
  return sync;
}

export function createDiagnosticsView(device, settings, diagnosticControls) {
  const { cachedSettings, queueTask } = device;
  const { beginView, onStatusUpdate, readStructured, readText, sameView, settingRead } = settings;

  function showDiagnostics() {
    const token = beginView();
    diagnosticControls.replaceChildren();
    const grid = element("div", "control-grid");
    const presetsPanel = cachedSettings ? element("details", "control-card") : controlCard(grid, "Presets");
    presetsPanel.id = "presets-panel";
    presetsPanel.tabIndex = -1;
    if (cachedSettings) {
      presetsPanel.append(element("summary", "", "Presets"));
      grid.append(presetsPanel);
    }
    const reportsPanel = cachedSettings ? null : controlCard(grid, t("Device status"));
    const firPanel = controlCard(grid, t("FIR coefficients"));
    const dumpPanel = controlCard(grid, t("Configuration"));
    const syncTestTone = mountTestTone(grid, device, settings, run);
    diagnosticControls.append(grid);

    function syncControls() {
      if (!sameView(token)) return;
      const busy = device.busy;
      for (const panel of [presetsPanel, reportsPanel, firPanel, dumpPanel]) {
        for (const control of panel?.querySelectorAll("button") ?? []) control.disabled = busy;
      }
      renderPresets(busy);
      syncTestTone();
    }

    function run(result, message, work) {
      if (!sameView(token) || device.busy) return;
      feedback(result, "pending", message);
      const task = queueTask(async () => {
        try {
          if (!sameView(token)) return;
          await work();
          if (sameView(token) && result.dataset.state === "pending") feedback(result, "", "");
        } catch (error) {
          if (sameView(token)) feedback(result, "error", t("Operation failed · {0}", error.message));
        }
      });
      syncControls();
      void task.then(syncControls, syncControls);
    }

    const renderPresets = mountPresetControls(presetsPanel, token, run, device, settings);

    function outputFor(panel, includeFirDownload = false) {
      const output = element("pre", "diagnostic-output");
      output.hidden = true;
      output.tabIndex = 0;
      const result = status(panel);
      const download = element("a", "diagnostic-download", t("Download JSON"));
      const downloads = element("div", "settings-actions");
      download.hidden = true;
      downloads.append(download);
      panel.append(output, downloads);
      const firDownload = includeFirDownload && element("a", "diagnostic-download", t("Download FIR file"));
      if (firDownload) {
        firDownload.hidden = true;
        downloads.append(firDownload);
      }

      return (op, params, filename) => run(result, t("Reading from the DSP…"), async () => {
        output.hidden = true;
        download.hidden = true;
        download.removeAttribute("href");
        if (firDownload) {
          firDownload.hidden = true;
          firDownload.removeAttribute("href");
        }
        let value;
        let taps;
        if (op === "fir-backup") {
          const data = await readStructured(op, params);
          ({ text: taps, json: value } = formatFirBackup(data, params.channel));
        } else {
          value = filename ? JSON.stringify(await settingRead(op, params), null, 2) : await readText(op, params);
        }
        if (!sameView(token)) return;
        output.textContent = value || "—";
        output.hidden = false;
        if (filename) {
          download.href = `data:application/json;charset=utf-8,${encodeURIComponent(value)}`;
          download.download = filename;
          download.hidden = false;
        }
        if (taps) {
          firDownload.href = `data:text/plain;charset=utf-8,${encodeURIComponent(taps)}`;
          firDownload.download = `dsp408-${params.channel.toLowerCase()}-fir.txt`;
          firDownload.hidden = false;
        }
      });
    }

    if (reportsPanel) {
      const reportActions = element("div", "settings-actions");
      const reportOutput = outputFor(reportsPanel);
      for (const [op, label] of [["names", t("Read channel names")], ["channels", t("Read channel status")], ["clip", t("Read clip indicators")]]) {
        appendButton(reportActions, label, () => reportOutput(op));
      }
      reportsPanel.insertBefore(reportActions, reportsPanel.querySelector(".control-feedback"));
    }

    const { label: windowLabel, field: windowField } = makeField(firWindowField);
    windowField.value = "0";
    firPanel.append(windowLabel);
    const firActions = element("div", "settings-actions");
    const firOutput = outputFor(firPanel, true);
    appendButton(firActions, cachedSettings ? t("Inspect InA window") : t("InA · Read window"), () => {
      if (windowField.reportValidity()) {
        firOutput("fir-window", { channel: "InA", value: windowField.value }, `dsp408-ina-window-${windowField.value}.json`);
      }
    });
    for (const channel of ["InA", "InB", "Out8"]) {
      appendButton(firActions, `${channel} · ${cachedSettings ? t("Prepare FIR backup") : t("Read FIR backup")}`, () =>
        firOutput("fir-backup", { channel }, `dsp408-${channel.toLowerCase()}-fir-coefficients.json`));
    }
    firPanel.insertBefore(firActions, firPanel.querySelector(".control-feedback"));

    const dumpActions = element("div", "settings-actions");
    const dumpOutput = outputFor(dumpPanel);
    appendButton(dumpActions, cachedSettings ? t("Prepare configuration export") : t("Read configuration"),
      () => dumpOutput("dump", undefined, "dsp408-configuration.json"));
    dumpPanel.insertBefore(dumpActions, dumpPanel.querySelector(".control-feedback"));
    syncControls();
    if (device.cachedSettings) onStatusUpdate(syncControls);
    if (device.pendingWork.length) {
      void Promise.allSettled(device.pendingWork).then(syncControls);
    }
  }

  function openPresets() {
    const panel = diagnosticControls.querySelector("#presets-panel");
    if (!panel) return;
    if (panel.tagName === "DETAILS") panel.open = true;
    (panel.querySelector("summary") ?? panel).focus({ preventScroll: true });
    panel.scrollIntoView({ block: "start" });
  }

  return { show: showDiagnostics, openPresets };
}
