/* =========================================================================
   budget.js - Budget tracker (Needs / Wants / Savings)
   Reads each cut-off's take-home from overtime.js (summarizePeriod), keeps
   its own data under the ot_tracker_budget_* keys, and never writes to the
   overtime data. Loaded after overtime.js.
   ========================================================================= */
const BG_EXP_KEY = "ot_tracker_budget_expenses_v1";
const BG_SPLIT_KEY = "ot_tracker_budget_split_v1";
const BG_INC_KEY = "ot_tracker_budget_income_v1";
const BG_FUND_KEY = "ot_tracker_budget_funding_v1";
const BG_TRANS_KEY = "ot_tracker_budget_transfers_v1";
const BG_CATS = [
  { id: "needs", label: "Needs", hint: "Rent, food, bills, transport" },
  { id: "wants", label: "Wants", hint: "Eating out, shopping, fun" },
  { id: "savings", label: "Savings", hint: "Emergency fund, investments" },
];
function bgLoad(key, fallback) {
  try { const v = JSON.parse(localStorage.getItem(key)); return v == null ? fallback : v; }
  catch (e) { return fallback; }
}
function bgSave(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); }
  catch (e) { console.error("Could not save budget data:", e); }
}
let bgExpenses = bgLoad(BG_EXP_KEY, []);
let bgSplit = Object.assign({ needs: 50, wants: 30, savings: 20 }, bgLoad(BG_SPLIT_KEY, {}));
let bgIncome = bgLoad(BG_INC_KEY, {});   // cut-off key -> amount you actually received
let bgNextId = bgExpenses.reduce((m, e) => Math.max(m, e.id), 0) + 1;
// Extra money brought in when a cut-off is short: { id, cutoff_key, date, source, amount, note }
let bgFunding = bgLoad(BG_FUND_KEY, []);
let bgNextFundId = bgFunding.reduce((m, f) => Math.max(m, f.id), 0) + 1;
// Budget moved between categories in one cut-off: { id, cutoff_key, from, to, amount }
let bgTransfers = bgLoad(BG_TRANS_KEY, []);
let bgNextTransferId = bgTransfers.reduce((m, t) => Math.max(m, t.id), 0) + 1;
let bgDismissed = {};                      // "cutoffKey:category|total" -> shortage the user chose to skip (this session)
let bgCoverCtx = null;                     // what the open dialog is covering
const BG_SOURCES = { savings: "My savings", next: "Next cut-off's pay", loan: "Utang / loan", other: "Other" };
const BG_NOTE_KEY = "ot_tracker_budget_notes_v1";
const BG_NOTE_OPEN_KEY = "ot_tracker_budget_note_open_v1";
// Reminders of expenses to remember: { id, date (YYYY-MM-DD), name, amount }.
// Reminders are grouped per PAYDAY: a reminder belongs to the payday whose money pays for it.
// Payday 5th covers the 5th..19th, payday 20th covers the 20th..4th of next month.
// Inside a payday the reminders are listed by date.
let bgNotes = (() => {
  // Older reminders had no date: use their cut-off's first day (or, for the oldest ones, the current/next cut-off paid on the 5th/20th)
  const cur = getCutoffPeriod(new Date());
  const after = new Date(cur.end + "T00:00:00"); after.setDate(after.getDate() + 1);
  const next = getCutoffPeriod(after);
  return bgLoad(BG_NOTE_KEY, []).map(n => {
    const legacy = n.slot === "20" ? (cur.half === "first" ? cur : next) : (cur.half === "second" ? cur : next);
    return { id: n.id, date: n.date || (n.key ? n.key.split("_")[0] : legacy.start), name: n.name, amount: Number(n.amount) || 0 };
  });
})();
let bgNextNoteId = bgNotes.reduce((m, n) => Math.max(m, n.id), 0) + 1;
let bgKey = null;                          // selected cut-off
let bgFilter = "all";

function bgEsc(str) {
  return String(str).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function bgPeriod() {
  const ps = listRecentCutoffs();
  return ps.find(p => p.key === bgKey) || ps.find(p => p.key === getCutoffPeriod(new Date()).key);
}
function bgDefaultDate(period) {
  const t = toISODate(new Date());
  return t < period.start ? period.start : t > period.end ? period.end : t;
}
/* ---- Savings target: how much to save on each payday ---- */
const BG_GOAL_KEY = "ot_tracker_budget_goal_v1";   // { amount, start, end } (start/end are cut-off keys)
let bgGoal = bgLoad(BG_GOAL_KEY, null);
let bgGoalFill = true;                             // refill the inputs on the next render
const bgPeriodOfKey = key => getCutoffPeriod(new Date(key.split("_")[0] + "T00:00:00"));
const bgSum = list => round2(list.reduce((s, x) => s + x.amount, 0));

// Money that can go to savings on one payday, before any savings.
function bgAvailable(p) {
  const income = typeof bgIncome[p.key] === "number" ? bgIncome[p.key] : summarizePeriod(p).totals.net_pay;
  const extra = bgSum(bgFunding.filter(f => f.cutoff_key === p.key && f.source !== "savings"));
  const items = bgExpenses.filter(e => e.cutoff_key === p.key);
  const names = items.map(e => e.name.trim().toLowerCase());
  // A reminder already logged as an expense (same name) is counted only once.
  const pending = bgNotesIn(p).filter(n => {
    const i = names.indexOf(n.name.trim().toLowerCase());
    if (i >= 0) names.splice(i, 1);
    return i < 0;
  });
  return round2(income + extra - bgSum(items.filter(e => e.category !== "savings")) - bgSum(pending));
}

function bgGoalPlan() {
  if (!bgGoal) return null;
  const periods = [];
  for (let p = bgPeriodOfKey(bgGoal.start); p.start <= bgPeriodOfKey(bgGoal.end).start; p = nextPeriod(p)) periods.push(p);
  const savedIn = p => round2(
    bgSum(bgExpenses.filter(e => e.cutoff_key === p.key && e.category === "savings")) -
    bgSum(bgFunding.filter(f => f.cutoff_key === p.key && f.source === "savings")));   // money taken back out
  const saved = round2(periods.reduce((s, p) => s + savedIn(p), 0));
  const today = toISODate(new Date());
  const open = periods.filter(p => bgReminderWindow(p).end >= today);
  const rows = open.map(p => {
    const done = Math.max(0, savedIn(p));
    return { key: p.key, done, cap: Math.max(done, bgAvailable(p)) };
  });
  const need = round2(Math.max(0, bgGoal.amount - (saved - rows.reduce((s, r) => s + r.done, 0))));
  // Find one even amount per payday; paydays that can't afford it give less and the others give more.
  const at = level => rows.map(r => Math.min(r.cap, Math.max(r.done, level)));
  let lo = 0, hi = need;
  for (let i = 0; i < 50; i++) {
    const mid = (lo + hi) / 2;
    if (at(mid).reduce((s, v) => s + v, 0) < need) lo = mid; else hi = mid;
  }
  const plan = {};
  at(hi).forEach((v, i) => { plan[rows[i].key] = Math.ceil(v * 100 - 0.001) / 100 || 0; });   // "|| 0" avoids -0.00
  const short = round2(Math.max(0, need - rows.reduce((s, r) => s + r.cap, 0)));
  return { plan, saved, short, left: round2(Math.max(0, bgGoal.amount - saved)), count: open.length };
}

function renderBgGoal(info, period) {
  const today0 = toISODate(new Date());
  const list = listRecentCutoffs().filter(p => bgReminderWindow(p).end >= today0).reverse();   // no past paydays, soonest first
  if (bgGoalFill) {
    const today = toISODate(new Date());
    const now = list.findIndex(p => bgReminderWindow(p).end >= today);
    const start = bgGoal ? bgGoal.start : list[now].key;
    const end = bgGoal ? bgGoal.end : list[Math.min(now + 11, list.length - 1)].key;
    [["bg-goal-start", start], ["bg-goal-end", end]].forEach(([id, value]) => {
      const opts = list.some(p => p.key === value) ? list : [bgPeriodOfKey(value), ...list];
      g(id).innerHTML = opts.map(p => `<option value="${p.key}">Payday ${p.paydayLabel}</option>`).join("");
      g(id).value = value;
    });
    g("bg-goal-amt").value = bgGoal ? bgGoal.amount : "";
    bgGoalFill = false;
  }
  g("bg-goal-remove").classList.toggle("hidden", !bgGoal);
  g("bg-goal-track").classList.toggle("hidden", !info);
  g("bg-goal-pct").classList.toggle("hidden", !info);
  const status = g("bg-goal-status"), warn = g("bg-goal-warn");
  warn.textContent = "";
  if (!info) { status.textContent = "Set a savings target to see how much to save."; return; }
  const pct = Math.min(100, Math.max(0, Math.floor(info.saved / bgGoal.amount * 100)));
  g("bg-goal-bar").style.width = pct + "%";
  g("bg-goal-track").setAttribute("aria-valuenow", pct);
  g("bg-goal-pct").textContent = `${pct}% \u00b7 ${peso(info.saved)} of ${peso(bgGoal.amount)} target`;
  const added = bgSum(bgExpenses.filter(e => e.cutoff_key === period.key && e.category === "savings"));
  const toSave = round2(Math.max(0, (info.plan[period.key] || 0) - added));
  if (info.left === 0) status.textContent = "Target reached!";
  else if (period.key < bgGoal.start) status.textContent = `Saving starts on payday ${bgPeriodOfKey(bgGoal.start).paydayLabel}.`;
  else if (!(period.key in info.plan)) status.textContent = "No amount to save: this payday has passed or is outside your target dates.";
  else if (toSave === 0 && added > 0) status.textContent = `Done for payday ${period.paydayLabel}.`;
  else status.textContent = `Save ${peso(toSave)}${added > 0 ? " more" : ""} on payday ${period.paydayLabel}.`;
  if (info.left > 0 && !info.count) warn.textContent = `The end date has passed. You're ${peso(info.left)} short.`;
  else if (info.short > 0) warn.textContent = `Based on your expenses, you'll be ${peso(info.short)} short by the end date. Move the end date or lower the target.`;
}

g("bg-goal-save").addEventListener("click", () => {
  const amount = round2(parseFloat(g("bg-goal-amt").value));
  const start = g("bg-goal-start").value, end = g("bg-goal-end").value;
  if (!(amount > 0)) { bgToast("Enter a target amount above zero."); return; }
  if (end < start) { bgToast("The end payday must not be before the start."); return; }
  bgGoal = { amount, start, end };
  bgSave(BG_GOAL_KEY, bgGoal);
  bgGoalFill = true;
  renderBudget();
  bgToast("Savings target saved.");
});
g("bg-goal-remove").addEventListener("click", () => {
  if (!confirm("Remove this savings target? Your logged savings stay.")) return;
  bgGoal = null;
  bgSave(BG_GOAL_KEY, bgGoal);
  bgGoalFill = true;
  renderBudget();
});

// Everything the screen needs for one cut-off.
function bgNumbers(period) {
  const trackerPay = summarizePeriod(period).totals.net_pay;
  const override = bgIncome[period.key];
  const hasOverride = typeof override === "number";
  const income = hasOverride ? override : trackerPay;
  const items = bgExpenses.filter(e => e.cutoff_key === period.key);
  const used = { needs: 0, wants: 0, savings: 0 };
  items.forEach(e => { used[e.category] = round2((used[e.category] || 0) + e.amount); });
  const spent = round2(used.needs + used.wants + used.savings);
  const funds = bgFunding.filter(f => f.cutoff_key === period.key);
  const fundTotal = round2(funds.reduce((sum, f) => sum + f.amount, 0));
  const left = round2(income + fundTotal - spent);   // money available minus money spent
  const transfers = bgTransfers.filter(t => t.cutoff_key === period.key);
  const base = {}, budgets = {}, catLeft = {};
  const goalInfo = bgGoalPlan();
  const planned = goalInfo && goalInfo.left > 0 ? goalInfo.plan[period.key] : undefined;
  BG_CATS.forEach(c => {
    base[c.id] = round2(Math.max(income, 0) * (Number(bgSplit[c.id]) || 0) / 100);
    if (c.id === "savings" && planned !== undefined) base[c.id] = planned;   // the target replaces the %
    let b = base[c.id];
    transfers.forEach(t => { if (t.to === c.id) b += t.amount; if (t.from === c.id) b -= t.amount; });
    funds.forEach(f => { if (f.category === c.id) b += f.amount; });
    budgets[c.id] = round2(b);
    catLeft[c.id] = round2(budgets[c.id] - used[c.id]);
  });
  return { trackerPay, hasOverride, income, items, used, funds, fundTotal, spent, left, transfers, base, budgets, catLeft, goalInfo, planned };
}
function bgToast(msg) {
  const el = g("bg-toast");
  el.textContent = msg;
  clearTimeout(bgToast._t);
  bgToast._t = setTimeout(() => { el.textContent = ""; }, 2200);
}

function renderBudget() {
  const periods = listRecentCutoffs();
  const curKey = getCutoffPeriod(new Date()).key;
  if (!bgKey || !periods.some(p => p.key === bgKey)) {
    bgKey = (els.cutoffFilter.value && periods.some(p => p.key === els.cutoffFilter.value)) ? els.cutoffFilter.value : curKey;
  }
  const todayISO = toISODate(new Date());
  const sel = g("bg-cutoff");
  sel.innerHTML = periods.map(p => {
    const tag = p.key === curKey ? " \u00b7 current" : p.start > todayISO ? " \u00b7 upcoming" : "";
    return `<option value="${p.key}">${p.label} (payday ${p.paydayLabel})${tag}</option>`;
  }).join("");
  sel.value = bgKey;

  const period = periods.find(p => p.key === bgKey);
  const upcoming = period.start > todayISO;
  const { trackerPay, hasOverride, income, items, used, funds, fundTotal, spent, left, transfers, base, budgets, catLeft, goalInfo, planned } = bgNumbers(period);
  renderBgGoal(goalInfo, period);

  // --- Take-home panel
  g("bg-sub").textContent = `Payday ${period.paydayLabel}` + (upcoming ? " \u00b7 upcoming" : "");
  g("bg-income-label").textContent = hasOverride ? "Take-home (your amount)" : upcoming ? "Projected take-home" : "Take-home from overtime tracker";
  g("bg-income").textContent = peso(income);
  g("bg-income-note").textContent = hasOverride
    ? `Overtime tracker says ${peso(trackerPay)} for this cut-off.`
    : `Pulled live from ${period.label} in the overtime tracker.`;
  const fn = g("bg-funds-note");
  fn.textContent = fundTotal > 0 ? `+ ${peso(fundTotal)} extra funds (${[...new Set(funds.map(f => BG_SOURCES[f.source]))].join(", ")})` : "";
  fn.classList.toggle("hidden", fundTotal <= 0);
  g("bg-cover").classList.toggle("hidden", left >= 0);
  g("bg-cover").textContent = `Short by ${peso(Math.abs(left))}. Where will it come from?`;
  g("bg-ovr-reset").classList.toggle("hidden", !hasOverride);
  g("bg-spent").textContent = peso(spent);
  // Running total of every expense logged as Savings, across all cut-offs
  g("bg-total-savings").textContent = peso(round2(bgExpenses.filter(e => e.category === "savings").reduce((sum, e) => sum + e.amount, 0)));
  g("bg-left-label").textContent = left >= 0 ? "Left to spend" : "Over budget by";
  const leftEl = g("bg-left");
  leftEl.textContent = peso(Math.abs(left));
  leftEl.classList.toggle("neg", left < 0);
  const avail = round2(income + fundTotal);
  const pctSpent = avail > 0 ? spent / avail * 100 : (spent > 0 ? 100 : 0);
  g("bg-bar").style.width = Math.min(100, pctSpent) + "%";
  g("bg-track").classList.toggle("over", left < 0);
  g("bg-bar-label").textContent = avail > 0 ? `${pctSpent.toFixed(0)}% of available money allocated` : "No take-home for this cut-off yet.";

  // --- Needs / Wants / Savings cards
  g("bg-cats").innerHTML = BG_CATS.map(c => {
    const pct = Number(bgSplit[c.id]) || 0;
    const budget = budgets[c.id];
    const adj = round2(budget - base[c.id]);
    const u = used[c.id];
    const isSav = c.id === "savings";
    const diff = round2(budget - u);
    const over = !isSav && u > budget;
    const fill = budget > 0 ? Math.min(100, u / budget * 100) : (u > 0 ? 100 : 0);
    const leftLabel = diff >= 0 ? (isSav ? "To go" : "Left") : (isSav ? "Over goal" : "Over by");
    return `<div class="bg-cat" style="--c:var(--${c.id})">
      <div class="bg-cat-head">
        <div><div class="bg-cat-name"><span class="bg-dot"></span>${c.label}</div><div class="bg-cat-hint">${c.hint}</div></div>
        <label class="bg-pct"><input type="number" min="0" max="100" step="1" value="${pct}" data-pct="${c.id}" aria-label="${c.label} target percent"${isSav && planned !== undefined ? " disabled" : ""}>% ${isSav && planned !== undefined ? "(using target)" : "target"}</label>
      </div>
      <div class="bg-nums">
        <div><p class="k">Budget</p><p class="v">${peso(budget)}</p></div>
        <div><p class="k">${isSav ? "Saved" : "Spent"}</p><p class="v">${peso(u)}</p></div>
        <div><p class="k">${leftLabel}</p><p class="v${over ? " neg" : ""}">${peso(Math.abs(diff))}</p></div>
      </div>
      <div class="bg-track${over ? " over" : ""}"><div style="width:${fill}%"></div></div>
      ${adj !== 0 ? `<p class="bg-adj">Budget ${adj > 0 ? "+" : "\u2212"}${peso(Math.abs(adj))} adjusted</p>` : ""}
      ${over ? `<button type="button" class="link-btn bg-cover" data-cover="${c.id}">Over by ${peso(Math.abs(diff))}. Where will it come from?</button>` : ""}
    </div>`;
  }).join("");
  const total = BG_CATS.reduce((sum, c) => sum + (Number(bgSplit[c.id]) || 0), 0);
  const note = g("bg-split-note");
  if (total === 100) { note.textContent = "Targets add up to 100%."; note.classList.remove("warn"); }
  else {
    const gap = round2(Math.abs(100 - total) * Math.max(income, 0) / 100);
    note.textContent = total < 100 ? `Targets add up to ${total}%, so ${peso(gap)} is unassigned.` : `Targets add up to ${total}%, which is ${peso(gap)} more than your take-home.`;
    note.classList.add("warn");
  }

  // --- Form header

  // --- Expense list
  document.querySelectorAll("#bg-chips .chip").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.filter === bgFilter)));
  const shown = items.filter(e => bgFilter === "all" || e.category === bgFilter)
    .sort((a, b) => a.date < b.date ? 1 : a.date > b.date ? -1 : b.id - a.id);
  const shownTotal = round2(shown.reduce((sum, e) => sum + e.amount, 0));
  g("bg-list-sub").textContent = `${shown.length} item${shown.length === 1 ? "" : "s"} \u00b7 ${peso(shownTotal)}`;
  g("bg-list").innerHTML = shown.length ? shown.map(e => {
    const cat = BG_CATS.find(c => c.id === e.category) || BG_CATS[0];
    return `<div class="bg-row">
      <div class="bg-row-main">
        <div class="bg-row-name">${bgEsc(e.name)}</div>
        <div class="bg-row-meta"><span class="bg-dot" style="--c:var(--${cat.id})"></span>${cat.label} \u00b7 ${e.date}</div>
      </div>
      <div class="bg-row-right">
        <div class="bg-row-amt">${peso(e.amount)}</div>
        <button type="button" class="link-btn edit" data-bg-edit="${e.id}">Edit</button><button type="button" class="link-btn delete" data-bg-del="${e.id}">Delete</button>
      </div>
    </div>`;
  }).join("") : `<p class="bg-empty">${items.length ? "Nothing in this category yet." : "No expenses for this cut-off yet."}</p>`;

  const catLabel = id => (BG_CATS.find(c => c.id === id) || {}).label || "";
  const fundRows = funds.map(f => `<div class="bg-row">
      <div class="bg-row-main">
        <div class="bg-row-name">${BG_SOURCES[f.source] || "Other"}${f.category ? " \u2192 " + catLabel(f.category) : ""}${f.note ? " \u00b7 " + bgEsc(f.note) : ""}</div>
        <div class="bg-row-meta">${f.date}${f.source === "next" ? " \u00b7 repayment added to the next cut-off" : ""}</div>
      </div>
      <div class="bg-row-right">
        <div class="bg-row-amt plus">+${peso(f.amount)}</div>
        <button type="button" class="link-btn delete" data-bg-fund-del="${f.id}">Delete</button>
      </div>
    </div>`);
  const moveRows = transfers.map(t => `<div class="bg-row">
      <div class="bg-row-main">
        <div class="bg-row-name">Moved from ${catLabel(t.from)} to ${catLabel(t.to)}</div>
        <div class="bg-row-meta">Budget moved within this cut-off</div>
      </div>
      <div class="bg-row-right">
        <div class="bg-row-amt">${peso(t.amount)}</div>
        <button type="button" class="link-btn delete" data-bg-tr-del="${t.id}">Delete</button>
      </div>
    </div>`);
  g("bg-funds").innerHTML = (fundRows.length || moveRows.length) ? `<p class="bg-funds-title">Adjustments</p>` + fundRows.join("") + moveRows.join("") : "";

  const prev = bgExpenses.filter(e => e.cutoff_key === previousPeriod(period).key).length;
  g("bg-copy").classList.toggle("hidden", prev === 0);
  renderBgNote();
}

/* ---- Reminders: expenses to remember, each on its own date ---- */
function bgPrevSamePayday(period) { return previousPeriod(previousPeriod(period)); }   // same 5th/20th, one month earlier
// The payday (YYYY-MM-DD) of a cut-off: 1st-15th is paid on the 20th, 16th-end is paid on the 5th of next month.
function bgPaydayISO(period) {
  const [y, m] = period.start.split("-").map(Number);
  const first = period.half ? period.half === "first" : Number(period.start.slice(8)) < 16;
  if (first) return `${y}-${String(m).padStart(2, "0")}-20`;
  const d = new Date(y, m, 1);                              // month index m = the next month
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-05`;
}
// The days that payday has to cover: from the payday up to the day before the next payday.
function bgReminderWindow(period) {
  const payday = bgPaydayISO(period);
  const [y, m, d] = payday.split("-").map(Number);
  const end = d === 20 ? new Date(y, m, 5) : new Date(y, m - 1, 20);   // next payday
  end.setDate(end.getDate() - 1);
  return { start: payday, end: toISODate(end) };
}
function bgWindowLabel(w) {
  const f = iso => new Date(iso + "T00:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" });
  return `${f(w.start)} \u2013 ${f(w.end)}`;
}
function bgNotesIn(period) {
  const w = bgReminderWindow(period);
  return bgNotes.filter(n => n.date >= w.start && n.date <= w.end)
    .sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : x.id - y.id));
}
function bgDateLabel(iso) {
  const nice = new Date(iso + "T00:00:00").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
  return iso === toISODate(new Date()) ? `Today \u00b7 ${nice}` : nice;
}
// Extra paydays picked in the add form (cut-off keys); the reminder is added to each of them as well.
let bgNoteExtra = new Set();
const bgDayMs = iso => Date.UTC(...iso.split("-").map((v, i) => (i === 1 ? Number(v) - 1 : Number(v))));
// Same position in another payday: same number of days after payday, kept inside that payday's window.
function bgShiftDate(iso, fromWin, toWin) {
  const off = Math.round((bgDayMs(iso) - bgDayMs(fromWin.start)) / 86400000);
  const d = new Date(bgDayMs(toWin.start) + off * 86400000);
  const out = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  return out > toWin.end ? toWin.end : out;
}
function renderBgNoteExtra(period) {
  const all = listRecentCutoffs().filter(p => p.key !== period.key);
  bgNoteExtra = new Set([...bgNoteExtra].filter(k => all.some(p => p.key === k)));
  // Upcoming paydays first (soonest first), then earlier ones (most recent first), so next months are on top.
  const upcoming = all.filter(p => p.start > period.start).sort((x, y) => (x.start < y.start ? -1 : 1));
  const earlier = all.filter(p => p.start < period.start).sort((x, y) => (x.start < y.start ? 1 : -1));
  const win = bgReminderWindow(period), d = g("bg-note-date").value;
  const row = p => {
    const w = bgReminderWindow(p);
    const lands = d ? bgShiftDate(d, win, w) : w.start;
    const nice = new Date(lands + "T00:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
    return `<label><input type="checkbox" data-sn-extra="${p.key}"${bgNoteExtra.has(p.key) ? " checked" : ""}> Payday ${p.paydayLabel} <span class="hint">\u2192 reminder on ${nice}</span></label>`;
  };
  g("bg-note-more-list").innerHTML = all.length
    ? `<button type="button" class="sn-all" id="bg-note-more-all">${upcoming.length && upcoming.every(p => bgNoteExtra.has(p.key)) ? "Clear upcoming" : "Select all upcoming"}</button>` +
      upcoming.map(row).join("") +
      (earlier.length ? `<p class="sn-date">Earlier paydays</p>` + earlier.map(row).join("") : "")
    : `<p class="sn-empty">No other paydays available.</p>`;
  g("bg-note-more-sum").textContent = bgNoteExtra.size ? `Also adding to ${bgNoteExtra.size} other payday${bgNoteExtra.size === 1 ? "" : "s"}` : "Also add to other paydays";
}
function renderBgNote() {
  const period = bgPeriod();
  const mine = bgNotesIn(period);
  const total = round2(mine.reduce((sum, n) => sum + n.amount, 0));
  g("bg-note-count").textContent = mine.length ? `${peso(total)} \u00b7 ${mine.length} item${mine.length === 1 ? "" : "s"}` : "none yet";
  const win = bgReminderWindow(period);
  g("bg-note-for").textContent = `Payday ${period.paydayLabel} \u00b7 covers ${bgWindowLabel(win)}`;
  // the date picker only offers days this payday covers
  const dateEl = g("bg-note-date");
  dateEl.min = win.start; dateEl.max = win.end;
  if (!dateEl.value || dateEl.value < win.start || dateEl.value > win.end) {
    const today = toISODate(new Date());
    dateEl.value = today >= win.start && today <= win.end ? today : win.start;
  }
  let html = "", lastDate = null;
  for (const n of mine) {
    if (n.date !== lastDate) { html += `<p class="sn-date">${bgDateLabel(n.date)}</p>`; lastDate = n.date; }
    html += `
    <div class="sn-item">
      <span class="sn-name" title="${bgEsc(n.name)}">${bgEsc(n.name)}</span>
      <span class="sn-amt">${peso(n.amount)}</span>
      <button type="button" class="sn-link" data-sn-del="${n.id}" aria-label="Remove ${bgEsc(n.name)}">&times;</button>
    </div>`;
  }
  g("bg-note-list").innerHTML = html || `<p class="sn-empty">Nothing to remind you of for this payday yet.</p>`;
  g("bg-note-total").textContent = mine.length ? `Total: ${peso(total)}` : "";
  renderBgNoteExtra(period);
  bgFillPick(period);
  const src = bgPrevSamePayday(period);
  g("bg-note-copy").classList.toggle("hidden", !(mine.length === 0 && bgNotesIn(src).length));
  g("bg-note-copy").textContent = `Copy from ${src.paydayLabel}`;
}
// "What for?" dropdown: the reminders of the selected cut-off's payday
function bgFillPick(period) {
  const pick = g("bg-pick"), keep = pick.value;
  const logged = bgExpenses.filter(e => e.cutoff_key === period.key).map(e => e.name.trim().toLowerCase());
  const notes = bgNotesIn(period);
  const options = notes.map(n => {
    const i = logged.indexOf(n.name.trim().toLowerCase());
    if (i >= 0) logged.splice(i, 1);
    return `<option value="${n.id}">${i >= 0 ? "\u2713 " : ""}${bgEsc(n.name)} \u2014 ${peso(n.amount)}${i >= 0 ? " (added)" : ""}</option>`;
  }).join("");
  pick.innerHTML = `<option value="">${notes.length ? "Choose a reminder\u2026" : "No reminders for this payday"}</option>${options}<option value="other">Other (type it)</option>`;
  pick.value = [...pick.options].some(o => o.value === keep) ? keep : "";
  g("bg-name").classList.toggle("hidden", pick.value !== "other");
}
g("bg-pick").addEventListener("change", () => {
  const v = g("bg-pick").value;
  const note = bgNotesIn(bgPeriod()).find(n => String(n.id) === v);
  g("bg-name").classList.toggle("hidden", v !== "other");
  g("bg-name").value = note ? note.name : "";
  g("bg-amount").value = note ? note.amount : "";
  g("bg-date").value = note ? note.date : bgDefaultDate(bgPeriod());
  if (v === "other") g("bg-name").focus();
});
function bgNoteSave() { bgSave(BG_NOTE_KEY, bgNotes); renderBudget(); }
function bgSetNoteOpen(open) {
  g("bg-note").classList.toggle("collapsed", !open);
  g("bg-note-tab").setAttribute("aria-expanded", String(open));
  try { localStorage.setItem(BG_NOTE_OPEN_KEY, open ? "1" : "0"); } catch (e) {}
}
g("bg-note-tab").addEventListener("click", () => bgSetNoteOpen(g("bg-note").classList.contains("collapsed")));
g("bg-note-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const period = bgPeriod();
  const name = g("bg-note-name").value.trim();
  const amt = parseFloat(g("bg-note-amt").value);
  const date = g("bg-note-date").value;
  if (!name) { g("bg-note-name").focus(); return; }
  if (!(amt > 0)) { g("bg-note-amt").focus(); return; }
  const win = bgReminderWindow(period);
  if (!date || date < win.start || date > win.end) { bgToast(`Pick a date from ${bgWindowLabel(win)}.`); g("bg-note-date").focus(); return; }
  bgNotes.push({ id: bgNextNoteId++, date, name, amount: round2(amt) });
  const extra = listRecentCutoffs().filter(p => bgNoteExtra.has(p.key));
  extra.forEach(p => bgNotes.push({ id: bgNextNoteId++, date: bgShiftDate(date, win, bgReminderWindow(p)), name, amount: round2(amt) }));
  if (extra.length) bgToast(`Added to payday ${period.paydayLabel} + ${extra.map(p => p.paydayLabel.replace(/, \d{4}$/, "")).join(", ")}.`);
  bgNoteExtra = new Set();
  g("bg-note-name").value = "";
  g("bg-note-amt").value = "";
  bgNoteSave();
  g("bg-note-name").focus();
});
g("bg-note-date").addEventListener("input", () => renderBgNoteExtra(bgPeriod()));
g("bg-note-more-list").addEventListener("change", (e) => {
  const cb = e.target.closest("[data-sn-extra]");
  if (!cb) return;
  if (cb.checked) bgNoteExtra.add(cb.dataset.snExtra); else bgNoteExtra.delete(cb.dataset.snExtra);
  renderBgNoteExtra(bgPeriod());
});
g("bg-note-more-list").addEventListener("click", (e) => {
  if (!e.target.closest("#bg-note-more-all")) return;
  const period = bgPeriod();
  const up = listRecentCutoffs().filter(p => p.start > period.start);
  const allOn = up.every(p => bgNoteExtra.has(p.key));
  up.forEach(p => { if (allOn) bgNoteExtra.delete(p.key); else bgNoteExtra.add(p.key); });
  renderBgNoteExtra(period);
});
g("bg-note-list").addEventListener("click", (e) => {
  const del = e.target.closest("[data-sn-del]");
  if (!del) return;
  bgNotes = bgNotes.filter(x => x.id !== Number(del.dataset.snDel));
  bgNoteSave();
});
// Recurring bills: bring over the same payday's list from last month, keeping each day of the month
g("bg-note-copy").addEventListener("click", () => {
  const period = bgPeriod(), src = bgPrevSamePayday(period);
  const win = bgReminderWindow(period);
  bgNotesIn(src).forEach(n => {
    const [y, m, d] = n.date.split("-").map(Number);
    const t = new Date(y, m, 1);                            // same day, one month later
    const last = new Date(t.getFullYear(), t.getMonth() + 1, 0).getDate();   // e.g. the 31st in a 30-day month
    let date = toISODate(new Date(t.getFullYear(), t.getMonth(), Math.min(d, last)));
    if (date < win.start) date = win.start;
    if (date > win.end) date = win.end;
    bgNotes.push({ id: bgNextNoteId++, date, name: n.name, amount: n.amount });
  });
  bgNoteSave();
});
bgSetNoteOpen((() => { try { return localStorage.getItem(BG_NOTE_OPEN_KEY) !== "0"; } catch (e) { return true; } })());

function resetBgForm() {
  g("bg-id").value = "";
  g("bg-pick").value = "";
  g("bg-name").classList.add("hidden");
  g("bg-name").value = "";
  g("bg-amount").value = "";
  g("bg-date").value = bgDefaultDate(bgPeriod());
  g("bg-form-title").textContent = "Add expense";
  g("bg-submit").textContent = "Add expense";
  g("bg-cancel").classList.add("hidden");
}


g("bg-cutoff").addEventListener("change", () => { bgKey = g("bg-cutoff").value; renderBudget(); resetBgForm(); });
// Ask the app shell to open the Overtime module on this cut-off's breakdown
g("bg-open-breakdown").addEventListener("click", () => {
  document.dispatchEvent(new CustomEvent("budget:open-breakdown", { detail: { key: bgKey } }));
});

// Use a different take-home amount (e.g. what the payslip actually said)
g("bg-edit-income").addEventListener("click", () => {
  const row = g("bg-ovr");
  row.classList.toggle("hidden");
  if (!row.classList.contains("hidden")) {
    const o = bgIncome[bgPeriod().key];
    g("bg-ovr-input").value = typeof o === "number" ? o : summarizePeriod(bgPeriod()).totals.net_pay;
    g("bg-ovr-input").focus();
  }
});
function bgSaveOverride() {
  const v = parseFloat(g("bg-ovr-input").value);
  if (!(v >= 0)) return;
  bgIncome[bgPeriod().key] = round2(v);
  bgSave(BG_INC_KEY, bgIncome);
  g("bg-ovr").classList.add("hidden");
  renderBudget();
  bgCheckShortage();
}
g("bg-ovr-save").addEventListener("click", bgSaveOverride);
g("bg-ovr-input").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); bgSaveOverride(); } });
g("bg-ovr-reset").addEventListener("click", () => {
  delete bgIncome[bgPeriod().key];
  bgSave(BG_INC_KEY, bgIncome);
  g("bg-ovr").classList.add("hidden");
  renderBudget();
});

// Target percentages
g("bg-cats").addEventListener("change", (e) => {
  const input = e.target.closest("[data-pct]");
  if (!input) return;
  const v = Math.min(100, Math.max(0, Math.round(parseFloat(input.value) || 0)));
  bgSplit[input.dataset.pct] = v;
  bgSave(BG_SPLIT_KEY, bgSplit);
  renderBudget();
});
g("bg-split-reset").addEventListener("click", () => {
  bgSplit = { needs: 50, wants: 30, savings: 20 };
  bgSave(BG_SPLIT_KEY, bgSplit);
  renderBudget();
});

// Add / edit expense
g("bg-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const period = bgPeriod();
  const amount = parseFloat(g("bg-amount").value);
  if (!(amount > 0)) { bgToast("Enter an amount above zero."); return; }
  const cat = document.querySelector('input[name="bg-cat"]:checked').value;
  const name = g("bg-name").value.trim() || BG_CATS.find(c => c.id === cat).label;
  const date = g("bg-date").value || bgDefaultDate(period);
  const id = g("bg-id").value ? Number(g("bg-id").value) : null;
  if (id) {
    const ex = bgExpenses.find(x => x.id === id);
    if (ex) Object.assign(ex, { category: cat, name, amount: round2(amount), date });
  } else {
    bgExpenses.push({ id: bgNextId++, cutoff_key: period.key, date, category: cat, name, amount: round2(amount) });
  }
  bgSave(BG_EXP_KEY, bgExpenses);
  resetBgForm();
  bgToast(id ? "Expense updated." : "Expense added.");
  renderBudget();
  g("bg-pick").focus();
  bgCheckShortage();
});
g("bg-cancel").addEventListener("click", resetBgForm);

g("bg-chips").addEventListener("click", (e) => {
  const b = e.target.closest("[data-filter]");
  if (!b) return;
  bgFilter = b.dataset.filter;
  renderBudget();
});

g("bg-list").addEventListener("click", (e) => {
  const ed = e.target.closest("[data-bg-edit]");
  const del = e.target.closest("[data-bg-del]");
  if (ed) {
    const x = bgExpenses.find(v => v.id === Number(ed.dataset.bgEdit));
    if (!x) return;
    g("bg-id").value = x.id;
    g("bg-pick").value = "other";
    g("bg-name").classList.remove("hidden");
    g("bg-name").value = x.name;
    g("bg-amount").value = x.amount;
    g("bg-date").value = x.date;
    document.querySelector(`input[name="bg-cat"][value="${x.category}"]`).checked = true;
    g("bg-form-title").textContent = "Edit expense";
    g("bg-submit").textContent = "Update expense";
    g("bg-cancel").classList.remove("hidden");
    g("bg-amount").focus();
  } else if (del) {
    if (!confirm("Delete this expense?")) return;
    bgExpenses = bgExpenses.filter(v => v.id !== Number(del.dataset.bgDel));
    bgSave(BG_EXP_KEY, bgExpenses);
    if (g("bg-id").value === del.dataset.bgDel) resetBgForm();
    renderBudget();
  }
});

// Copy recurring bills (rent, loans, subscriptions...) from the previous cut-off
g("bg-copy").addEventListener("click", () => {
  const period = bgPeriod();
  const src = bgExpenses.filter(x => x.cutoff_key === previousPeriod(period).key);
  if (!src.length) return;
  const have = bgExpenses.some(x => x.cutoff_key === period.key);
  if (have && !confirm(`Add ${src.length} item${src.length === 1 ? "" : "s"} from the previous cut-off to this one?`)) return;
  const date = bgDefaultDate(period);
  src.forEach(x => bgExpenses.push({ id: bgNextId++, cutoff_key: period.key, date, category: x.category, name: x.name, amount: x.amount }));
  bgSave(BG_EXP_KEY, bgExpenses);
  bgToast(`Copied ${src.length} item${src.length === 1 ? "" : "s"}.`);
  renderBudget();
  bgCheckShortage();
});

/* When the money runs short: ask where it will come from.
   Two cases: a category (Needs / Wants) is over its budget, or the whole
   cut-off is short. A category can borrow budget from another category that
   still has some left, or bring in outside money (savings, next pay, utang). */
function bgShortageOpen() { return !g("bg-modal").classList.contains("hidden"); }

function bgNeeds(period) {
  const n = bgNumbers(period);
  const totalShort = Math.max(0, round2(-n.left));
  const overs = {};
  BG_CATS.forEach(c => { if (c.id !== "savings" && n.catLeft[c.id] < 0) overs[c.id] = round2(-n.catLeft[c.id]); });
  return { n, totalShort, overs };
}
const bgDKey = (period, catId) => `${period.key}:${catId || "total"}`;

function bgSyncCoverAmount() {
  const checked = document.querySelector('input[name="bg-src"]:checked');
  if (!checked || !bgCoverCtx) return;
  let amount = bgCoverCtx.need;
  if (checked.value.startsWith("move:")) {
    const unused = bgNumbers(bgPeriod()).catLeft[checked.value.slice(5)];
    amount = Math.min(bgCoverCtx.over, unused);
  }
  g("bg-src-amount").value = round2(amount);
  g("bg-src-err").textContent = "";
}

function bgOpenCover(catId) {
  const period = bgPeriod();
  const { n, totalShort, overs } = bgNeeds(period);
  const over = catId ? (overs[catId] || 0) : 0;
  const need = Math.max(over, totalShort);
  if (need <= 0) return;
  const label = catId ? BG_CATS.find(c => c.id === catId).label : "";
  bgCoverCtx = { catId, need, over, totalShort, periodKey: period.key };

  g("bg-modal-title").textContent = catId ? `${label} is over by ${peso(over)}` : `Short by ${peso(totalShort)}`;
  g("bg-modal-sub").textContent = catId
    ? (totalShort > 0
        ? `You are also short ${peso(totalShort)} for the whole cut-off. Where will the money to pay for it come from?`
        : "Where will the money to pay for it come from?")
    : `Your expenses for ${period.label} are more than the money you have. Where will you get the money to pay for it?`;

  const nextP = nextPeriod(period);
  const nextOk = listRecentCutoffs().some(p => p.key === nextP.key);
  const opts = [];
  if (catId && totalShort === 0) { // other categories that still have budget left
    BG_CATS.filter(c => c.id !== catId && n.catLeft[c.id] > 0).forEach(c =>
      opts.push({ value: `move:${c.id}`, text: `${c.label} budget`, hint: `(${peso(n.catLeft[c.id])} unused)` }));
  }
  opts.push({ value: "savings", text: "My savings (ipon)" });
  opts.push({ value: "next", text: "Next cut-off's pay", hint: nextOk ? `(adds a repayment in ${nextP.label})` : "(not available this far ahead)", disabled: !nextOk });
  opts.push({ value: "loan", text: "Utang / loan" });
  opts.push({ value: "other", text: "Other" });
  g("bg-src-options").innerHTML = opts.map((o, i) =>
    `<label><input type="radio" name="bg-src" value="${o.value}"${i === 0 ? " checked" : ""}${o.disabled ? " disabled" : ""}> ${o.text}${o.hint ? ` <span class="hint">${o.hint}</span>` : ""}</label>`).join("");
  g("bg-src-note").value = "";
  bgSyncCoverAmount();
  g("bg-modal").classList.remove("hidden");
  g("bg-src-amount").focus();
  g("bg-src-amount").select();
}

function bgCloseShortage(skipped) {
  if (skipped && bgCoverCtx) { // don't nag again unless it gets bigger
    const p = bgPeriod();
    bgDismissed[bgDKey(p, bgCoverCtx.catId)] = bgCoverCtx.need;
  }
  g("bg-modal").classList.add("hidden");
}

// Ask only when something is short, and never again for an amount the user skipped.
function bgCheckShortage() {
  const period = bgPeriod();
  const { totalShort, overs } = bgNeeds(period);
  const active = { total: totalShort };
  Object.keys(overs).forEach(k => { active[k] = Math.max(overs[k], totalShort); });
  Object.keys(bgDismissed).forEach(k => {
    if (k.startsWith(period.key + ":") && !active[k.slice(period.key.length + 1)]) delete bgDismissed[k];
  });
  const cats = Object.keys(overs).sort((a, b) => overs[b] - overs[a]);
  for (const c of cats) {
    if (active[c] > (bgDismissed[bgDKey(period, c)] || 0)) { bgOpenCover(c); return; }
  }
  if (!cats.length && totalShort > (bgDismissed[bgDKey(period, null)] || 0)) bgOpenCover(null);
}

function bgSaveFunding() {
  const ctx = bgCoverCtx;
  const period = bgPeriod();
  if (!ctx) return;
  const amount = round2(parseFloat(g("bg-src-amount").value));
  if (!(amount > 0)) { g("bg-src-err").textContent = "Enter an amount above zero."; g("bg-src-amount").focus(); return; }
  const source = document.querySelector('input[name="bg-src"]:checked').value;
  const labelOf = id => BG_CATS.find(c => c.id === id).label;
  let toast;
  if (source.startsWith("move:")) { // borrow budget from another category
    const from = source.slice(5);
    const unused = bgNumbers(period).catLeft[from];
    if (amount > unused) { g("bg-src-err").textContent = `${labelOf(from)} only has ${peso(unused)} unused.`; return; }
    bgTransfers.push({ id: bgNextTransferId++, cutoff_key: period.key, from, to: ctx.catId, amount });
    bgSave(BG_TRANS_KEY, bgTransfers);
    toast = `Moved ${peso(amount)} from ${labelOf(from)} to ${labelOf(ctx.catId)}.`;
  } else { // outside money: counts as extra funds, and goes to the category that was over
    const id = bgNextFundId++;
    bgFunding.push({ id, cutoff_key: period.key, date: bgDefaultDate(period), source, amount, note: g("bg-src-note").value.trim(), category: ctx.catId || null });
    if (source === "next") { // borrowing from the next paycheck: it shows up there as a Need to pay back
      const nextP = nextPeriod(period);
      bgExpenses.push({ id: bgNextId++, cutoff_key: nextP.key, date: nextP.start, category: "needs", name: `Advance from ${period.label}`, amount, fund_id: id });
      bgSave(BG_EXP_KEY, bgExpenses);
    }
    bgSave(BG_FUND_KEY, bgFunding);
    toast = `Added ${peso(amount)} from ${BG_SOURCES[source].toLowerCase()}.`;
  }
  // If it's only partly covered, don't ask again for the same amount.
  const after = bgNeeds(period);
  const remaining = ctx.catId ? Math.max(after.overs[ctx.catId] || 0, after.totalShort) : after.totalShort;
  if (remaining > 0) bgDismissed[bgDKey(period, ctx.catId)] = remaining; else delete bgDismissed[bgDKey(period, ctx.catId)];
  bgCloseShortage(false);
  bgToast(toast);
  renderBudget();
  bgCheckShortage(); // another category may still be over
}

g("bg-cover").addEventListener("click", () => bgOpenCover(null));
g("bg-cats").addEventListener("click", (e) => {
  const b = e.target.closest("[data-cover]");
  if (b) bgOpenCover(b.dataset.cover);
});
g("bg-src-options").addEventListener("change", bgSyncCoverAmount);
g("bg-src-save").addEventListener("click", bgSaveFunding);
g("bg-src-skip").addEventListener("click", () => bgCloseShortage(true));
g("bg-modal").addEventListener("pointerdown", (e) => { if (e.target === g("bg-modal")) bgCloseShortage(true); });
g("bg-src-amount").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); bgSaveFunding(); } });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && bgShortageOpen()) bgCloseShortage(true); });

g("bg-funds").addEventListener("click", (e) => {
  const fd = e.target.closest("[data-bg-fund-del]");
  const td = e.target.closest("[data-bg-tr-del]");
  if (fd) {
    const id = Number(fd.dataset.bgFundDel);
    const f = bgFunding.find(x => x.id === id);
    if (!f || !confirm(`Remove these extra funds${f.source === "next" ? " and the repayment in the next cut-off" : ""}?`)) return;
    bgFunding = bgFunding.filter(x => x.id !== id);
    bgExpenses = bgExpenses.filter(x => x.fund_id !== id);
    bgSave(BG_FUND_KEY, bgFunding);
    bgSave(BG_EXP_KEY, bgExpenses);
    renderBudget();
  } else if (td) {
    if (!confirm("Undo this budget move?")) return;
    bgTransfers = bgTransfers.filter(x => x.id !== Number(td.dataset.bgTrDel));
    bgSave(BG_TRANS_KEY, bgTransfers);
    renderBudget();
  }
});

/* Init */
resetBgForm();
/* budget-bulk.js - add, bulk edit and bulk delete Reminders in a pop-up. */
(function start() {
  if (typeof renderBgNote !== "function") { setTimeout(start, 300); return; }
  let allPaydays = false, dirty = false, page = "";   // page = payday shown (YYYY-MM-DD)
  let draft = new Map();   // reminder id -> { sel, name, amount, date }

  const style = document.createElement("style");
  style.textContent = `
    .bk{width:min(600px,calc(100vw - 24px));max-height:calc(100vh - 32px);padding:0;background:var(--surface);color:var(--ink);border:1px solid var(--line-strong);border-radius:12px;box-shadow:0 10px 30px rgba(0,0,0,.35)}
    .bk[open]{display:flex;flex-direction:column;overflow:auto}
    .bk>*{flex:none}
    .bk-pager{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px 18px 0;text-align:center}
    .bk-add{padding:4px 18px 12px;border-bottom:1px solid var(--line)}
    .bk::backdrop{background:rgba(0,0,0,.45)}
    .bk header,.bk footer,.bk-tools{display:flex;flex-wrap:wrap;gap:10px;align-items:center;padding:12px 18px}
    .bk header{justify-content:space-between;border-bottom:1px solid var(--line)}
    .bk h3{font-size:16px}
    .bk label{display:flex;align-items:center;gap:6px;cursor:pointer}
    .bk-list{min-height:80px;max-height:35vh;overflow:auto;padding:0 18px;border-block:1px solid var(--line)}
    .bk-row{display:grid;grid-template-columns:auto minmax(0,1fr) 100px 140px;gap:8px;align-items:center;padding:8px 0;border-bottom:1px solid var(--line)}
    .bk input:not([type=checkbox]){min-width:0;background:var(--surface);color:var(--ink);border:1px solid var(--line-strong);border-radius:var(--radius);padding:6px 8px;font:inherit;font-size:13px}
    .bk input[type=checkbox]{accent-color:var(--accent);width:16px;height:16px;margin:0}
    .bk [data-amt]{width:110px}
    .bk select{width:auto;font-size:13px;padding:6px 8px}
    .bk button:disabled{opacity:.4;cursor:default}
    .bk-msg{flex:1;font-size:12px;color:var(--neg)}
    .bk-ok{font-size:12px;color:var(--accent)}
    @media (max-width:520px){.bk-row{grid-template-columns:auto 1fr 1fr}.bk-row [data-f=sel]{grid-row:span 2}.bk-row [data-f=name]{grid-column:2 / 4}}`;
  document.head.appendChild(style);

  const open = document.createElement("button");
  open.type = "button";
  open.className = "link-btn";
  open.style.marginTop = "8px";
  open.textContent = "Add / edit reminders";
  g("bg-note-list").before(open);

  const box = document.createElement("dialog");
  box.className = "bk";
  box.setAttribute("aria-label", "Reminders");
  box.innerHTML = `
    <header><h3>Reminders</h3><label><input type="checkbox" data-all-paydays> Show all paydays</label></header>
    <div class="bk-add"></div>
    <div class="bk-pager hidden">
      <button type="button" class="btn ghost" data-act="prev" aria-label="Previous payday">&lsaquo;</button>
      <strong></strong>
      <button type="button" class="btn ghost" data-act="next" aria-label="Next payday">&rsaquo;</button>
    </div>
    <div class="bk-tools">
      <label>Apply to <select data-scope>
        <option value="one">this payday only</option>
        <option value="later">same name, this payday onward</option>
        <option value="all">same name, all paydays</option>
      </select></label>
      <label><input type="checkbox" data-all> Select all</label>
      <input type="number" min="0.01" step="0.01" data-amt placeholder="Amount" aria-label="New amount for selected">
      <button type="button" class="link-btn" data-act="amt">Set for selected</button>
      <button type="button" class="link-btn delete" data-act="del"></button>
    </div>
    <div class="bk-list"></div>
    <footer><span class="bk-msg" role="alert"></span><span class="bk-ok" role="status"></span>
      <button type="button" class="btn ghost" data-act="close">Close</button>
      <button type="button" class="btn" data-act="save">Save changes</button></footer>`;
  document.body.appendChild(box);

  const q = s => box.querySelector(s);

  // Move the existing add form into the pop-up; budget.js still handles it
  const form = g("bg-note-form");
  q(".bk-add").append(g("bg-note-for"), form, g("bg-note-more"));
  let before = 0;
  box.addEventListener("submit", () => { before = bgNotes.length; }, true);
  form.addEventListener("submit", () => {   // runs after budget.js has added it
    const added = bgNotes.length - before;
    say(added ? "" : "Enter a name, an amount and a date for this payday.");
    if (!added) return;
    q(".bk-ok").textContent = added === 1 ? "Reminder added." : `Added to ${added} paydays.`;
    draw();
  });
  const say = text => { q(".bk-msg").textContent = text; q(".bk-ok").textContent = ""; };
  // Which payday a date belongs to: 5th-19th, or 20th to the 4th of next month
  const paydayOf = iso => {
    const [y, m, d] = iso.split("-").map(Number);
    return toISODate(d >= 20 ? new Date(y, m - 1, 20) : d >= 5 ? new Date(y, m - 1, 5) : new Date(y, m - 2, 20));
  };
  const pages = () => [...new Set(bgNotes.map(n => paydayOf(n.date)))].sort();
  const shown = () => allPaydays
    ? bgNotes.filter(n => paydayOf(n.date) === page).sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id)
    : bgNotesIn(bgPeriod());
  function pager() {
    const list = pages();
    q(".bk-pager").classList.toggle("hidden", !allPaydays || !list.length);
    if (!allPaydays || !list.length) return;
    if (!list.includes(page)) page = list.find(k => k > page) || list[list.length - 1];
    const i = list.indexOf(page);
    const rows = shown();
    const date = new Date(page + "T00:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
    q(".bk-pager strong").textContent = `Payday ${date} \u00b7 ${peso(round2(rows.reduce((t, n) => t + n.amount, 0)))} (${i + 1} of ${list.length})`;
    q("[data-act=prev]").disabled = i === 0;
    q("[data-act=next]").disabled = i === list.length - 1;
  }
  const selected = () => shown().filter(n => draft.get(n.id).sel);

  const nameKey = name => String(name).trim().toLowerCase();
  const draftOf = n => {
    if (!draft.has(n.id)) draft.set(n.id, { sel: false, name: n.name, amount: n.amount, date: n.date });
    return draft.get(n.id);
  };
  // The picked reminders, plus those with the same name on other paydays (depends on "Apply to")
  function targets(picked) {
    const scope = q("[data-scope]").value;
    if (scope === "one" || !picked.length) return picked;
    const names = new Set(picked.map(n => nameKey(n.name)));
    const from = allPaydays ? page : bgPaydayISO(bgPeriod());
    const same = bgNotes.filter(n => names.has(nameKey(n.name)) && (scope === "all" || paydayOf(n.date) >= from));
    return [...new Set([...picked, ...same])];
  }
  function setAmount(list, value) {
    list.forEach(n => { draftOf(n).amount = value; });
    dirty = true;
    draw();
    q(".bk-ok").textContent = `Amount set on ${list.length} reminder${list.length === 1 ? "" : "s"}. Press Save changes.`;
  }
  function counts() {
    const rows = shown().length, n = selected().length;
    q("[data-all]").checked = rows > 0 && n === rows;
    q("[data-act=del]").textContent = `Delete selected (${targets(selected()).length})`;
    q("[data-act=del]").disabled = q("[data-act=amt]").disabled = !n;
  }
  function draw() {
    pager();
    const rows = shown();
    rows.forEach(n => { if (!draft.has(n.id)) draft.set(n.id, { sel: false, name: n.name, amount: n.amount, date: n.date }); });
    q(".bk-list").innerHTML = rows.map(n => {
      const d = draft.get(n.id);
      return `<div class="bk-row" data-id="${n.id}">
        <input type="checkbox" data-f="sel"${d.sel ? " checked" : ""} aria-label="Select ${bgEsc(d.name)}">
        <input type="text" maxlength="60" data-f="name" value="${bgEsc(d.name)}" aria-label="Name">
        <input type="number" min="0.01" step="0.01" data-f="amount" value="${bgEsc(d.amount)}" aria-label="Amount">
        <input type="date" data-f="date" value="${bgEsc(d.date)}" aria-label="Date">
      </div>`;
    }).join("") || `<p class="sn-empty">No reminders here. Try "Show all paydays".</p>`;
    counts();
  }
  function close() {
    if (dirty && !confirm("Discard unsaved changes?")) return;
    box.close();
  }
  function save() {
    const win = bgReminderWindow(bgPeriod());
    const current = new Set(bgNotesIn(bgPeriod()).map(n => n.id));
    const bad = bgNotes.find(n => {
      const d = draft.get(n.id);
      return d && (!String(d.name).trim() || !(round2(parseFloat(d.amount)) > 0) || !d.date ||
        (!allPaydays && current.has(n.id) && (d.date < win.start || d.date > win.end)));
    });
    if (bad) {
      const message = allPaydays ? "Check the name, amount and date." : `Check the name and amount. Dates: ${bgWindowLabel(win)}.`;
      if (!shown().includes(bad)) {   // the problem is on another page: go there
        allPaydays = q("[data-all-paydays]").checked = true;
        page = paydayOf(bad.date);
        draw();
      }
      say(message);
      q(`[data-id="${bad.id}"] [data-f=name]`).focus();
      return;
    }
    // Save every edited row, including ones hidden after switching views
    bgNotes.forEach(n => {
      const d = draft.get(n.id);
      if (d && String(d.name).trim() && parseFloat(d.amount) > 0 && d.date)
        Object.assign(n, { name: String(d.name).trim(), amount: round2(parseFloat(d.amount)), date: d.date });
    });
    bgNoteSave();
    box.close();
    bgToast("Reminders saved.");
  }

  open.addEventListener("click", () => {
    draft = new Map(); allPaydays = false; dirty = false;
    q("[data-all-paydays]").checked = false;
    q("[data-amt]").value = "";
    q("[data-scope]").value = "one";
    bgNoteExtra = new Set();
    renderBgNote();
    say(""); draw(); box.showModal();
  });
  box.addEventListener("cancel", e => { e.preventDefault(); close(); });   // Esc key
  box.addEventListener("input", e => {
    const f = e.target.dataset.f;
    if (!f || f === "sel") return;
    draft.get(Number(e.target.closest("[data-id]").dataset.id))[f] = e.target.value;
    dirty = true;
  });
  box.addEventListener("change", e => {
    const t = e.target;
    if (t.hasAttribute("data-all-paydays")) {
      allPaydays = t.checked;
      page = bgPaydayISO(bgPeriod());   // start at the payday you are viewing
      draft.forEach(d => { d.sel = false; });   // never delete something that is hidden
      draw();
    } else if (t.hasAttribute("data-all")) {
      shown().forEach(n => { draft.get(n.id).sel = t.checked; });
      draw();
    } else if (t.hasAttribute("data-scope")) {
      say("");
      counts();
    } else if (t.dataset.f === "amount" && q("[data-scope]").value !== "one") {
      // typing an amount in a row also updates the same name on other paydays
      const note = bgNotes.find(n => n.id === Number(t.closest("[data-id]").dataset.id));
      const v = round2(parseFloat(t.value));
      if (note && v > 0) setTimeout(() => { if (box.open) setAmount(targets([note]), v); });
    } else if (t.dataset.f === "sel") {
      draft.get(Number(t.closest("[data-id]").dataset.id)).sel = t.checked;
      counts();
    }
  });
  box.addEventListener("click", e => {
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (!act) return;
    say("");
    if (act === "prev" || act === "next") {
      const list = pages();
      page = list[list.indexOf(page) + (act === "next" ? 1 : -1)] || page;
      draft.forEach(d => { d.sel = false; });   // selection stays on one page
      draw();
    } else if (act === "close") close();
    else if (act === "save") save();
    else if (act === "amt") {
      const v = round2(parseFloat(q("[data-amt]").value));
      if (!(v > 0)) { say("Enter an amount above zero."); return; }
      setAmount(targets(selected()), v);
    } else if (act === "del") {
      const list = targets(selected());
      const ids = new Set(list.map(n => n.id));
      const names = [...new Set(list.map(n => n.name.trim()))].join(", ");
      const days = new Set(list.map(n => paydayOf(n.date))).size;
      if (!ids.size || !confirm(`Delete ${ids.size} reminder${ids.size === 1 ? "" : "s"} (${names}) from ${days} payday${days === 1 ? "" : "s"}?`)) return;
      bgNotes = bgNotes.filter(n => !ids.has(n.id));
      ids.forEach(id => draft.delete(id));
      bgNoteSave();
      draw();
    }
  });
})();

/* ---- Weekly savings challenge: ₱140 x 52 weeks + ₱20 on Dec 31 = ₱7,300 (₱20 x 365) ---- */
(function () {
  const KEY = "ot_tracker_budget_weekly_v1";   // synced by cloud.js like the other ot_tracker_* keys
  const WEEKS = Array.from({ length: 53 }, (_, i) => ({
    id: i + 1,
    date: toISODate(new Date(2027, 0, 1 + i * 7)),   // week 1 = Jan 1, 2027; #53 = Dec 31
    amount: i < 52 ? 140 : 20,
  }));
  const GOAL = 7300;
  let done = new Set(bgLoad(KEY, []));
  let asked = false;                                  // pop up only once each time the app is opened

  const nice = iso => new Date(iso + "T00:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const due = () => WEEKS.filter(w => w.date <= toISODate(new Date()) && !done.has(w.id));

  const style = document.createElement("style");
  style.textContent = `
    .wk-sum{display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:4px;margin-bottom:8px}
    .wk-sum strong{font-size:28px}
    .wk-sum span,.wk-info{color:var(--muted);font-size:13px}
    .wk-panel .bg-track{height:14px;border-radius:99px;overflow:hidden}
    .wk-next{width:100%;min-height:48px;margin:12px 0 4px;font-size:15px}
    .wk-panel details{border-top:1px solid var(--line)}
    .wk-panel summary{display:flex;justify-content:space-between;padding:12px 2px;cursor:pointer;font-weight:600}
    .wk-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:8px;padding-bottom:12px}
    .wk-grid label{display:flex;gap:10px;align-items:center;min-height:48px;padding:6px 12px;border:1px solid var(--line-strong);border-radius:12px;cursor:pointer;font-size:13px}
    .wk-grid label.due{border-color:var(--neg)}
    .wk-grid label.saved{background:var(--accent-soft);border-color:var(--accent)}
    .wk-grid input{width:20px;height:20px;margin:0;accent-color:var(--accent)}
    #bg-pick,#bg-name,#bg-amount,#bg-date{min-height:44px;width:100%}
    #bg-submit{min-height:44px}`;
  document.head.appendChild(style);

  const panel = document.createElement("section");
  panel.className = "panel wk-panel";
  panel.innerHTML = `
    <div class="panel-head"><h2>2027 weekly savings</h2><p class="panel-sub">₱140 every week</p></div>
    <div class="wk-sum"><strong data-saved></strong><span data-left></span></div>
    <div class="bg-track" role="progressbar" aria-label="Weekly savings progress" aria-valuemin="0" aria-valuemax="100" style="--c:var(--savings)"><div></div></div>
    <button type="button" class="btn wk-next"></button>
    <p class="wk-info" role="status"></p>
    <div data-months></div>`;
  g("bg-income").closest("section").after(panel);
  const q = s => panel.querySelector(s);
  const month = iso => new Date(iso + "T00:00:00").toLocaleDateString("en-US", { month: "long" });
  const open = new Set([toISODate(new Date()) < "2027-01-01" ? "January" : month(toISODate(new Date()))]);
  const nextWeek = () => WEEKS.find(w => !done.has(w.id));

  function draw() {
    const today = toISODate(new Date());
    const saved = WEEKS.filter(w => done.has(w.id)).reduce((s, w) => s + w.amount, 0);
    const pct = Math.floor(saved / GOAL * 100);
    q(".bg-track div").style.width = pct + "%";
    q(".bg-track").setAttribute("aria-valuenow", pct);
    q("[data-saved]").textContent = peso(saved);
    q("[data-left]").textContent = `${pct}% of ${peso(GOAL)} · ${peso(GOAL - saved)} to go`;
    const n = nextWeek(), late = due().length;
    q(".wk-next").textContent = n ? `✓ I saved ${peso(n.amount)} for ${nice(n.date)}` : "Goal reached!";
    q(".wk-next").disabled = !n;
    q(".wk-info").textContent = `${done.size} of ${WEEKS.length} weeks saved` + (late ? ` · ${late} waiting (red border)` : "") + ". Tap a ticked week to undo.";
    q("[data-months]").innerHTML = [...new Set(WEEKS.map(w => month(w.date)))].map(m => {
      const list = WEEKS.filter(w => month(w.date) === m);
      return `<details data-m="${m}"${open.has(m) ? " open" : ""}><summary><span>${m}</span><span>${list.filter(w => done.has(w.id)).length}/${list.length}</span></summary><div class="wk-grid">` +
        list.map(w => {
          const cls = done.has(w.id) ? "saved" : w.date <= today ? "due" : "";
          return `<label class="${cls}"><input type="checkbox" value="${w.id}"${done.has(w.id) ? " checked" : ""}><span>${nice(w.date)}<br><b>₱${w.amount}</b></span></label>`;
        }).join("") + `</div></details>`;
    }).join("");
  }
  function mark(id, on) {
    if (on) done.add(id); else done.delete(id);
    bgSave(KEY, [...done]);
    draw();
  }
  panel.addEventListener("change", e => mark(Number(e.target.value), e.target.checked));
  panel.addEventListener("toggle", e => { const d = e.target; if (d.open) open.add(d.dataset.m); else open.delete(d.dataset.m); }, true);
  q(".wk-next").addEventListener("click", () => { const n = nextWeek(); if (n) mark(n.id, true); });

  // Same Budget layout on every computer: two columns, only the page scrolls
  const view = g("view-budget"), col = () => Object.assign(document.createElement("div"), { className: "bg-col" });
  const [take, cats, add, expenses] = [...view.querySelectorAll(":scope > section")].filter(x => x !== panel);
  const left = col(), right = col();
  left.append(take, cats, expenses);
  right.append(add, panel);
  view.append(left, right);
  [take, add, panel, cats, expenses].forEach((el, i) => el.style.order = i + 1);   // order when stacked on small screens
  style.textContent += `
    .bg-col{display:flex;flex-direction:column;gap:16px;min-width:0}
    @media (max-width:959px){.bg-col{display:contents}}
    @media (min-width:960px){
      html:has(#view-budget:not(.hidden)),html:has(#view-budget:not(.hidden)) body{height:auto;overflow:auto}
      html:has(#view-budget:not(.hidden)) .container{height:auto}
      #view-budget.grid{flex:none;grid-template-columns:minmax(0,1fr) minmax(0,1fr);grid-template-rows:none;align-items:start}
      #view-budget .panel{overflow:visible;flex:none}
    }`;

  // bgWeeklyAlert(true) in the browser console previews the pop-up before 2027
  window.bgWeeklyAlert = function (preview) {
    const late = due(), week = late[0] || (preview && WEEKS[0]);
    if (!week || !window.Swal) return;
    Swal.fire({
      icon: "info",
      title: `Save ${peso(week.amount)} this week`,
      text: `Week of ${nice(week.date)}.` + (late.length > 1 ? ` You have ${late.length} unchecked weeks.` : ""),
      showCancelButton: true,
      confirmButtonText: "Yes, I saved it",
      cancelButtonText: "Remind me later",
      confirmButtonColor: "#0f5c4d",
      background: "var(--surface)",
      color: "var(--ink)",
    }).then(r => { if (r.isConfirmed && late.length) mark(week.id, true); });
  };

  // Fires when the Budget screen is actually visible (not on login or other modules)
  new IntersectionObserver(entries => {
    if (!entries.some(e => e.isIntersecting)) return;
    draw();
    if (!asked && due().length && window.Swal) { asked = true; bgWeeklyAlert(); }
  }).observe(panel);
  draw();
})();
