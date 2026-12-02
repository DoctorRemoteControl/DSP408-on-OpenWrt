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
