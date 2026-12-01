import { formatMessage, language } from "./i18n.js";
import { compileSurface } from "./surface-layout.js";

const messages = {
  "Published control surfaces": "Veröffentlichte Bedienoberflächen",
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
  "Surface grants": "Oberflächenfreigaben",
  "First surface": "Erste Bedienoberfläche",
  "Choose a surface or assign one later": "Oberfläche auswählen oder später zuweisen",
  "Publish a surface to grant access to this account.": "Veröffentliche eine Oberfläche, um sie für dieses Konto freizugeben.",
  "Assigned surfaces": "Freigegebene Oberflächen",
  "Staff account": "Mitarbeiterkonto",
  "Choose a staff account": "Mitarbeiterkonto auswählen",
  "Control surface": "Bedienoberfläche",
  "Allowed elements": "Erlaubte Elemente",
  "Save grant": "Freigabe speichern",
  "Revoke this surface": "Diese Oberfläche entziehen",
  "Add a Control surfaces account to assign published surfaces.": "Lege ein Konto mit der Rolle Bedienoberflächen an, um Oberflächen zuzuweisen.",
  "Choose at least one element for this account.": "Wähle mindestens ein Element für dieses Konto aus.",
  "The selected area does not include every DSP channel used by the surface.": "Der gewählte Bereich umfasst nicht alle DSP-Kanäle der Oberfläche.",
  "The surface is bound to another DSP.": "Die Bedienoberfläche ist an einen anderen DSP gebunden.",
  "Surface published.": "Oberfläche veröffentlicht.",
  "Surface deleted.": "Oberfläche gelöscht.",
  "Grant saved.": "Freigabe gespeichert.",
  "Grant revoked.": "Freigabe entzogen.",
  "Could not load control surfaces.": "Die Bedienoberflächen konnten nicht geladen werden.",
  "The JSON file is larger than 64 KiB.": "Die JSON-Datei ist größer als 64 KiB.",
  "Invalid surface JSON, widget policy or area channels.": "Das JSON, die Elementregeln oder die Bereichskanäle sind ungültig.",
  "The surface or widget policy exceeds its size limit.": "Die Oberfläche oder ihre Elementregeln sind zu groß.",
  "The published surface limit has been reached.": "Die maximale Anzahl veröffentlichter Oberflächen ist erreicht.",
  "Select a surface account and valid widget IDs.": "Wähle ein Oberflächenkonto und gültige Elemente aus.",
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

function selectedWidgets(checks) {
  return [...checks.querySelectorAll("input:checked")].map(checkbox => checkbox.value);
}

export function mountFirstSurface(root) {
  const select = el("select");
  const field = labelled("First surface", select);
  const hint = el("small", "Publish a surface to grant access to this account.");
  const elements = el("fieldset");
  const checks = el("div", undefined, "surface-grant-elements");
  elements.append(el("legend", "Allowed elements"), checks);
  root.append(hint, field, elements);
  field.hidden = elements.hidden = true;
  let records = [];

  function draw(widgets) {
    const record = records.find(item => item.id === select.value);
    elements.hidden = !record;
    widgetChoices(checks, record, widgets);
  }
  select.addEventListener("change", () => draw());
  return {
    setSurfaces(surfaces) {
      const widgets = selectedWidgets(checks);
      records = surfaces;
      options(select, "Choose a surface or assign one later", records.map(item => [item.id, item.surface.name]));
      field.hidden = !records.length;
      hint.hidden = Boolean(records.length);
      draw(widgets);
    },
    reset() {
      select.value = "";
      draw();
    },
    selection() {
      if (select.value) return { id: select.value, widgets: selectedWidgets(checks) };
    },
  };
}

export function mountSurfaceAdmin(root, { account, openLogin, onSurfaces = () => {} }) {
  const publishForm = el("form", undefined, "account-editor");
  const grantForm = el("form", undefined, "account-editor");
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
  publishForm.append(el("h3", "Published control surfaces"), labelled("Select a published surface", published),
    labelled("Area", area), labelled("Surface JSON", input), file, publisherActions);

  const member = el("select");
  const granted = el("select");
  member.required = granted.required = true;
  const checks = el("div", undefined, "surface-grant-elements");
  const assignments = el("ul", undefined, "account-list");
  assignments.setAttribute("aria-label", tr("Assigned surfaces"));
  const elements = el("fieldset");
  elements.append(el("legend", "Allowed elements"), checks);
  const save = action("Save grant", "submit");
  const revoke = action("Revoke this surface");
  const grantsActions = el("div", undefined, "account-actions");
  grantsActions.append(save, revoke);
  const hint = el("p", "Add a Control surfaces account to assign published surfaces.", "account-muted");
  const grantTitle = el("h3", "Surface grants");
  grantTitle.tabIndex = -1;
  grantForm.append(grantTitle, hint, labelled("Staff account", member),
    assignments, labelled("Control surface", granted), elements, grantsActions);
  const columns = el("div", undefined, "account-columns surface-admin-forms");
  const feedback = el("p", undefined, "account-feedback");
  feedback.setAttribute("role", "status");
  columns.append(publishForm, grantForm);
  root.replaceChildren(columns, feedback);
  root.hidden = false;

  let users = [], areas = [], records = [], grants = [], busy = false, running;
  const picked = () => records.find(record => record.id === published.value);
  const assigned = () => grants.find(item => item.username === member.value && item.surface === granted.value);

  function show(message, error = false) {
    feedback.textContent = tr(message);
    feedback.dataset.state = error ? "error" : "";
  }

  function updateButtons() {
    for (const control of [published, area, input, openFile, member, granted, elements]) control.disabled = busy;
    for (const button of assignments.querySelectorAll("button")) button.disabled = busy;
    publish.disabled = busy || !areas.length;
    remove.disabled = busy || !picked();
    save.disabled = busy || !member.value || !granted.value || !checks.querySelector("input:checked");
    revoke.disabled = busy || !assigned();
    hint.hidden = users.some(user => user.role === "surface");
  }

  function showGrant(widgets = assigned()?.widgets) {
    const record = records.find(item => item.id === granted.value);
    assignments.replaceChildren(...grants.filter(item => item.username === member.value).flatMap(item => {
      const surface = records.find(entry => entry.id === item.surface);
      if (!surface) return [];
      const row = el("li");
      const edit = action("");
      edit.textContent = surface.surface.name;
      edit.addEventListener("click", () => { granted.value = item.surface; showGrant(); });
      row.append(edit);
      return [row];
    }));
    widgetChoices(checks, record, widgets);
    updateButtons();
  }

  function editPublished() {
    const record = picked();
    options(area, "Choose an area", areas.map(item => [item.id, item.name]), record?.area);
    input.value = record ? JSON.stringify(record.surface, null, 2) : "";
    updateButtons();
  }

  async function load() {
    const [surfaces, access] = await Promise.all([account("surfaces"), account("surface-grants")]);
    if (!Array.isArray(surfaces.surfaces) || !Array.isArray(access.grants)) throw new Error("Could not load control surfaces.");
    records = surfaces.surfaces;
    grants = access.grants;
    onSurfaces(records);
    const choices = records.map(item => [item.id, item.surface.name]);
    options(published, "New published surface", choices);
    options(granted, "Select a published surface", choices);
    showGrant();
    updateButtons();
  }

  function run(work, success) {
    if (busy) return;
    busy = true;
    show("");
    updateButtons();
    running = (async () => {
      try {
        await work();
        if (success) show(success);
      } catch (error) {
        if (error.httpStatus === 401) openLogin();
        else show(error.message, true);
      } finally {
        busy = false;
        updateButtons();
      }
    })();
    return running;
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
      await load();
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
      await load();
      editPublished();
    }, "Surface deleted.");
  });

  grantForm.addEventListener("submit", event => {
    event.preventDefault();
    const widgets = selectedWidgets(checks);
    if (!widgets.length) return show("Choose at least one element for this account.", true);
    void run(async () => {
      await account("surface-grants", { action: "save", username: member.value, id: granted.value, widgets: widgets.join(",") });
      await load();
    }, "Grant saved.");
  });

  revoke.addEventListener("click", () => void run(async () => {
    await account("surface-grants", { action: "delete", username: member.value, id: granted.value });
    await load();
  }, "Grant revoked."));

  published.addEventListener("change", editPublished);
  member.addEventListener("change", () => showGrant());
  granted.addEventListener("change", () => showGrant());
  checks.addEventListener("change", updateButtons);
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

  async function setAccountData(data) {
    ({ users, areas } = data);
    options(area, "Choose an area", areas.map(item => [item.id, item.name]));
    options(member, "Choose a staff account", users.filter(user => user.role === "surface")
      .map(user => [user.username, user.username]));
    showGrant();
    if (busy) await running;
    await run(load);
  }

  function focusGrant(username, draft) {
    member.value = username;
    if (!member.value) return;
    granted.value = draft?.id ?? grants.find(item => item.username === username)?.surface ?? "";
    showGrant(draft?.widgets);
    grantTitle.focus();
  }

  return { setAccountData, focusGrant };
}
