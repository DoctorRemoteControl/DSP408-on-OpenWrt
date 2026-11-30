import { t } from "./i18n.js";
import { button, channelLabel, controlCard, displayDecimal, element, feedback, numberField, reloadButton,
  status } from "./settings-fields.js";
import { showWorkspaceDialog } from "./workspace-fullscreen.js";

export const matrixGainField = (input) => ({
  ...numberField(`${input} (dB)`, -60, 0),
  storedDb(db) {
    let tenths = Math.trunc(db * 10);
    if (tenths / 10 < db) tenths++;
    return tenths < -200 ? -20 + Math.trunc((tenths + 200) / 5) / 2 : tenths / 10;
  },
});

function matrixTable(inputIds, outputIds, channels, onSelect) {
  const table = element("table", "routing-table");
  table.createCaption().textContent = t("Confirmed routes and gain (dB)");
  const header = table.createTHead().insertRow();
  const heading = (row, id, scope) => {
    const cell = element("th", "", id);
    cell.scope = scope;
    cell.title = channelLabel(channels, id);
    if (cell.title !== id) cell.append(element("span", "routing-alias", channels.get(id).name.trim()));
    row.append(cell);
  };
  heading(header, t("Output"), "col");
  inputIds.forEach((input) => heading(header, input, "col"));
  const body = table.createTBody();
  const cells = outputIds.map((output, out) => {
    const row = body.insertRow();
    heading(row, output, "row");
    return inputIds.map((input, index) => {
      const cell = button("");
      cell.className = "routing-point";
      cell.dataset.refreshFocus = `${output}-${input}`;
      cell.setAttribute("aria-controls", "routing-detail");
      const state = element("span", "routing-state");
      const gain = element("span", "routing-level");
      cell.append(state, gain);
      row.insertCell().append(cell);
      cell.addEventListener("click", () => onSelect(out, index));
      return { cell, state, gain };
    });
  });
  function update(rows) {
    rows.forEach(({ switches, values }, out) => {
      inputIds.forEach((input, index) => {
        const { cell, state, gain } = cells[out][index];
        const enabled = switches[index];
        state.textContent = enabled === null ? t("Unknown") : enabled ? t("On") : t("Off");
        gain.textContent = values[index] == null ? "—" : displayDecimal(values[index]);
        cell.dataset.enabled = enabled === null ? "unknown" : String(enabled);
        cell.setAttribute("aria-label",
          t("{0} to {1}, {2}, {3} dB", channelLabel(channels, input), channelLabel(channels, outputIds[out]), state.textContent, gain.textContent));
      });
    });
  }
  function select(out, index) {
    cells.flat().forEach(({ cell }) => cell.setAttribute("aria-pressed", "false"));
    const { cell } = cells[out][index];
    cell.setAttribute("aria-pressed", "true");
    return cell;
  }
  return { table, update, select };
}

export function createRoutingView(device, settings, forms, routingControls) {
  const { inputIds, outputIds, liveConsole, queueTask, writableStatus, cachedSettings } = device;
  const { beginView, readDeviceStatus, readStructured, sameView, settingSupported } = settings;
  const { changeForm, enableForms, manualRead, valueFields } = forms;

  let selectedOutput = 0;
  let selectedInput = 0;

  const openWorkspace = document.getElementById("open-routing-workspace");
  const workspace = document.getElementById("routing-workspace");
  openWorkspace.disabled = false;
  openWorkspace.addEventListener("click", () => {
    workspace.append(routingControls);
    showWorkspaceDialog(workspace, { fullscreen: true });
  });
  workspace.querySelector("header button").addEventListener("click", () => workspace.close());
  workspace.addEventListener("close", () => {
    if (workspace.open) return;
    workspace.before(routingControls);
    if (device.activeView === "routing") openWorkspace.focus({ preventScroll: true });
  });

  function matrixRow(row, channel) {
    if (row?.channel !== channel || !Array.isArray(row.inputs) || row.inputs.length !== inputIds.length) {
      throw new Error(t("Incomplete routing matrix response for {0}", channel));
    }
    const values = row.inputs.map((point, index) => {
      if (point?.channel !== inputIds[index] || (!Number.isFinite(point.gain_db) && point.gain_db !== null) ||
          (typeof point.enabled !== "boolean" && point.enabled !== null)) {
        throw new Error(t("Invalid routing matrix crosspoint for {0}", channel));
      }
      return point.gain_db === null ? null : point.gain_db.toFixed(1);
    });
    return { switches: row.inputs.map(point => point.enabled), values };
  }

  function routeForm(panel, channel, token, { values, readBack, fromCache, getSettingsVersion, canEdit }) {
    const fields = element("fieldset", "route-grid");
    const toggles = inputIds.map((id) => {
      const label = element("label", "field settings-toggle");
      const check = element("input");
      check.type = "checkbox";
      check.value = id;
      label.append(check, element("span", "", id));
      fields.append(label);
      return check;
    });
    const updateToggles = (selected) => {
      toggles.forEach((check, index) => {
        check.checked = selected[index] === true;
        check.indeterminate = selected[index] === null;
      });
    };
    updateToggles(values);

    if ((!cachedSettings && !writableStatus()) || !settingSupported("route", channel)) {
      fields.disabled = true;
      panel.append(fields, element("p", "control-feedback", t("Read only")));
      return updateToggles;
    }

    const payload = () => [toggles.filter((check) => check.checked).map((check) => check.value).join("+") || "off"];
    const fieldValues = (selected) => selected.map((value, index) => {
      toggles[index].indeterminate = value === null;
      return value === true;
    });
    return changeForm(panel, "route", channel, token, payload, readBack, fieldValues, fields, t("Apply routes"),
      fromCache, getSettingsVersion, [], { canEdit });
  }

  async function populateRouting(grid, channels, token) {
    const readMatrix = async () => {
      const data = await readStructured("matrix-json");
      if (!Array.isArray(data.outputs) || data.outputs.length !== outputIds.length) {
        throw new Error(t("Incomplete routing matrix from the DSP"));
      }
      const settingsVersion = data.settings_version;
      if (cachedSettings && (typeof settingsVersion !== "string" || !/^[1-9][0-9]{0,18}$/.test(settingsVersion))) {
        throw new Error(t("The DSP settings snapshot is unavailable"));
      }
      const rows = outputIds.map((channel, index) => matrixRow(data.outputs[index], channel));
      return { rows, settingsVersion };
    };
    const initial = await readMatrix();
    if (!sameView(token)) return;
    const detail = element("div", "routing-detail");
    detail.id = "routing-detail";
    const matrix = matrixTable(inputIds, outputIds, channels, (out, index) => {
      selectedOutput = out;
      selectedInput = index;
      showSelection(true);
    });
    matrix.update(initial.rows);
    grid.append(matrix.table, detail);

    let currentRows = initial.rows;
    const records = [];
    const bind = (select, renderForm) => {
      const record = { select, values: select(initial.rows), settingsVersion: initial.settingsVersion };
      records.push(record);
      const readBack = async () => {
        record.settingsVersion = undefined;
        const latest = await readMatrix();
        currentRows = latest.rows;
        matrix.update(currentRows);
        for (const other of records) {
          const current = other.select(latest.rows);
          const changed = current.length !== other.values.length ||
            current.some((value, index) => value !== other.values[index]);
          // The submitting form handles its own success or conflict after this read.
          if (other !== record && changed) other.update(current);
          other.values = current;
          other.settingsVersion = latest.settingsVersion;
        }
        return record.values;
      };
      record.update = renderForm({
        values: record.values, readBack, fromCache: cachedSettings,
        getSettingsVersion: (cachedSettings || device.host) ? () => record.settingsVersion : undefined,
      });
    };
    const panels = outputIds.map((channel, index) => {
      const panel = controlCard(detail, "");
      const title = panel.querySelector("h3");
      title.tabIndex = -1;
      title.dataset.refreshFocus = `${channel}-title`;
      panel.dataset.channel = channel;
      panel.append(element("h4", "", t("Inputs routed to {0}", channel)));
      const canEdit = () => currentRows[index].switches.every(value => value !== null) &&
        (!settingSupported("matrix-gain", channel) || currentRows[index].values.every(value => value !== null));
      bind((rows) => rows[index].switches, (state) => routeForm(panel, channel, token, { ...state, canEdit }));
      panel.append(element("h4", "", t("Crosspoint gain")));
      const gains = inputIds.map((input, inputIndex) => {
        const gain = element("div", "routing-gain");
        panel.append(gain);
        bind((rows) => [rows[index].values[inputIndex]], (state) => valueFields(gain, {
          op: "matrix-gain", channel, token, specs: [matrixGainField(input)], prefix: [input],
          ...state, canEdit,
        }));
        return gain;
      });
      const back = button(t("Back to matrix"));
      back.className = "routing-back";
      back.dataset.refreshFocus = `${channel}-back`;
      back.addEventListener("click", () => matrix.select(selectedOutput, selectedInput).focus());
      panel.append(back);
      return { panel, title, gains };
    });
    function showSelection(focus = false) {
      matrix.select(selectedOutput, selectedInput);
      panels.forEach(({ panel }, index) => { panel.hidden = index !== selectedOutput; });
      const { title, gains } = panels[selectedOutput];
      title.textContent = `${channelLabel(channels, inputIds[selectedInput])} → ${channelLabel(channels, outputIds[selectedOutput])}`;
      gains.forEach((gain, index) => { gain.hidden = index !== selectedInput; });
      if (focus) title.focus();
    }
    showSelection();
    enableForms(grid);
  }

  return function showRouting() {
    const token = beginView();
    routingControls.replaceChildren();
    if (liveConsole) {
      manualRead(routingControls, t("Read routing matrix"), token, async (content) => {
        const grid = element("div", "routing-layout");
        await populateRouting(grid, device.channels, token);
        content.append(grid);
      }, cachedSettings);
      return;
    }
    reloadButton(routingControls, showRouting);
    const result = status(routingControls);
    const grid = element("div", "routing-layout");
    routingControls.append(grid);
    feedback(result, "pending", t("Reading routing matrix…"));
    void queueTask(async () => {
      if (!sameView(token)) return;
      try {
        const channels = await readDeviceStatus();
        if (!sameView(token)) return;
        await populateRouting(grid, channels, token);
        if (sameView(token)) feedback(result, "", "");
      } catch (error) {
        if (sameView(token)) feedback(result, "error", t("Read failed · {0}", error.message));
      }
    });
  };
}
