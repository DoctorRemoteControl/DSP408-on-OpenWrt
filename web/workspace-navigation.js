import { t } from "./i18n.js";
import { button, element } from "./settings-fields.js";

export function createChannelTab(id) {
  const tab = button("");
  tab.dataset.channelTab = id;
  tab.setAttribute("aria-controls", "channel-tools");
  const name = element("span", "channel-tab-name", id);
  const gain = element("span", "channel-tab-gain", "—");
  const meter = element("span", "channel-tab-meter");
  name.id = "channel-tab-name-" + id;
  tab.setAttribute("aria-labelledby", name.id);
  meter.setAttribute("aria-hidden", "true");
  tab.append(name, gain, meter);
  let current = false;
  let level;
  function describe() {
    const available = current && level !== undefined;
    meter.toggleAttribute("data-current", available);
    const reading = available ? t("Level") + " " + level : t("No current level");
    const text = t("Gain") + " " + gain.textContent + " · " + reading;
    if (tab.getAttribute("aria-description") !== text) tab.setAttribute("aria-description", text);
  }
  describe();
  return {
    tab,
    setName(label) {
      if (name.textContent !== label) name.textContent = label;
      if (tab.title !== label) tab.title = label;
    },
    setGain(value) {
      if (gain.textContent === value) return;
      gain.textContent = value;
      describe();
    },
    setLevel(text, width) {
      if (meter.style.getPropertyValue("--level") !== width) meter.style.setProperty("--level", width);
      if (level === text) return;
      level = text;
      describe();
    },
    setCurrent(value) {
      current = value;
      describe();
    },
  };
}

// The same navigation buttons serve the desktop sidebar and the modal phone menu.
export function mountWorkspaceNavigation(syncNavigation) {
  const nav = document.getElementById("workspace-nav");
  const slot = document.getElementById("sidebar-slot");
  const drawer = document.getElementById("navigation-drawer");
  const menu = document.getElementById("navigation-menu");
  const heading = document.getElementById("workspace-heading");
  const workspace = document.getElementById("workspace-content");
  const narrow = matchMedia("(max-width: 700px)");
  let expandedBank;
  const activeItem = () => nav.querySelector('[data-channel-tab][aria-current]') ?? nav.querySelector('[aria-current]');

  function placeNavigation() {
    const focused = document.activeElement;
    const navigating = drawer.open || nav.contains(focused);
    if (drawer.open) drawer.close();
    (narrow.matches ? drawer : slot).append(nav);
    menu.setAttribute("aria-expanded", "false");
    if (navigating) {
      const target = narrow.matches ? menu : activeItem();
      (target ?? heading).focus({ preventScroll: true });
    }
  }
  narrow.addEventListener("change", placeNavigation);
  placeNavigation();

  menu.addEventListener("click", () => {
    expandedBank = nav.querySelector("[data-group][aria-current]")?.dataset.group;
    drawer.showModal();
    menu.setAttribute("aria-expanded", "true");
    syncNavigation();
    activeItem()?.focus();
  });
  document.getElementById("navigation-close").addEventListener("click", () => drawer.close());
  drawer.addEventListener("click", event => {
    if (event.target !== drawer) return;
    const rect = drawer.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) drawer.close();
  });
  drawer.addEventListener("close", () => {
    if (drawer.open) return;
    menu.setAttribute("aria-expanded", "false");
    syncNavigation();
  });
  menu.disabled = false;
  return {
    get open() { return drawer.open; },
    get expandedBank() { return expandedBank; },
    browse(bank) {
      expandedBank = bank;
      syncNavigation();
    },
    title(label) {
      if (heading.textContent !== label) heading.textContent = label;
    },
    focus() { heading.focus({ preventScroll: true }); },
    selected() {
      if (drawer.open) {
        drawer.close();
        heading.focus({ preventScroll: true });
      }
      if (workspace.getBoundingClientRect().top < 0) workspace.scrollIntoView({ block: "start" });
    },
  };
}
