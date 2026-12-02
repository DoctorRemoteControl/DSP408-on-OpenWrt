import { dbInRange, storedDbStep } from "./db-steps.js";
import { t } from "./i18n.js";
import { button, channelLabel, displayDecimal, element, feedback, numberField, status } from "./settings-fields.js";

export const matrixGainField = (input) => ({
  ...numberField(`${input} (dB)`, -60, 0), storedDb: db => storedDbStep(db, "matrix"),
});

function sameValues(left, right) {
  return left.length === right.length && left.every((value, i) => value === right[i]);
}

function addHeading(row, label, name, scope) {
  const th = element("th", "", label);
  th.scope = scope;
  if (name && name !== label) {
    th.append(element("span", "routing-alias", name));
    th.title = label + " · " + name;
  }
  row.append(th);
}

export function mountRoutingMatrix(grid, { device, settings, channels, token, initial, readMatrix, invalidateRead }) {
  const { inputIds, outputIds } = device;
  let snapshot = initial;
  let pending;
  let editing;
  const cells = [];
  const table = element("table", "routing-table");
  table.createCaption().textContent = t("Confirmed routes and gain (dB)");
  const head = table.createTHead().insertRow();
  addHeading(head, t("Output"), "", "col");
  inputIds.forEach(input => addHeading(head, input, channels.get(input)?.name?.trim(), "col"));
  const body = table.createTBody();
  grid.append(table);
  const notice = status(grid, "control-feedback routing-feedback");

  function allowed(cell, operation) {
    const row = snapshot?.rows[cell.out];
    if (!row || device.targetIdentity === null || !device.writableStatus() || !settings.settingSupported(operation, cell.output)) return false;
    return row.switches.every(value => value !== null) &&
      (!settings.settingSupported("matrix-gain", cell.output) || row.values.every(value => value !== null));
  }

  function updateAccess() {
    for (const cell of cells) {
      cell.route.disabled = Boolean(pending) || !allowed(cell, "route");
      cell.level.disabled = Boolean(pending) || !allowed(cell, "matrix-gain");
    }
  }

  function render() {
    for (const cell of cells) {
      const row = snapshot?.rows[cell.out];
      const enabled = row?.switches[cell.index];
      const gain = row?.values[cell.index];
      const isPending = cell === pending?.cell;
      const state = enabled == null ? t("Unknown") : enabled ? t("On") : t("Off");
      cell.td.setAttribute("aria-busy", String(isPending));
      cell.route.dataset.enabled = enabled == null ? "unknown" : String(enabled);
      cell.route.setAttribute("aria-pressed", enabled == null ? "mixed" : String(enabled));
      cell.route.textContent = isPending && pending.op === "route" ? t("Switching…") : state;
      cell.route.setAttribute("aria-label", cell.label + " · " + cell.route.textContent);
      const db = gain == null ? "—" : displayDecimal(gain) + " dB";
      cell.level.textContent = isPending && pending.op === "matrix-gain" ? t("Saving…") : db;
      cell.level.setAttribute("aria-label", cell.gainLabel + " · " + cell.level.textContent);
    }
    updateAccess();
  }

  function report(cell, state, message) {
    feedback(notice, state, cell.label + " · " + message);
  }

  function write(cell, op, args, matchesReadback, focusAfter) {
    if (pending || !grid.isConnected || !settings.sameView(token) || !allowed(cell, op)) return;
    const baseline = snapshot;
    const target = device.targetIdentity;
    const mounted = () => grid.isConnected && settings.sameView(token);
    const currentView = () => mounted() && target === device.targetIdentity;
    pending = { cell, op };
    render();
    report(cell, "pending", op === "route" ? t("Switching…") : t("Saving…"));
    void device.queueTask(async () => {
      let failure;
      try {
        if (!currentView()) return;
        // An unversioned transport still needs the entire output mask. Compare its
        // latest row to what the operator saw before composing a replacement.
        if (!baseline.settingsVersion) {
          snapshot = await readMatrix();
          const before = baseline.rows[cell.out], now = snapshot.rows[cell.out];
          if (!sameValues(before.switches, now.switches) || !sameValues(before.values, now.values)) {
            report(cell, "error", t("The routing row changed. Check its current values."));
            return;
          }
        }
        if (!currentView()) return;
        if (!allowed(cell, op)) {
          report(cell, "error", t("Channel settings are not ready"));
          return;
        }
        try {
          await device.postSetting(op, cell.output, args, baseline.settingsVersion);
        } catch (error) {
          failure = error;
          device.handleWriteError?.(error);
        }
        if (!currentView()) return;
        snapshot = await readMatrix();
        if (!currentView()) return;
        if (failure) report(cell, "error", t("Change could not be confirmed · {0}", failure.message));
        else if (matchesReadback(snapshot.rows[cell.out])) report(cell, "success", t("Change confirmed"));
        else report(cell, "error", t("The DSP reports a different value. Check the matrix."));
      } catch (error) {
        if (currentView()) {
          snapshot = undefined;
          invalidateRead?.();
          const message = failure ? t("{0} · Readback failed · {1}", failure.message, error.message) : t("Read failed · {0}", error.message);
          report(cell, "error", message);
        }
      } finally {
        pending = undefined;
        if (mounted()) {
          if (target !== device.targetIdentity) {
            snapshot = undefined;
            invalidateRead?.();
            report(cell, "error", t("The DSP settings snapshot is unavailable"));
          }
          render();
          if (focusAfter && document.activeElement === document.body) focusAfter.focus({ preventScroll: true });
        }
      }
    });
  }

  function toggle(cell) {
    if (!allowed(cell, "route") || pending) return;
    const switches = snapshot.rows[cell.out].switches.slice();
    switches[cell.index] = !switches[cell.index];
    const mask = inputIds.filter((_, i) => switches[i]).join("+") || "off";
    write(cell, "route", [mask], row => sameValues(switches, row.switches), cell.route);
  }

  function openGain(cell) {
    if (editing || pending || !allowed(cell, "matrix-gain")) return;
    const spec = matrixGainField(cell.input);
    const original = snapshot.rows[cell.out].values[cell.index];
    const input = element("input", "routing-gain-input");
    Object.assign(input, { type: "number", min: spec.min, max: spec.max, step: spec.step,
      inputMode: "decimal", required: true, value: original });
    input.setAttribute("aria-label", cell.gainLabel + " (dB)");
    editing = input;
    cell.level.hidden = true;
    cell.td.append(input);
    input.focus({ preventScroll: true });
    input.select();

    function finish(commit, keyboard) {
      if (editing !== input) return;
      const valid = input.validity.valid && dbInRange(input.value, spec.min, spec.max);
      if (commit && !valid) {
        report(cell, "error", t("Enter a gain between −60 and 0 dB."));
        if (keyboard) { input.reportValidity(); return; }
      }
      const db = spec.storedDb(input.value);
      editing = undefined;
      input.remove();
      cell.level.hidden = false;
      if (keyboard) cell.level.focus({ preventScroll: true });
      if (commit && valid && db !== Number(original)) {
        const switches = snapshot?.rows[cell.out].switches;
        write(cell, "matrix-gain", [cell.input, String(db)], row =>
          sameValues(switches, row.switches) && row.values[cell.index] !== null && Number(row.values[cell.index]) === db,
          keyboard ? cell.level : undefined);
      }
    }
    input.addEventListener("input", () => input.toggleAttribute("data-routing-draft", input.value !== original));
    input.addEventListener("blur", () => finish(true, false));
    input.addEventListener("keydown", event => {
      if (event.key !== "Escape" && event.key !== "Enter") return;
      event.preventDefault();
      event.stopPropagation();
      finish(event.key === "Enter", true);
    });
  }

  outputIds.forEach((output, out) => {
    const row = body.insertRow();
    addHeading(row, output, channels.get(output)?.name?.trim(), "row");
    inputIds.forEach((input, index) => {
      const td = row.insertCell();
      td.dataset.input = input;
      td.dataset.output = output;
      const label = channelLabel(channels, input) + " → " + channelLabel(channels, output);
      const route = button("");
      route.className = "routing-point";
      route.dataset.refreshFocus = output + "-" + input;
      const level = button("");
      level.className = "routing-level";
      level.dataset.refreshFocus = route.dataset.refreshFocus + "-gain";
      const cell = { td, input, output, index, out, route, level, label, gainLabel: t("Crosspoint gain") + " · " + label };
      route.addEventListener("click", () => toggle(cell));
      level.addEventListener("click", () => openGain(cell));
      td.append(route, level);
      cells.push(cell);
    });
  });
  render();
  return updateAccess;
}
