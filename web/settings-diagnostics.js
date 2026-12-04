import { t } from "./i18n.js";
import { appendButton, button, controlCard, element, feedback, firTapCount,
  makeField, numberField, readOnlyValues, selectField, status } from "./settings-fields.js";
import { mountLinkEdits } from "./settings-links.js";
import { mountHostPresets, mountHostLinks, mountMiniReports } from "./settings-host.js";
import { mountPresetControls } from "./settings-presets.js";
import { routerFir } from "./settings-capabilities.js";
import { checkedTestTone, testToneSineChoices, testToneSources, testToneValues, writableTestToneFirmware } from "./test-tone.js";

export const firWindowField = numberField(t("Window number"), 0, 39, 1);

export function checkedFirBackup(data, channel) {
  const coefficients = data?.coefficients;
  if (data?.channel !== channel || typeof data.name !== "string" ||
      !Array.isArray(coefficients) || coefficients.length !== firTapCount ||
      coefficients.some((value) => typeof value !== "number" || !Number.isFinite(Math.fround(value)))) {
    throw new Error(t("Invalid FIR backup for {0}", channel));
  }
  return data;
}

export function formatFirBackup(data, channel) {
  const { coefficients } = checkedFirBackup(data, channel);
  // String(-0) formats as "0", but FIR verification compares each coefficient bit for bit.
  const values = coefficients.map((value) => Object.is(value, -0) ? "-0.0" : String(value));
  const metadata = JSON.stringify({ firmware: data.firmware, channel, name: data.name }, null, 2);
  return {
    text: values.join("\n") + "\n",
    json: metadata.slice(0, -2) + ',\n  "coefficients": [\n    ' + values.join(",\n    ") + "\n  ]\n}",
  };
}

export const testToneSourceField = selectField(t("Test-tone source"), testToneSources);
export const testToneSineField = selectField(t("Sine frequency"), testToneSineChoices);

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
  }, "speaker");

  function addControl(operation, spec, label) {
    const form = element("form", "settings-fields");
    const { label: fieldLabel, field } = makeField(spec);
    const submit = button(label, "submit", "apply");
    const formActions = element("div", "settings-actions");
    formActions.append(submit);
    form.append(fieldLabel, formActions);
    panel.insertBefore(form, result);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const value = field.value;
      if (field.disabled || !canWrite() || !field.reportValidity()) return;
      const firmware = current.firmware;
      const version = current.settings_version;
      const expectedSelector = operation === "test-tone-sine" ? Number(value) :
        current.sine_frequency_hz === null ? 0 : current.sine_selector_raw;
      run(result, t("Sending change…"), async () => {
        setCurrent(undefined);
        const reply = await device.request(device.operationUrl(operation), {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams(version ? { value, settings_version: version } : { value }),
        });
        const actual = checkedTestTone(reply?.readback);
        const expectedSource = operation === "test-tone-source" ? value : "sine";
        if (reply.ok !== true || actual.firmware !== firmware || actual.source !== expectedSource ||
            actual.sine_selector_raw !== expectedSelector)
          throw new Error(t("The response did not confirm the change"));
        setCurrent(actual);
        feedback(result, "success", t("Change confirmed"));
      });
    });
    return { form, field, submit, operation };
  }

  const source = addControl("test-tone-source", testToneSourceField, t("Apply source"));
  const sine = addControl("test-tone-sine", testToneSineField, t("Start sine"));

  function setCurrent(value) {
    current = value;
    if (current) {
      const frequency = current.sine_frequency_hz;
      display(testToneValues(current));
      source.field.value = frequency === null && current.source !== "analog" ? "" : current.source ?? "";
      sine.field.value = frequency === null ? "" : String(current.sine_selector_raw);
    }
    sync();
  }

  function canWrite() {
    return current?.writable !== false && writableTestToneFirmware(current?.firmware) &&
      (device.liveWrites || !device.liveConsole);
  }

  function sync() {
    const known = Boolean(current);
    const writingEnabled = canWrite();
    readings.hidden = !known;
    read.disabled = device.busy;
    for (const { form, field, submit, operation } of [source, sine]) {
      form.hidden = !known || !writingEnabled || (device.host && !device.canWriteOp(operation));
      field.disabled = submit.disabled = form.hidden || device.busy;
    }
    for (const option of source.field.options) {
      option.disabled = option.value === "" || (current?.sine_frequency_hz === null && option.value !== "analog");
    }
  }

  sync();
  return sync;
}

function viewRunner(device, settings, token, sync) {
  return (result, message, work) => {
    if (!settings.sameView(token) || device.busy) return;
    feedback(result, "pending", message);
    const task = device.queueTask(async () => {
      try {
        if (!settings.sameView(token)) return;
        await work();
        if (settings.sameView(token) && result.dataset.state === "pending") feedback(result, "", "");
      } catch (error) {
        if (settings.sameView(token)) feedback(result, "error", t("Operation failed · {0}", error.message));
      }
    });
    sync();
    void task.then(sync, sync);
  };
}

function syncViewControls(device, settings, sync) {
  sync();
  if (device.cachedSettings) settings.onStatusUpdate(sync);
  if (device.pendingWork.length) void Promise.allSettled(device.pendingWork).then(sync);
}

export function createPresetsView(device, settings, presetControls) {
  return function showPresets() {
    const token = settings.beginView();
    presetControls.replaceChildren();
    if (device.linkEditorOnly) return;
    const panel = element("section", "control-card");
    panel.id = "presets-panel";
    panel.tabIndex = -1;
    panel.setAttribute("aria-label", t("Presets"));
    presetControls.append(panel);
    const run = viewRunner(device, settings, token, sync);
    const render = device.host ? mountHostPresets(panel, run, device, settings) :
      mountPresetControls(panel, token, run, device, settings);
    if (panel.hidden) {
      panel.hidden = false;
      feedback(status(panel), "", t("Unavailable for this device connection"));
      return;
    }
    const buttons = panel.querySelectorAll("button");
    function sync() {
      if (!settings.sameView(token)) return;
      for (const button of buttons) button.disabled = device.busy;
      render(device.busy);
    }
    syncViewControls(device, settings, sync);
  };
}

export function mountChannelLinks(grid, device, settings, token, channel) {
  const editable = device.host ? device.canRead("link-edit-capabilities") && device.canWriteOp("link-edit-preview") &&
    device.canWriteOp("link-edit-apply") : device.liveWrites && (device.linkEditorOnly || device.firmware === "DSP408 V0104");
  if (editable) return mountLinkEdits(controlCard(grid, t("Channel links")), device, settings, token, channel);
  if (device.linkEditorOnly || (device.host ? !device.canRead("links-json") :
    !routerFir(device) && device.firmware !== "DSP408 V0104")) return;
  const run = viewRunner(device, settings, token, sync);
  const render = mountHostLinks(grid, run, settings, channel);
  function sync() {
    if (settings.sameView(token)) render(device.busy);
  }
  sync();
  return sync;
}

export function createDiagnosticsView(device, settings, diagnosticControls) {
  const { cachedSettings } = device;
  const { beginView, readStructured, readText, sameView, settingRead } = settings;

  function showDiagnostics() {
    const token = beginView();
    diagnosticControls.replaceChildren();
    if (device.linkEditorOnly) return;
    const grid = element("div", "control-grid");
    const run = viewRunner(device, settings, token, syncControls);
    const reports = [["names", t("Read channel names")], ["channels", t("Read channel status")], ["clip", t("Read clip indicators")]]
      .filter(([op]) => device.host ? device.canRead(op) : !cachedSettings &&
        (routerFir(device) || (device.firmware === "DSP408 V0104" && op !== "names")));
    const reportsPanel = reports.length ? controlCard(grid, t("Device status")) : null;
    const firPanel = controlCard(grid, t("FIR coefficients"));
    const dumpPanel = controlCard(grid, t("Configuration"));
    const toneAvailable = device.host ? device.canRead("test-tone") :
      !cachedSettings && (writableTestToneFirmware(device.firmware) || device.firmware === "DSP408 V0104P");
    const syncTestTone = toneAvailable && mountTestTone(grid, device, settings, run);
    if (device.host && device.canRead("mini-links-json")) mountMiniReports(grid, run, device, settings);
    diagnosticControls.append(grid);

    function syncControls() {
      if (!sameView(token)) return;
      for (const panel of [reportsPanel, firPanel, dumpPanel]) {
        for (const control of panel?.querySelectorAll("button") ?? []) control.disabled = device.busy;
      }
      if (syncTestTone) syncTestTone();
    }

    function outputFor(panel, includeFirDownload = false) {
      const output = element("pre", "diagnostic-output");
      output.hidden = true;
      output.tabIndex = 0;
      const result = status(panel);
      const download = element("a", "diagnostic-download", t("Download JSON"));
      download.dataset.icon = "export";
      const downloads = element("div", "settings-actions");
      download.hidden = true;
      downloads.append(download);
      panel.append(output, downloads);
      const firDownload = includeFirDownload && element("a", "diagnostic-download", t("Download FIR file"));
      if (firDownload) {
        firDownload.dataset.icon = "export";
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
      for (const [op, label] of reports) {
        appendButton(reportActions, label, () => reportOutput(op), "refresh");
      }
      reportsPanel.insertBefore(reportActions, reportsPanel.querySelector(".control-feedback"));
    }

    const { label: windowLabel, field: windowField } = makeField(firWindowField);
    windowField.value = "0";
    windowLabel.hidden = device.host ? !device.canRead("fir-window", "InA") : !routerFir(device);
    firPanel.append(windowLabel);
    const firActions = element("div", "settings-actions");
    const firOutput = outputFor(firPanel, true);
    if (!windowLabel.hidden) appendButton(firActions, cachedSettings ? t("Inspect InA window") : t("InA · Read window"), () => {
      if (windowField.reportValidity()) {
        firOutput("fir-window", { channel: "InA", value: windowField.value }, `dsp408-ina-window-${windowField.value}.json`);
      }
    }, "refresh");
    for (const channel of device.host ? [...device.inputIds, ...device.outputIds] : ["InA", "InB", "Out8"]) {
      if (device.host ? !device.canRead("fir-backup", channel) : !routerFir(device)) continue;
      appendButton(firActions, `${channel} · ${cachedSettings ? t("Prepare FIR backup") : t("Read FIR backup")}`, () =>
        firOutput("fir-backup", { channel }, `dsp408-${channel.toLowerCase()}-fir-coefficients.json`), "export");
    }
    if (device.host && device.canWriteOp("fir-export")) {
      const targets = device.readChannels?.["fir-export"] ?? [];
      const note = status(firPanel);
      for (const channel of targets) appendButton(firActions, t("Save FIR file for {0}", channel), () => run(note, t("Reading from the DSP…"), async () => {
        const operation = await device.request(device.operationUrl("fir-export"), {
          method: "POST", body: new URLSearchParams({channel, language: document.documentElement.lang}),
        });
        if (operation.status === "saved") feedback(note, "success", t("File saved"));
        else if (operation.status !== "cancelled") throw new Error(t("File export failed"));
      }), "export");
    }
    firPanel.hidden = !firActions.childElementCount;
    firPanel.insertBefore(firActions, firPanel.querySelector(".control-feedback"));

    const dumpActions = element("div", "settings-actions");
    const dumpOutput = outputFor(dumpPanel);
    if (device.host ? device.canRead("dump") : routerFir(device) || device.firmware === "DSP408 V0104") appendButton(dumpActions, cachedSettings ? t("Prepare configuration export") : t("Read configuration"),
      () => dumpOutput("dump", undefined, "dsp408-configuration.json"), "export");
    if (device.host && device.canWriteOp("refresh-settings")) {
      const note = status(dumpPanel);
      appendButton(dumpActions, t("Refresh settings"), () => run(note, t("Reading from the DSP…"), async () => {
        await device.request(device.operationUrl("refresh-settings"), {method:"POST"});
        await device.refreshStatus();
      }), "refresh");
    }
    if (cachedSettings && routerFir(device)) {
      const note = status(dumpPanel);
      appendButton(dumpActions, t("Refresh settings"), () => run(note, t("Reading from the DSP…"), async () => {
        const reply = await settingRead("refresh-status");
        if (reply?.ok !== true) throw new Error(t("Invalid response from the router"));
        device.invalidateStatus();
        feedback(note, "", t("Settings refresh requested"));
      }), "refresh");
    }
    dumpPanel.hidden = !dumpActions.childElementCount;
    dumpPanel.insertBefore(dumpActions, dumpPanel.querySelector(".control-feedback"));
    syncViewControls(device, settings, syncControls);
  }

  return { show: showDiagnostics };
}
