import { formatMessage, language } from "./i18n.js";
import { compileSurface } from "./surface-layout.js";

const messages = {
  "New published surface": "Neue veröffentlichte Oberfläche",
  "Select a published surface": "Veröffentlichte Oberfläche auswählen",
  "Publish surface": "Oberfläche veröffentlichen",
  "Surface JSON": "JSON der Bedienoberfläche",
  "Open surface JSON file": "JSON-Datei öffnen",
  "Choose an area": "Bereich auswählen",
  "Area": "Bereich",
  "Delete surface": "Oberfläche löschen",
  "Delete surface {0} and its grants?": "Oberfläche {0} und ihre Freigaben löschen?",
  "Replace the published surface {0}? Existing grants for matching elements still apply.": "Veröffentlichte Oberfläche {0} ersetzen? Freigaben für Elemente mit derselben ID gelten weiterhin.",
  "Could not load control surfaces.": "Die Bedienoberflächen konnten nicht geladen werden.",
  "Publish a surface to grant access to this account.": "Veröffentliche eine Oberfläche, um sie für dieses Konto freizugeben.",
  "The selected area does not include every DSP channel used by the surface.": "Der gewählte Bereich umfasst nicht alle DSP-Kanäle der Oberfläche.",
  "The surface is bound to another DSP.": "Die Bedienoberfläche ist an einen anderen DSP gebunden.",
  "Surface published.": "Oberfläche veröffentlicht.",
  "Surface deleted.": "Oberfläche gelöscht.",
  "Could not update the surface.": "Die Bedienoberfläche konnte nicht aktualisiert werden.",
  "The JSON file is larger than 64 KiB.": "Die JSON-Datei ist größer als 64 KiB.",
  "Invalid surface JSON, widget policy or area channels.": "Das JSON, die Elementregeln oder die Bereichskanäle sind ungültig.",
  "The surface or widget policy exceeds its size limit.": "Die Oberfläche oder ihre Elementregeln sind zu groß.",
  "The published surface limit has been reached.": "Die maximale Anzahl veröffentlichter Oberflächen ist erreicht.",
};

const tr = (message, ...values) => formatMessage(language === "de" ? messages[message] ?? message : message, values);

function el(tag, label, className) {
  const node = document.createElement(tag);
  if (label !== undefined) node.textContent = tr(label);
  if (className) node.className = className;
  return node;
}

function labelled(title, control) {
  const label = el("label");
  control.setAttribute("aria-label", tr(title));
  label.append(el("span", title), control);
  return label;
}

function action(label, type = "button") {
  const button = el("button", label);
  button.type = type;
  return button;
}

function options(select, placeholder, items, selected = select.value) {
  const empty = el("option", placeholder);
  empty.value = "";
  select.replaceChildren(empty, ...items.map(([value, name]) => {
    const item = el("option");
    item.value = value;
    item.textContent = name;
    return item;
  }));
  select.value = items.some(([value]) => value === selected) ? selected : "";
}

function widgetChoices(checks, record, selected = []) {
  const allowed = new Set(selected);
  checks.replaceChildren(...(record?.surface.widgets ?? []).map(widget => {
    const checkbox = el("input");
    checkbox.type = "checkbox";
    checkbox.value = widget.id;
    checkbox.checked = allowed.has(widget.id);
    const label = el("label", undefined, "account-check");
    const text = el("span");
    text.textContent = widget.label;
    label.append(checkbox, text);
    return label;
  }));
}

// A change is one user's complete widget selection for one published surface.
export function mountUserGrants(root) {
  let records = null, grants = [], username = "";
  const groups = new Map();

  function savedWidgets(id) {
    return grants.find(grant => grant.username === username && grant.surface === id)?.widgets ?? [];
  }

  function changes() {
    const changed = [];
    for (const [id, checks] of groups) {
      const saved = new Set(savedWidgets(id));
      const inputs = [...checks.querySelectorAll("input")];
      if (inputs.some(input => input.checked !== saved.has(input.value))) {
        changed.push({ id, widgets: inputs.filter(input => input.checked).map(input => input.value) });
      }
    }
    return changed;
  }

  function render(draft = []) {
    groups.clear();
    root.replaceChildren();
    if (!records?.length) {
      root.append(el("small", records ? "Publish a surface to grant access to this account." : "Could not load control surfaces."));
      return;
    }
    for (const record of records) {
      const group = el("fieldset", undefined, "user-grant-group");
      const legend = el("legend");
      legend.textContent = record.surface.name;
      const checks = el("div", undefined, "surface-grant-elements");
      widgetChoices(checks, record, draft.find(change => change.id === record.id)?.widgets ?? savedWidgets(record.id));
      group.append(legend, checks);
      root.append(group);
      groups.set(record.id, checks);
    }
  }

  return {
    edit(name) { username = name; render(); },
    setCatalog(surfaces, access) {
      const draft = changes();
      records = surfaces;
      grants = access;
      render(draft);
    },
    changes,
    saved(name, { id, widgets }) {
      username = name;
      grants = grants.filter(grant => grant.username !== name || grant.surface !== id);
      if (widgets.length) grants.push({ username: name, surface: id, widgets });
    },
    assignedAreas(name) {
      const ids = grants.filter(grant => grant.username === name).map(grant => grant.surface);
      return [...new Set((records ?? []).filter(record => ids.includes(record.id)).map(record => record.area))];
    },
  };
}

export function mountSurfaceAdmin(root, { account, openLogin, reloadCatalog }) {
  const publishForm = el("form", undefined, "account-editor surface-admin-forms");
  const published = el("select");
  const area = el("select");
  area.required = true;
  const input = el("textarea");
  input.required = true;
  input.rows = 10;
  input.spellcheck = false;
  const file = el("input");
  file.type = "file";
  file.accept = ".json,application/json";
  file.hidden = true;
  const openFile = action("Open surface JSON file");
  const publish = action("Publish surface", "submit");
  const remove = action("Delete surface");
  const publisherActions = el("div", undefined, "account-actions");
  publisherActions.append(openFile, publish, remove);
  publishForm.append(labelled("Select a published surface", published),
    labelled("Area", area), labelled("Surface JSON", input), file, publisherActions);
  const feedback = el("p", undefined, "account-feedback");
  feedback.setAttribute("role", "status");
  root.append(publishForm, feedback);

  let areas = [], records = [], busy = false;
  const picked = () => records.find(record => record.id === published.value);

  function show(message, error = false) {
    feedback.textContent = tr(message);
    feedback.dataset.state = error ? "error" : "";
  }

  function updateButtons() {
    for (const control of [published, area, input, openFile]) control.disabled = busy;
    publish.disabled = busy || !areas.length;
    remove.disabled = busy || !picked();
  }

  function editPublished() {
    const record = picked();
    options(area, "Choose an area", areas.map(item => [item.id, item.name]), record?.area);
    input.value = record ? JSON.stringify(record.surface, null, 2) : "";
    updateButtons();
  }

  async function run(work) {
    if (busy) return;
    busy = true;
    show("");
    updateButtons();
    try {
      await work();
    } catch (error) {
      if (error.httpStatus === 401) openLogin();
      else show(Object.hasOwn(messages, error.message) ? error.message : "Could not update the surface.", true);
    } finally {
      busy = false;
      updateButtons();
    }
  }

  publishForm.addEventListener("submit", event => {
    event.preventDefault();
    void run(async () => {
      const compiled = compileSurface(JSON.parse(input.value));
      const scope = areas.find(item => item.id === area.value);
      if (!scope) throw new Error("Choose an area");
      const channels = scope.channels.split(",");
      if (!channels.includes("*") && compiled.channels.some(channel => !channels.includes(channel)))
        throw new Error("The selected area does not include every DSP channel used by the surface.");
      if (compiled.requiredDevice && compiled.requiredDevice !== scope.device) throw new Error("The surface is bound to another DSP.");
      const { id } = compiled.surface;
      const json = JSON.stringify(compiled.surface);
      if (new TextEncoder().encode(json).length > 65536) throw new Error("The JSON file is larger than 64 KiB.");
      if (records.some(record => record.id === id) &&
          !confirm(tr("Replace the published surface {0}? Existing grants for matching elements still apply.", compiled.surface.name))) return;
      const policy = compiled.policy.map(rule => [rule.widget, rule.operation, rule.channel, rule.min, rule.max].join(",")).join("\n");
      await account("surfaces", { action: "save", id, area: scope.id, json, policy });
      await reloadCatalog();
      published.value = id;
      editPublished();
      show("Surface published.");
    });
  });

  remove.addEventListener("click", () => {
    const record = picked();
    if (!record || !confirm(tr("Delete surface {0} and its grants?", record.surface.name))) return;
    void run(async () => {
      await account("surfaces", { action: "delete", id: record.id });
      await reloadCatalog();
      editPublished();
      show("Surface deleted.");
    });
  });

  published.addEventListener("change", editPublished);
  openFile.addEventListener("click", () => file.click());
  file.addEventListener("change", () => {
    const selected = file.files[0];
    file.value = "";
    if (!selected) return;
    void run(async () => {
      if (selected.size > 65536) throw new Error("The JSON file is larger than 64 KiB.");
      input.value = await selected.text();
    });
  });

  updateButtons();
  return {
    setCatalog(surfaces, configuredAreas) {
      records = surfaces;
      areas = configuredAreas;
      options(published, "New published surface", records.map(item => [item.id, item.surface.name]));
      options(area, "Choose an area", areas.map(item => [item.id, item.name]));
      updateButtons();
    },
  };
}
