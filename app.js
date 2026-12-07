/* =========================================================================
   app.js - App shell
   Theme toggle, Overtime/Budget switch, and start-up. Loaded last.
   ========================================================================= */
const VIEW_KEY = "ot_tracker_view";
const OT_SUBTITLE = g("app-subtitle").textContent;

/* Theme: follows the system until you pick one, then remembers your choice */
function effectiveTheme() {
  const set = document.documentElement.getAttribute("data-theme");
  if (set) return set;
  return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}
function syncThemeButton() {
  const dark = effectiveTheme() === "dark";
  document.getElementById("theme-toggle-label").textContent = dark ? "Light" : "Dark";
  document.getElementById("theme-toggle").setAttribute("aria-label", dark ? "Switch to light mode" : "Switch to dark mode");
}
document.getElementById("theme-toggle").addEventListener("click", () => {
  const next = effectiveTheme() === "dark" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", next);
  try { localStorage.setItem("ot_tracker_theme", next); } catch (e) {}
  syncThemeButton();
});
syncThemeButton();

const VIEWS = ["overtime", "budget", "workout"];
function setView(view) {
  if (!VIEWS.includes(view)) view = "overtime";
  const budget = view === "budget", workout = view === "workout", overtime = view === "overtime";
  g("view-overtime").classList.toggle("hidden", !overtime);
  g("view-budget").classList.toggle("hidden", !budget);
  g("view-workout").classList.toggle("hidden", !workout);
  document.querySelectorAll(".vs-btn").forEach(b => b.setAttribute("aria-selected", String(b.dataset.view === view)));
  g("app-title").textContent = budget ? "Budget tracker" : workout ? "Workout tracker" : "Overtime tracker";
  g("app-subtitle").textContent = budget ? "Plan each cut-off's take-home: needs, wants and savings."
    : workout ? "Log your lifts and get progressive overload targets." : OT_SUBTITLE;
  g("rate-hourly").classList.toggle("hidden", !overtime);
  g("rate-ot").classList.toggle("hidden", !overtime);
  document.title = budget ? "Budget Tracker" : workout ? "Workout Tracker" : "Overtime & Cut-off Tracker";
  closeDatePicker();
  try { localStorage.setItem(VIEW_KEY, view); } catch (e) {}
  if (budget) { renderBudget(); resetBgForm(); }
  if (workout) renderWorkout();
}
document.querySelectorAll(".vs-btn").forEach(b => b.addEventListener("click", () => setView(b.dataset.view)));

// The budget asks to see a cut-off's pay breakdown in the overtime module.
document.addEventListener("budget:open-breakdown", (e) => {
  const key = e.detail.key;
  setView("overtime");
  if ([...els.cutoffFilter.options].some(o => o.value === key)) { els.cutoffFilter.value = key; renderRecords(key); }
  document.querySelector('.tab[data-tab="breakdown"]').click();
});

/* Init: reopen the module you were last in */
setView((() => { try { const v = localStorage.getItem(VIEW_KEY); return VIEWS.includes(v) ? v : "overtime"; } catch (e) { return "overtime"; } })());