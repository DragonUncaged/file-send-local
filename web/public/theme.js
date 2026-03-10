// Light or dark: the device's setting until the person picks one with the
// button, then that choice. This runs before the page is painted, so it never
// shows in the wrong colours first. For that it has to be a file of its own:
// the rest of the scripts wait for the page, and a Content-Security-Policy
// may refuse inline ones.
(() => {
  const device = matchMedia("(prefers-color-scheme: dark)");
  // Storage can be unavailable (private windows); a choice then lasts a visit.
  let choice = null;
  try {
    choice = localStorage.getItem("theme");
  } catch {
    // nothing to do
  }

  function apply() {
    const theme = choice === "dark" || choice === "light" ? choice : device.matches ? "dark" : "light";
    document.documentElement.dataset.theme = theme;
    // For the empty page the browser shows before the style sheet is there.
    document.querySelector('meta[name="color-scheme"]').content = theme;
    const button = document.getElementById("theme");
    if (!button) return; // the page is not that far yet
    const label = `Switch to ${theme === "dark" ? "light" : "dark"} mode`;
    button.setAttribute("aria-label", label);
    button.title = label;
  }

  apply();
  device.addEventListener("change", apply);
  document.addEventListener("DOMContentLoaded", () => {
    apply();
    document.getElementById("theme").addEventListener("click", () => {
      choice = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
      apply();
      try {
        localStorage.setItem("theme", choice);
      } catch {
        // nothing to do
      }
    });
  });
})();
