import { gainFader } from "./db-fader.js";
import { t } from "./i18n.js";
import { button, element, makeField } from "./settings-fields.js";

function channelMute() {
  const label = element("div", "setting-choices strip-mute");
  const field = element("input");
  field.type = "hidden";
  const toggle = button("", "submit");
  toggle.setAttribute("aria-label", t("Mute"));
  label.append(field, toggle);
  return { label, field, showSelected(value) {
    const muted = value === "on";
    toggle.value = muted ? "off" : "on";
    toggle.setAttribute("aria-pressed", String(muted));
    toggle.dataset.icon = muted ? "mute" : "speaker";
    toggle.textContent = muted ? t("Muted") : t("Sound on");
  } };
}

function channelName(spec, setName) {
  const { label: editor, field } = makeField(spec);
  const label = element("div", "strip-name-control");
  const edit = button("✎");
  edit.title = t("Rename channel");
  edit.setAttribute("aria-label", edit.title);
  editor.hidden = true;
  label.append(edit, editor);
  let confirmed;
  edit.addEventListener("click", () => {
    edit.hidden = true;
    editor.hidden = false;
    field.focus();
    field.select();
  });
  function close() {
    editor.hidden = true;
    edit.hidden = false;
  }
  field.addEventListener("blur", () => {
    if (field.validity.valid) close();
  });
  field.addEventListener("keydown", event => {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      field.value = confirmed;
      field.dispatchEvent(new Event("input", { bubbles: true }));
      close();
      edit.focus();
    } else if (event.key === "Enter" && field.reportValidity()) {
      // Blur commits a changed text field through the standard form once.
      event.preventDefault();
      event.stopPropagation();
      field.blur();
      if (!edit.matches(":disabled")) edit.focus();
    }
  });
  return { label, field, showSelected(value) { confirmed = value; setName(value); } };
}

export function createChannelStrip(root, channel, bank, version) {
  root.classList.add("channel-strip", bank + "-strip");
  const header = element("header", "strip-header");
  const identity = element("div", "strip-identity");
  const port = element("span", "strip-port", channel);
  port.dataset.icon = bank;
  const title = element("h3", "strip-name", channel);
  const nameRow = element("div", "strip-name-row");
  nameRow.append(title);
  identity.append(port, nameRow);
  header.append(identity);
  const parameters = element("div", "strip-parameters");
  root.append(header, parameters);

  function setName(name) {
    const named = typeof name === "string" && name.trim() && name !== channel;
    const text = named ? name : channel;
    if (title.textContent !== text) title.textContent = text;
    port.hidden = !named;
  }
  return {
    setName,
    place(panel, op) {
      if (op === "mute") header.append(panel);
      else if (op === "name") nameRow.append(panel);
      else if (op === "gain") root.insertBefore(panel, parameters);
      else parameters.append(panel);
    },
    control(op, spec) {
      if (op === "mute") return channelMute();
      if (op === "gain") return gainFader(spec, version);
      if (op === "name") return channelName(spec, setName);
      return makeField(spec);
    },
  };
}
