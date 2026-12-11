/* =========================================================================
   overtime.js - Overtime & cut-off tracker
   Rates, cut-off periods, log CRUD, records, calendar, goals, settings.
   Loaded first. budget.js and app.js use its globals (g, els, peso, round2,
   toISODate, getCutoffPeriod, previousPeriod, listRecentCutoffs,
   summarizePeriod, renderRecords, ...). It knows nothing about the budget.
   ========================================================================= */
/* =========================================================================
   RATES  (auto-computed from monthly salary + DOLE 313-day divisor)
   ========================================================================= */
// Monthly salary and the allowances are user-defined and DATE-EFFECTIVE:
// each saved entry is a snapshot, and any cut-off uses the entry in effect on
// its end date, so older periods always reproduce the pay they had at the time.
//   history:    [{effective, salary}]
//   allowances: [{effective, perfectAtt, rice}]
//     perfectAtt = pesos per CUT-OFF, only earned with no absences / short hours
//     rice       = pesos per MONTH, split across both cut-offs
// Allowances are fixed: never part of the deduction base and never deducted.
const DEFAULT_SALARY = 18780.00;
const SETTINGS_KEY = "ot_tracker_settings_v1";
const PERFECT_ATT_DEFAULT = 250;
const RICE_DEFAULT = 1000;
const RICE_START = "2026-12-02";

// One-time setup of the allowances: perfect attendance P250 per cut-off from
// today, rice P1,000/month from Dec 2, 2026. Past cut-offs keep what they had.
function seedAllowances(list) {
  const sorted = list.slice().sort((a, b) => a.effective < b.effective ? -1 : 1);
  const latest = sorted[sorted.length - 1];
  const today = toISODate(new Date());
  const from = latest.effective > today ? latest.effective : today;
  const out = sorted.filter(h => h.effective !== from);
  out.push({ effective: from, perfectAtt: PERFECT_ATT_DEFAULT, rice: from >= RICE_START ? RICE_DEFAULT : 0 });
  if (from < RICE_START) out.push({ effective: RICE_START, perfectAtt: PERFECT_ATT_DEFAULT, rice: RICE_DEFAULT });
  return out;
}

function loadSettings() {
  const save = obj => { try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(obj)); } catch (e) {} return obj; };
  const baseSalary = () => [{ effective: "2000-01-01", salary: DEFAULT_SALARY }];
  const fresh = () => save({ v: 2, history: baseSalary(), allowances: seedAllowances([{ effective: "2000-01-01", perfectAtt: 0, rice: 0 }]) });
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return fresh();
    const s = JSON.parse(raw);
    if (s.v === 2 && Array.isArray(s.history) && s.history.length && Array.isArray(s.allowances) && s.allowances.length) return s;

    // Older formats: keep the salary history. The old monthly "perfect attendance
    // bonus" becomes a per-cut-off perfect attendance allowance (half of it).
    let old = null;
    if (Array.isArray(s.history) && s.history.length) old = s.history;
    else if (Array.isArray(s.salaryHistory) && s.salaryHistory.length) {
      old = s.salaryHistory.map(h => ({ effective: h.effective, salary: h.salary, bonus: 0 }));
      if (s.perfectAttendance && s.perfectBonus > 0) {
        old.sort((a, b) => a.effective < b.effective ? -1 : 1);
        old[old.length - 1].bonus = s.perfectBonus;
      }
    }
    if (!old) return fresh();
    const allowances = old.map(h => ({ effective: h.effective, perfectAtt: round2((h.bonus || 0) / 2), rice: 0 }));
    return save({ v: 2, history: old.map(h => ({ effective: h.effective, salary: h.salary })), allowances: seedAllowances(allowances) });
  } catch (e) {
    return { v: 2, history: baseSalary(), allowances: [{ effective: "2000-01-01", perfectAtt: 0, rice: 0 }] };
  }
}
function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); }
  catch (e) { console.error("Could not save settings:", e); }
}
let settings = loadSettings();

function entryOn(list, dateISO) {
  const sorted = list.slice().sort((a, b) => a.effective < b.effective ? -1 : 1);
  let current = sorted[0];
  for (const h of sorted) { if (h.effective <= dateISO) current = h; }
  return current;
}
function setupOn(dateISO) { return entryOn(settings.history, dateISO); }
function allowancesOn(dateISO) { return entryOn(settings.allowances, dateISO); }
function ratesFor(dateISO) {
  const monthly = setupOn(dateISO).salary;
  const al = allowancesOn(dateISO);
  const daily = round2(monthly * 12 / 313);
  const hourly = round2(daily / 8);
  return {
    monthly, daily, hourly,
    ot: round2(hourly * 1.25),          // normal OT
    dot: round2(hourly * 2 * 1.3),      // OT on a double pay holiday (260%)
    dot130: round2(hourly * 1.3 * 1.3), // OT on a +30% holiday (169%)
    semi: round2(monthly / 2),
    perfectAtt: al.perfectAtt || 0,     // per cut-off
    rice: al.rice || 0,                 // per month
  };
}
const CUTOFF_HISTORY = 24; // cut-off periods available when browsing back (~1 year)
const CUTOFF_FUTURE = 24;  // upcoming cut-offs available for previewing (~1 year)
const STANDARD_TIME_IN = "07:00";
const BREAK_HOURS = 1.0;
const REGULAR_HOURS_PER_DAY = 8.0;

/* ---- Compressed workweek: alternating Saturday off ----
   settings.cws = { start: first day of the new schedule, off: any one Saturday off } */
// Pay on a Saturday off, as multiples of the hourly rate: [first 8 hours, beyond 8]
const CWS_RATES = {
  regular: [1.3, 1.69],
  special: [1.5, 1.95],
  legal:   [1.6, 3.38],   // plus 1 day's pay for the holiday itself
};
function cwsOn(iso) { const c = settings.cws; return !!(c && c.start && c.off && iso >= c.start); }
function isOffSat(iso) {
  if (!cwsOn(iso)) return false;
  const days = Math.round((Date.parse(iso) - Date.parse(settings.cws.off)) / 86400000);
  return days % 14 === 0;
}
function schedHours(iso) {
  if (!iso || !cwsOn(iso)) return REGULAR_HOURS_PER_DAY;
  if (isOffSat(iso)) return 0;
  const day = new Date(iso + "T00:00:00").getDay();
  return day >= 1 && day <= 4 ? 9 : REGULAR_HOURS_PER_DAY;
}
function schedOut(iso) { return schedHours(iso) === 9 ? "17:00" : "16:00"; }
function otPayFor(l, rates) {
  if (!isOffSat(l.log_date)) return l.approved_ot_hours * otRateFor(l, rates);
  const m = CWS_RATES[!isHoliday(l) ? "regular" : holidayMult(l) === 2 ? "legal" : "special"];
  const first = Math.min(l.approved_ot_hours, 8);
  return rates.hourly * (first * m[0] + (l.approved_ot_hours - first) * m[1]);
}
// Legal holiday on a Saturday off (worked, or logged as "Paid day off"): +1 day's pay
function offSatHolidayPay(l, rates) {
  const legal = l.day_type === "paid_off" || (isHoliday(l) && holidayMult(l) === 2);
  return isOffSat(l.log_date) && legal ? rates.daily : 0;
}
// Recompute saved logs after the schedule changes (OT hours you overrode are kept)
function cwsRecalc() {
  logs.forEach(l => {
    if (!l.time_out) return;
    const h = computeHours(l.time_in, l.time_out, l.log_date);
    if (l.approved_ot_hours === l.auto_ot_hours) l.approved_ot_hours = h.autoOtHours;
    l.regular_hours = h.regularHours;
    l.auto_ot_hours = h.autoOtHours;
  });
  saveLogs(logs);
}
// New dates get that day's normal time out
function cwsTimeDefault() {
  const iso = [...selectedDates][0] || els.logDate.value;
  if (!iso || els.logId.value || !["16:00", "17:00"].includes(els.timeOut.value)) return;
  els.timeOut.value = schedOut(iso);
  refreshLivePreview();
}
(function cwsSettingsUI() {
  const pane = document.getElementById("tab-settings");
  if (!pane) return;
  const c = settings.cws || {};
  const box = document.createElement("div");
  box.className = "settings-grid";
  box.style.marginBottom = "18px";
  box.innerHTML = `
    <div class="field"><label for="cws-start">Compressed workweek starts</label><input type="date" id="cws-start" value="${c.start || "2027-01-01"}"></div>
    <div class="field"><label for="cws-off">One of your Saturdays off</label><input type="date" id="cws-off" value="${c.off || ""}"></div>
    <div class="full"><button type="button" class="btn" id="cws-save">Save schedule</button> <span class="toast" id="cws-msg"></span></div>`;
  pane.prepend(box);
  const sub = () => {
    if (settings.cws) document.getElementById("app-subtitle").textContent = "Compressed workweek: Mon\u2013Thu 7\u20135, Fri 7\u20134, every other Sat 7\u20134. DOLE 313-day basis.";
  };
  sub();
  box.querySelector("#cws-save").addEventListener("click", () => {
    const start = box.querySelector("#cws-start").value, off = box.querySelector("#cws-off").value;
    const msg = box.querySelector("#cws-msg");
    if ((start || off) && !(start && off)) { msg.textContent = "Fill in both dates."; return; }
    if (off && new Date(off + "T00:00:00").getDay() !== 6) { msg.textContent = "The day off must be a Saturday."; return; }
    if (!confirm("Save this schedule? OT hours of saved logs from the start date will be recomputed.")) return;
    if (start) settings.cws = { start, off }; else delete settings.cws;
    saveSettings();
    cwsRecalc();
    sub();
    refreshAll();
    msg.textContent = "Schedule saved.";
  });
})();

/* ---- Government deduction constants (2026 rates) ---- */
// Pag-IBIG: fixed ₱200/month, deducted in full on the 20th payday only.
const PAGIBIG_FIXED = 200.00;
// PhilHealth: 5% total premium (2.5% employee share) of MONTHLY BASIC salary
// only (OT excluded), floor ₱10,000 / ceiling ₱100,000. Deducted in full on
// the 5th payday only.
const PHILHEALTH_RATE_EE = 0.025;
const PHILHEALTH_FLOOR = 10000;
const PHILHEALTH_CEILING = 100000;
// SSS: 5% employee share of Monthly Salary Credit (MSC), 2026 table.
// MSC floor ₱5,000 / ceiling ₱35,000, in ₱500 brackets starting at ₱5,250.
// Since OT makes each cut-off's pay variable, MSC is estimated per cut-off
// (that cut-off's gross pay x2, treated as a monthly-equivalent salary),
// then split in half so each of the two paydays carries half the monthly
// SSS employee contribution.
const SSS_RATE_EE = 0.05;
const SSS_MSC_MIN = 5000;
const SSS_MSC_MAX = 35000;

function round2(n) { return Math.round(n * 100) / 100; }

function computeMSC(monthlyEquivalentSalary) {
  if (monthlyEquivalentSalary < 5250) return SSS_MSC_MIN;
  if (monthlyEquivalentSalary >= 34750) return SSS_MSC_MAX;
  const bracketsAbove = Math.floor((monthlyEquivalentSalary - 5250) / 500);
  return 5500 + bracketsAbove * 500;
}

function sssEmployeeShareForCutoff(cutoffGrossPay) {
  // Treat this cut-off's gross pay as half a month; double it to estimate
  // a monthly-equivalent salary for bracket lookup, then take half of the
  // resulting monthly employee contribution as this payday's deduction.
  const monthlyEquivalent = cutoffGrossPay * 2;
  const msc = computeMSC(monthlyEquivalent);
  const monthlyEmployeeShare = round2(SSS_RATE_EE * msc);
  return round2(monthlyEmployeeShare / 2);
}

function philhealthMonthlyEmployeeShare(monthlyBasic) {
  const base = Math.min(Math.max(monthlyBasic, PHILHEALTH_FLOOR), PHILHEALTH_CEILING);
  return round2(base * PHILHEALTH_RATE_EE);
}

/* =========================================================================
   STORAGE  (localStorage - persists across refreshes in a real browser)
   ========================================================================= */
const STORAGE_KEY = "ot_tracker_logs_v1";

function loadLogs() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch (e) {
    return [];
  }
}

function saveLogs(logs) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(logs));
  } catch (e) {
    console.error("Could not save logs:", e);
  }
}

let logs = loadLogs();
// Re-derive each log's cut-off from its own date so old entries always land in
// the right period (fixes keys saved before the date-shift correction).
logs.forEach(l => { l.cutoff_key = getCutoffPeriod(new Date(l.log_date + "T00:00:00")).key; });
saveLogs(logs);
let nextId = logs.reduce((max, l) => Math.max(max, l.id), 0) + 1;

// Per cut-off perfect attendance choice: { cutoffKey: true | false }.
// No entry = automatic (earned unless a "No work, no pay" day is logged).
const ATTENDANCE_KEY = "ot_tracker_attendance_v1";
let attendance = (() => {
  try { return JSON.parse(localStorage.getItem(ATTENDANCE_KEY)) || {}; }
  catch (e) { return {}; }
})();
function saveAttendance() {
  try { localStorage.setItem(ATTENDANCE_KEY, JSON.stringify(attendance)); }
  catch (e) { console.error("Could not save attendance:", e); }
}

/* =========================================================================
   CALCULATIONS  (hours, cut-off periods, payday progress)
   ========================================================================= */
function computeHours(timeIn, timeOut, dateISO) {
  const [inH, inM] = timeIn.split(":").map(Number);
  const [outH, outM] = timeOut.split(":").map(Number);
  let spanHours = (outH + outM / 60) - (inH + inM / 60);
  if (spanHours < 0) spanHours += 24;

  const workedHours = Math.max(0, round2(spanHours - BREAK_HOURS));
  const regularHours = round2(Math.min(workedHours, schedHours(dateISO)));
  const autoOtHours = round2(Math.max(0, workedHours - schedHours(dateISO)));

  return { workedHours, regularHours, autoOtHours };
}

function daysInMonth(year, month) {
  // month is 1-indexed here
  return new Date(year, month, 0).getDate();
}

function toISODate(d) {
  // Local date parts (toISOString converts to UTC and shifts the day in UTC+8)
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/* Cut-off periods follow a 1st–15th / 16th–end split.
   Payday for the 1st–15th cut-off is the 20th of the SAME month.
   Payday for the 16th–end cut-off is the 5th of the NEXT month. */
function getCutoffPeriod(dateObj) {
  const year = dateObj.getFullYear();
  const month = dateObj.getMonth() + 1; // 1-indexed
  const day = dateObj.getDate();

  let start, end, payday, half;
  if (day <= 15) {
    start = new Date(year, month - 1, 1);
    end = new Date(year, month - 1, 15);
    payday = new Date(year, month - 1, 20);
    half = "first"; // paid on the 20th
  } else {
    const lastDay = daysInMonth(year, month);
    start = new Date(year, month - 1, 16);
    end = new Date(year, month - 1, lastDay);
    payday = new Date(year, month, 5); // 5th of NEXT month
    half = "second"; // paid on the 5th
  }

  const startISO = toISODate(start);
  const endISO = toISODate(end);
  const key = `${startISO}_${endISO}`;
  const label = `${start.toLocaleString('en-US', { month: 'short', day: '2-digit' })}\u2013${String(end.getDate()).padStart(2, '0')}, ${end.getFullYear()}`;
  const paydayLabel = payday.toLocaleString('en-US', { month: 'short', day: '2-digit', year: 'numeric' });

  return { key, start: startISO, end: endISO, payday: toISODate(payday), paydayLabel, label, half };
}

function previousPeriod(period) {
  const start = new Date(period.start + "T00:00:00");
  if (start.getDate() === 1) {
    const prevMonthEnd = new Date(start);
    prevMonthEnd.setDate(0); // last day of previous month
    return getCutoffPeriod(prevMonthEnd);
  } else {
    const firstOfMonth = new Date(start.getFullYear(), start.getMonth(), 1);
    return getCutoffPeriod(firstOfMonth);
  }
}

function listRecentCutoffs(count = CUTOFF_HISTORY) {
  const map = new Map();
  const add = p => map.set(p.key, p);
  const cur = getCutoffPeriod(new Date());
  add(cur);
  let p = cur;
  for (let i = 0; i < count - 1; i++) { p = previousPeriod(p); add(p); }
  p = cur;
  for (let i = 0; i < CUTOFF_FUTURE; i++) { p = nextPeriod(p); add(p); }
  // Any period that already has a log is always listed, however far ahead.
  logs.forEach(l => add(getCutoffPeriod(new Date(l.log_date + "T00:00:00"))));
  return [...map.values()].sort((a, b) => a.start < b.start ? 1 : a.start > b.start ? -1 : 0);
}

function progressTowardsPayday(period) {
  const start = new Date(period.start + "T00:00:00");
  const end = new Date(period.end + "T00:00:00");
  const payday = new Date(period.payday + "T00:00:00");
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const MS_DAY = 24 * 60 * 60 * 1000;
  const totalDays = Math.round((end - start) / MS_DAY) + 1;
  const elapsedDays = Math.max(0, Math.min(Math.round((today - start) / MS_DAY) + 1, totalDays));
  const daysRemaining = Math.max(0, Math.round((payday - today) / MS_DAY));
  const percent = totalDays ? round2((elapsedDays / totalDays) * 100) : 0;

  return { elapsedDays, totalDays, daysRemaining, percent };
}

/* =========================================================================
   LOG CRUD
   ========================================================================= */
function buildLogRecord(payload, existingId = null) {
  const dayType = ["regular", "holiday", "paid_off", "absent"].includes(payload.dayType) ? payload.dayType : "regular";
  const off = dayType === "paid_off" || dayType === "absent"; // not worked
  if (!payload.logDate || (!off && !payload.timeOut)) {
    throw new Error("Date and time out are required");
  }
  const hours = off
    ? { workedHours: 0, regularHours: 0, autoOtHours: 0 }
    : computeHours(payload.timeIn || STANDARD_TIME_IN, payload.timeOut, payload.logDate);
  const approvedOt = off ? 0
    : (payload.approvedOt !== "" && payload.approvedOt != null)
      ? round2(parseFloat(payload.approvedOt))
      : hours.autoOtHours;

  const period = getCutoffPeriod(new Date(payload.logDate + "T00:00:00"));

  return {
    id: existingId ?? nextId++,
    log_date: payload.logDate,
    time_in: off ? "" : (payload.timeIn || STANDARD_TIME_IN),
    time_out: off ? "" : payload.timeOut,
    day_type: dayType,
    pay_mult: dayType === "holiday" ? (payload.holidayRate === "plus30" ? 1.3 : 2) : 1,
    worked_hours: hours.workedHours,
    regular_hours: hours.regularHours,
    auto_ot_hours: hours.autoOtHours,
    approved_ot_hours: approvedOt,
    cutoff_key: period.key,
    notes: payload.notes || "",
  };
}

function insertLog(record) {
  logs.push(record);
  saveLogs(logs);
}

function updateLogById(id, record) {
  const idx = logs.findIndex(l => l.id === id);
  if (idx === -1) return false;
  logs[idx] = record;
  saveLogs(logs);
  return true;
}

function deleteLogById(id) {
  const idx = logs.findIndex(l => l.id === id);
  if (idx === -1) return false;
  logs.splice(idx, 1);
  saveLogs(logs);
  return true;
}

function getAllLogs(cutoffKey = null) {
  let result = cutoffKey ? logs.filter(l => l.cutoff_key === cutoffKey) : logs.slice();
  result.sort((a, b) => (a.log_date < b.log_date ? 1 : a.log_date > b.log_date ? -1 : b.id - a.id));
  return result;
}

function isSunday(iso) { return new Date(iso + "T00:00:00").getDay() === 0; }
// Holiday work: 200% (double) or 130% (+30%). Older "double" logs count as 200%.
function isHoliday(l) { return l.day_type === "holiday" || l.day_type === "double"; }
function holidayMult(l) { return l.day_type === "double" ? 2 : (l.pay_mult || 2); }
function otRateFor(l, rates) { return !isHoliday(l) ? rates.ot : (holidayMult(l) === 2 ? rates.dot : rates.dot130); }

function summarizePeriod(period, otOverride = null) {
  const periodLogs = getAllLogs(period.key);
  const rates = ratesFor(period.end);
  const absentDates = periodLogs.filter(l => l.day_type === "absent" && !isOffSat(l.log_date)).map(l => l.log_date); // only days you chose

  const totalWorkedHours = round2(periodLogs.reduce((s, l) => s + l.worked_hours, 0));
  const totalRegularHours = round2(periodLogs.reduce((s, l) => s + l.regular_hours, 0));

  let loggedOtHours = 0, otPay = 0, premiumPay = 0, shortHours = 0;
  for (const l of periodLogs) {
    const type = l.day_type || "regular";
    loggedOtHours += l.approved_ot_hours;
    otPay += otPayFor(l, rates);
    premiumPay += offSatHolidayPay(l, rates);
    // Holiday work: basic pay already covers a Mon-Sat day, so only the extra
    // (100% or 30%) is added; Sunday is not in basic pay, so the full rate is added.
    if (isHoliday(l) && !isOffSat(l.log_date)) premiumPay += l.regular_hours * rates.hourly * (isSunday(l.log_date) ? holidayMult(l) : holidayMult(l) - 1);
  }
  loggedOtHours = round2(loggedOtHours);
  let totalOtHours = loggedOtHours;
  if (otOverride != null && otOverride > loggedOtHours) { // "what if" projection (OT goal)
    otPay += (otOverride - loggedOtHours) * rates.ot;
    totalOtHours = round2(otOverride);
  }
  otPay = round2(otPay);
  premiumPay = round2(premiumPay);
  shortHours = round2(shortHours);

  const regularPay = rates.semi;
  const noWorkDeduction = round2(absentDates.reduce((sum, d) => sum + rates.daily * schedHours(d) / 8, 0) + shortHours * rates.hourly)  /* policy III.6: scheduled hours */;
  const grossPay = round2(regularPay - noWorkDeduction + otPay + premiumPay);

  // Government deductions: based on gross pay only. Allowances are not included.
  const sssShare = sssEmployeeShareForCutoff(grossPay);
  const pagibigShare = period.half === "first" ? PAGIBIG_FIXED : 0;
  const philhealthShare = period.half === "second" ? philhealthMonthlyEmployeeShare(rates.monthly) : 0;
  const totalDeductions = round2(sssShare + pagibigShare + philhealthShare);

  // Fixed allowances, added after deductions.
  const autoPerfect = absentDates.length === 0 && shortHours === 0;
  const manualPerfect = attendance[period.key];
  const perfect = typeof manualPerfect === "boolean" ? manualPerfect : autoPerfect;
  const perfectAllowance = perfect ? rates.perfectAtt : 0;
  const riceAllowance = round2(rates.rice / 2);
  const allowanceTotal = round2(perfectAllowance + riceAllowance);

  const netPay = round2(grossPay - totalDeductions + allowanceTotal);

  return {
    period, logs: periodLogs,
    totals: {
      days_logged: periodLogs.length,
      total_worked_hours: totalWorkedHours,
      total_regular_hours: totalRegularHours,
      total_ot_hours: totalOtHours,
      regular_pay: regularPay,
      absent_dates: absentDates,
      absent_days: absentDates.length,
      short_hours: shortHours,
      no_work_deduction: noWorkDeduction,
      ot_pay: otPay,
      premium_pay: premiumPay,
      gross_pay: grossPay,
      sss_share: sssShare,
      pagibig_share: pagibigShare,
      philhealth_share: philhealthShare,
      total_deductions: totalDeductions,
      perfect_attendance: perfect,
      perfect_configured: rates.perfectAtt,
      perfect_allowance: perfectAllowance,
      rice_allowance: riceAllowance,
      allowance_total: allowanceTotal,
      net_pay: netPay,
    },
  };
}

/* =========================================================================
   UI WIRING
   ========================================================================= */
const els = {
  rateHourly: document.getElementById("rate-hourly"),
  rateOt: document.getElementById("rate-ot"),
  cardOtPay: document.getElementById("card-ot-pay"),
  cardOtHours: document.getElementById("card-ot-hours"),
  cardHoursWorked: document.getElementById("card-hours-worked"),
  cardDaysLogged: document.getElementById("card-days-logged"),
  cardTakeHome: document.getElementById("card-take-home"),
  cardTakeHomeSub: document.getElementById("card-take-home-sub"),
  progressDays: document.getElementById("progress-days"),
  progressBar: document.getElementById("progress-bar"),
  progressLabel: document.getElementById("progress-label"),
  form: document.getElementById("log-form"),
  logId: document.getElementById("log-id"),
  logDate: document.getElementById("log-date"),
  timeIn: document.getElementById("time-in"),
  timeOut: document.getElementById("time-out"),
  calcWorked: document.getElementById("calc-worked"),
  calcRegular: document.getElementById("calc-regular"),
  calcOt: document.getElementById("calc-ot"),
  approvedOt: document.getElementById("approved-ot"),
  notes: document.getElementById("log-notes"),
  submitBtn: document.getElementById("submit-btn"),
  cancelBtn: document.getElementById("cancel-edit-btn"),
  cutoffFilter: document.getElementById("cutoff-filter"),
  sumRegularPay: document.getElementById("sum-regular-pay"),
  sumOtPay: document.getElementById("sum-ot-pay"),
  sumDeductions: document.getElementById("sum-deductions"),
  sumTotalPay: document.getElementById("sum-total-pay"),
  sumAllowances: document.getElementById("sum-allowances"),
  dayType: document.getElementById("day-type"),
  recordsBody: document.getElementById("records-body"),
  noRecords: document.getElementById("no-records"),
  psPeriodLabel: document.getElementById("payslip-period-label"),
  psBasic: document.getElementById("ps-basic"),
  psOt: document.getElementById("ps-ot"),
  psGross: document.getElementById("ps-gross"),
  psSssLabel: document.getElementById("ps-sss-label"),
  psSss: document.getElementById("ps-sss"),
  psPhilhealthLabel: document.getElementById("ps-philhealth-label"),
  psPhilhealth: document.getElementById("ps-philhealth"),
  psPagibigLabel: document.getElementById("ps-pagibig-label"),
  psPagibig: document.getElementById("ps-pagibig"),
  psTotalDeductions: document.getElementById("ps-total-deductions"),
  psNet: document.getElementById("ps-net"),
  psNwnpRow: document.getElementById("ps-nwnp-row"),
  psNwnpLabel: document.getElementById("ps-nwnp-label"),
  psNwnp: document.getElementById("ps-nwnp"),
  psPremiumRow: document.getElementById("ps-premium-row"),
  psPremium: document.getElementById("ps-premium"),
  psAllowWrap: document.getElementById("ps-allow-wrap"),
  psPerfRow: document.getElementById("ps-perf-row"),
  psPerfLabel: document.getElementById("ps-perf-label"),
  psPerf: document.getElementById("ps-perf"),
  psRiceRow: document.getElementById("ps-rice-row"),
  psRice: document.getElementById("ps-rice"),
  footerRates: document.getElementById("footer-rates"),
  salaryInput: document.getElementById("salary-input"),
  salaryEffective: document.getElementById("salary-effective"),
  perfectAmount: document.getElementById("perfect-amount"),
  riceAmount: document.getElementById("rice-amount"),
  allowanceHistoryList: document.getElementById("allowance-history-list"),
  saveSalaryBtn: document.getElementById("save-salary-btn"),
  settingsToast: document.getElementById("settings-toast"),
  salaryHistoryList: document.getElementById("salary-history-list"),
};

function peso(n) {
  return "₱" + Number(n).toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function refreshRateBadges() {
  const r = ratesFor(toISODate(new Date()));
  els.rateHourly.textContent = `Hourly ${peso(r.hourly)}`;
  els.rateOt.textContent = `OT/hr ${peso(r.ot)}`;
  els.footerRates.textContent = `Rates auto-computed from ${peso(r.monthly)} monthly salary`;
}

function refreshLivePreview() {
  if (els.dayType.value === "paid_off" || els.dayType.value === "absent") {
    els.calcWorked.textContent = els.calcRegular.textContent = els.calcOt.textContent = "0.0 hrs";
    return;
  }
  const timeIn = els.timeIn.value || STANDARD_TIME_IN;
  const timeOut = els.timeOut.value;
  if (!timeOut) return;
  const hours = computeHours(timeIn, timeOut, [...selectedDates][0] || els.logDate.value);
  els.calcWorked.textContent = `${hours.workedHours.toFixed(1)} hrs`;
  els.calcRegular.textContent = `${hours.regularHours.toFixed(1)} hrs`;
  els.calcOt.textContent = `${hours.autoOtHours.toFixed(1)} hrs`;
}

// A paid day off or no-pay day has no hours, so the time fields are switched off.
function applyDayTypeUI() {
  document.getElementById("holiday-rate-wrap").classList.toggle("hidden", els.dayType.value !== "holiday");
  const off = els.dayType.value === "paid_off" || els.dayType.value === "absent";
  els.timeIn.disabled = els.timeOut.disabled = els.approvedOt.disabled = off;
  if (!off) {
    if (!els.timeIn.value) els.timeIn.value = "07:00";
    if (!els.timeOut.value) els.timeOut.value = "16:00";
  }
  refreshLivePreview();
}

function populateCutoffFilter() {
  const prev = els.cutoffFilter.value;
  const periods = listRecentCutoffs();
  const todayISO = toISODate(new Date());
  const curKey = getCutoffPeriod(new Date()).key;
  els.cutoffFilter.innerHTML = periods.map(p => {
    const tag = p.key === curKey ? " \u00b7 current" : p.start > todayISO ? " \u00b7 upcoming" : "";
    return `<option value="${p.key}">${p.label} (payday ${p.paydayLabel})${tag}</option>`;
  }).join("");
  els.cutoffFilter.value = periods.some(p => p.key === prev) ? prev : curKey;
  return periods;
}

function renderRecords(cutoffKey) {
  const period = listRecentCutoffs().find(p => p.key === cutoffKey) || getCutoffPeriod(new Date());
  const summary = summarizePeriod(period);
  const t = summary.totals;
  const rates = ratesFor(period.end);

  els.sumRegularPay.textContent = peso(round2(t.regular_pay - t.no_work_deduction + t.premium_pay));
  els.sumOtPay.textContent = peso(t.ot_pay);
  els.sumDeductions.textContent = peso(t.total_deductions);
  els.sumAllowances.textContent = peso(t.allowance_total);
  els.sumTotalPay.textContent = peso(t.net_pay);

  renderPayslip(period, summary);

  // Perfect attendance choice for this cut-off
  const attRow = document.getElementById("att-row");
  attRow.classList.toggle("hidden", !(rates.perfectAtt > 0));
  const manual = attendance[period.key];
  const isManual = typeof manual === "boolean";
  document.getElementById("att-yes").checked = t.perfect_attendance;
  document.getElementById("att-no").checked = !t.perfect_attendance;
  document.getElementById("att-hint").textContent = isManual
    ? `Set by you (${peso(rates.perfectAtt)} allowance)`
    : (t.absent_days ? "Auto: not earned, an absent day is logged" : `Auto: earned (${peso(rates.perfectAtt)} allowance)`);
  document.getElementById("att-auto").classList.toggle("hidden", !isManual);

  const rows = summary.logs.map(l => ({ date: l.log_date, log: l }))
    .sort((a, b) => a.date < b.date ? 1 : a.date > b.date ? -1 : 0);

  visibleRecIds = rows.map(r => r.log.id);
  if (rows.length === 0) {
    els.recordsBody.innerHTML = "";
    els.noRecords.classList.remove("hidden");
    syncRecSel();
    return;
  }
  els.noRecords.classList.add("hidden");

  els.recordsBody.innerHTML = rows.map(({ date, log: l }) => {
    const type = l.day_type || "regular";
    const tag = isHoliday(l) ? `<span class="day-tag">Holiday ${Math.round(holidayMult(l) * 100)}%</span>`
      : type === "paid_off" ? '<span class="day-tag">Paid day off</span>'
      : type === "absent" ? '<span class="day-tag">No work, no pay</span>' : "";
    const otPay = peso(otPayFor(l, rates));
    const planned = l.log_date > toISODate(new Date()) ? '<span class="day-tag">Planned</span>' : "";
    return `
      <tr${type === "absent" ? ' class="absent"' : ""}>
        <td class="sel"><input type="checkbox" data-sel="${l.id}" aria-label="Select ${l.log_date}"></td>
        <td>${l.log_date}${tag}${planned}</td>
        <td>${l.time_in || "\u2014"}</td>
        <td>${l.time_out || "\u2014"}</td>
        <td>${l.worked_hours.toFixed(1)}</td>
        <td>${l.regular_hours.toFixed(1)}</td>
        <td class="ot">${l.approved_ot_hours.toFixed(1)}</td>
        <td>${otPay}</td>
        <td class="actions">
          <button data-edit="${l.id}" class="link-btn edit">Edit</button>
          <button data-delete="${l.id}" class="link-btn delete">Delete</button>
        </td>
      </tr>`;
  }).join("");
  syncRecSel();
}

/* Multi-select delete for the records table */
const recSel = new Set();      // log ids ticked in the table
let visibleRecIds = [];        // log ids currently shown (this cut-off)
let recLastClicked = null;
function syncRecSel() {
  for (const id of [...recSel]) if (!visibleRecIds.includes(id)) recSel.delete(id); // never keep hidden rows selected
  const n = recSel.size;
  const bar = document.getElementById("rec-bar");
  bar.classList.toggle("hidden", n === 0);
  document.getElementById("rec-count").textContent = `${n} selected`;
  const all = document.getElementById("rec-select-all");
  all.checked = visibleRecIds.length > 0 && n === visibleRecIds.length;
  all.indeterminate = n > 0 && n < visibleRecIds.length;
  els.recordsBody.querySelectorAll("tr").forEach(tr => {
    const cb = tr.querySelector("[data-sel]");
    if (!cb) return;
    const on = recSel.has(Number(cb.getAttribute("data-sel")));
    cb.checked = on;
    tr.classList.toggle("rec-selected", on);
  });
}

function renderPayslip(period, summary) {
  const t = summary.totals;
  const basis = ratesFor(period.end);
  els.psPeriodLabel.textContent = `Cut-off ${period.label}, paid ${period.paydayLabel} (${period.half === "first" ? "20th" : "5th"} payday). Salary basis ${peso(basis.monthly)} per month.${period.start > toISODate(new Date()) ? " Upcoming cut-off: projected from the days you have logged ahead." : ""}`;
  els.psBasic.textContent = peso(t.regular_pay);

  const parts = [];
  if (t.absent_days) parts.push(`${t.absent_days} absent day${t.absent_days === 1 ? "" : "s"}`);
  if (t.short_hours) parts.push(`${round2(t.short_hours)} hrs short`);
  els.psNwnpRow.classList.toggle("hidden", !t.no_work_deduction);
  els.psNwnpLabel.textContent = `No work, no pay (${parts.join(", ")})`;
  els.psNwnp.textContent = "\u2212" + peso(t.no_work_deduction);

  els.psOt.textContent = peso(t.ot_pay);
  els.psPremiumRow.classList.toggle("hidden", !t.premium_pay);
  els.psPremium.textContent = peso(t.premium_pay);
  els.psGross.textContent = peso(t.gross_pay);

  els.psSssLabel.textContent = "SSS (half share)";
  els.psSss.textContent = "\u2212" + peso(t.sss_share);

  if (period.half === "second") {
    els.psPhilhealthLabel.textContent = "PhilHealth (full monthly share)";
    els.psPhilhealth.textContent = "\u2212" + peso(t.philhealth_share);
    els.psPagibigLabel.textContent = "Pag-IBIG (not deducted this cut-off)";
    els.psPagibig.textContent = "\u2212" + peso(0);
  } else {
    els.psPagibigLabel.textContent = "Pag-IBIG (fixed, full monthly amount)";
    els.psPagibig.textContent = "\u2212" + peso(t.pagibig_share);
    els.psPhilhealthLabel.textContent = "PhilHealth (not deducted this cut-off)";
    els.psPhilhealth.textContent = "\u2212" + peso(0);
  }

  els.psTotalDeductions.textContent = "\u2212" + peso(t.total_deductions);

  const showPerf = t.perfect_configured > 0, showRice = t.rice_allowance > 0;
  els.psAllowWrap.classList.toggle("hidden", !(showPerf || showRice));
  els.psPerfRow.classList.toggle("hidden", !showPerf);
  els.psPerfLabel.textContent = t.perfect_attendance ? "Perfect attendance allowance" : "Perfect attendance allowance (not earned)";
  els.psPerf.textContent = peso(t.perfect_allowance);
  els.psRiceRow.classList.toggle("hidden", !showRice);
  els.psRice.textContent = peso(t.rice_allowance);

  els.psNet.textContent = peso(t.net_pay);
}

function refreshDashboard() {
  const today = new Date();
  const period = getCutoffPeriod(today);
  const summary = summarizePeriod(period);
  const progress = progressTowardsPayday(period);

  els.cardOtPay.textContent = peso(summary.totals.ot_pay);
  els.cardOtHours.textContent = `${summary.totals.total_ot_hours.toFixed(1)} OT hrs this cut-off`;
  els.cardHoursWorked.textContent = summary.totals.total_ot_hours.toFixed(1);
  const plannedDays = summary.logs.filter(l => l.log_date > toISODate(today)).length;
  els.cardDaysLogged.textContent = `${summary.totals.days_logged} ${summary.totals.days_logged === 1 ? "day" : "days"} logged${plannedDays ? ` (${plannedDays} planned)` : ""}${summary.totals.absent_days ? ` · ${summary.totals.absent_days} absent` : ""}`;
  els.cardTakeHome.textContent = peso(summary.totals.net_pay);
  els.cardTakeHomeSub.textContent = `after ${peso(summary.totals.total_deductions)} deductions` + (summary.totals.allowance_total ? `, plus ${peso(summary.totals.allowance_total)} allowances` : "");

  els.progressDays.textContent = `${progress.daysRemaining} days left`;
  els.progressBar.style.width = `${Math.min(100, progress.percent)}%`;
  els.progressLabel.textContent = `Day ${progress.elapsedDays} of ${progress.totalDays}. Payday ${period.paydayLabel}.`;

  renderGoal();
}

function refreshAll() {
  refreshRateBadges();
  refreshDashboard();
  populateCutoffFilter();
  renderRecords(els.cutoffFilter.value || getCutoffPeriod(new Date()).key);
  renderCalendar();
  renderThirteenth();
}

function resetForm() {
  els.form.reset();
  els.logId.value = "";
  els.timeIn.value = "07:00";
  els.timeOut.value = "16:00";
  els.logDate.value = toISODate(new Date());
  els.submitBtn.textContent = "Save log";
  els.cancelBtn.classList.add("hidden");
  els.dayType.value = "regular";
  applyDayTypeUI();
  selectedDates.clear();
  lastClicked = null;
  syncSelectionUI();
}

/* Settings UI */
function renderSettings() {
  const today = toISODate(new Date());
  const cur = setupOn(today);
  const curAl = allowancesOn(today);

  els.salaryInput.value = cur.salary;
  els.perfectAmount.value = curAl.perfectAtt > 0 ? curAl.perfectAtt : "";
  els.riceAmount.value = curAl.rice > 0 ? curAl.rice : "";

  const when = h => h.effective === "2000-01-01" ? "Starting setup" : "From " + h.effective;
  const newestFirst = (a, b) => a.effective < b.effective ? 1 : -1;

  const salarySorted = settings.history.slice().sort(newestFirst);
  els.salaryHistoryList.innerHTML = salarySorted.map(h => `<div class="salary-row">
      <span>${when(h)}${h === cur ? '<span class="cur">\u25cf current</span>' : ''}</span>
      <span><span class="amt">${peso(h.salary)}</span>
      ${salarySorted.length > 1 ? `<button class="link-btn delete" data-del-salary="${h.effective}" style="margin-left:12px;">Remove</button>` : ""}</span>
    </div>`).join("");

  const alSorted = settings.allowances.slice().sort(newestFirst);
  els.allowanceHistoryList.innerHTML = alSorted.map(h => `<div class="salary-row">
      <span>${when(h)}${h === curAl ? '<span class="cur">\u25cf current</span>' : ''}</span>
      <span><span style="color:var(--muted);font-size:12px;">Perfect attendance ${peso(h.perfectAtt || 0)}/cut-off \u00b7 Rice ${peso(h.rice || 0)}/mo</span>
      ${alSorted.length > 1 ? `<button class="link-btn delete" data-del-allow="${h.effective}" style="margin-left:12px;">Remove</button>` : ""}</span>
    </div>`).join("");
}

function showToast(msg) {
  els.settingsToast.textContent = msg;
  setTimeout(() => { els.settingsToast.textContent = ""; }, 3000);
}

els.saveSalaryBtn.addEventListener("click", () => {
  const salary = parseFloat(els.salaryInput.value);
  if (!salary || salary <= 0) { alert("Please enter a valid monthly salary."); return; }
  const perfectAtt = round2(parseFloat(els.perfectAmount.value) || 0);
  const rice = round2(parseFloat(els.riceAmount.value) || 0);
  if (perfectAtt < 0 || rice < 0) { alert("Allowances can't be negative."); return; }

  const today = toISODate(new Date());
  const eff = els.salaryEffective.value || today;
  const salaryChanged = round2(salary) !== setupOn(eff).salary;
  const al = allowancesOn(eff);
  const allowChanged = perfectAtt !== (al.perfectAtt || 0) || rice !== (al.rice || 0);
  if (!salaryChanged && !allowChanged) { showToast("No changes to save."); return; }

  // Saved as new dated snapshots; periods before `eff` keep their old setup.
  if (salaryChanged) {
    settings.history = settings.history.filter(h => h.effective !== eff);
    settings.history.push({ effective: eff, salary: round2(salary) });
  }
  if (allowChanged) {
    settings.allowances = settings.allowances.filter(h => h.effective !== eff);
    settings.allowances.push({ effective: eff, perfectAtt, rice });
  }
  saveSettings();
  els.salaryEffective.value = "";
  renderSettings();
  refreshAll();
  showToast("Saved \u2713 \u2014 applies from " + eff + " onward; earlier cut-offs are unchanged.");
});

els.salaryHistoryList.addEventListener("click", (e) => {
  const eff = e.target.getAttribute("data-del-salary");
  if (!eff || settings.history.length <= 1) return;
  if (confirm("Remove this entry? Cut-offs from that date will use the previous setup.")) {
    settings.history = settings.history.filter(h => h.effective !== eff);
    saveSettings();
    renderSettings();
    refreshAll();
  }
});

els.allowanceHistoryList.addEventListener("click", (e) => {
  const eff = e.target.getAttribute("data-del-allow");
  if (!eff || settings.allowances.length <= 1) return;
  if (confirm("Remove this allowance entry? Cut-offs from that date will use the previous one.")) {
    settings.allowances = settings.allowances.filter(h => h.effective !== eff);
    saveSettings();
    renderSettings();
    refreshAll();
  }
});

/* Events */
els.timeIn.addEventListener("input", refreshLivePreview);
els.timeOut.addEventListener("input", refreshLivePreview);
els.dayType.addEventListener("change", applyDayTypeUI);

// Records dropdown: show that cut-off, and move the OT goal dropdown to the
// same payday (when it is an upcoming one the goal list contains).
els.cutoffFilter.addEventListener("change", () => {
  renderRecords(els.cutoffFilter.value);
  syncGoalTo(els.cutoffFilter.value);
});

els.cancelBtn.addEventListener("click", resetForm);

els.form.addEventListener("submit", (e) => {
  e.preventDefault();
  const payload = {
    logDate: els.logDate.value,
    timeIn: els.timeIn.value,
    timeOut: els.timeOut.value,
    approvedOt: els.approvedOt.value,
    dayType: els.dayType.value,
    holidayRate: document.getElementById("rate-plus30").checked ? "plus30" : "double",
    notes: els.notes.value,
  };

  try {
    const editingId = els.logId.value ? Number(els.logId.value) : null;
    if (!editingId && selectedDates.size > 1) { saveMultiple(payload); return; }
    const stayOnCalendar = !g("tab-calendar").classList.contains("hidden");
    const record = buildLogRecord(payload, editingId);
    if (editingId) {
      updateLogById(editingId, record);
    } else {
      insertLog(record);
    }
    resetForm();
    refreshRateBadges();
    refreshDashboard();
    populateCutoffFilter();
    // Jump the table to whichever cut-off period this log belongs to,
    // so it's visible right away even if it's not the current period.
    els.cutoffFilter.value = record.cutoff_key;
    renderRecords(record.cutoff_key);
    syncGoalTo(record.cutoff_key);
    if (!stayOnCalendar) document.querySelector('.tab[data-tab="records"]').click();
  } catch (err) {
    alert(err.message);
  }
});

els.recordsBody.addEventListener("click", (e) => {
  const editId = e.target.getAttribute("data-edit");
  const deleteId = e.target.getAttribute("data-delete");

  if (editId) {
    const log = logs.find(l => l.id === Number(editId));
    if (!log) return;
    selectedDates.clear();
    lastClicked = null;
    syncSelectionUI();
    els.logId.value = log.id;
    els.logDate.value = log.log_date;
    updateDateTrigger();
    els.timeIn.value = log.time_in;
    els.timeOut.value = log.time_out;
    els.approvedOt.value = log.approved_ot_hours;
    els.notes.value = log.notes;
    els.dayType.value = log.day_type === "double" ? "holiday" : (log.day_type || "regular");
    document.getElementById(isHoliday(log) && holidayMult(log) !== 2 ? "rate-plus30" : "rate-double").checked = true;
    els.submitBtn.textContent = "Update log";
    els.cancelBtn.classList.remove("hidden");
    applyDayTypeUI();
  }

  const logDate = e.target.getAttribute("data-log-date");
  if (logDate) {
    resetForm();
    els.logDate.value = logDate;
    els.dayType.focus();
  }

  if (deleteId) {
    if (confirm("Delete this log entry?")) {
      deleteLogById(Number(deleteId));
      refreshAll();
    }
  }
});

// Tick rows (shift-click selects a range), select all, delete the selection in one go.
els.recordsBody.addEventListener("click", (e) => {
  const cb = e.target.closest("[data-sel]");
  if (!cb) return;
  const id = Number(cb.getAttribute("data-sel"));
  if (e.shiftKey && recLastClicked != null && visibleRecIds.includes(recLastClicked)) {
    const a = visibleRecIds.indexOf(recLastClicked), b = visibleRecIds.indexOf(id);
    for (const rid of visibleRecIds.slice(Math.min(a, b), Math.max(a, b) + 1)) cb.checked ? recSel.add(rid) : recSel.delete(rid);
  } else {
    cb.checked ? recSel.add(id) : recSel.delete(id);
  }
  recLastClicked = id;
  syncRecSel();
});
document.getElementById("rec-select-all").addEventListener("change", (e) => {
  if (e.target.checked) visibleRecIds.forEach(id => recSel.add(id)); else recSel.clear();
  syncRecSel();
});
document.getElementById("rec-clear").addEventListener("click", () => { recSel.clear(); recLastClicked = null; syncRecSel(); });
document.getElementById("rec-delete-sel").addEventListener("click", () => {
  const ids = new Set(recSel);
  if (!ids.size || !confirm(`Delete ${ids.size} log${ids.size === 1 ? "" : "s"}? This can't be undone.`)) return;
  logs = logs.filter(l => !ids.has(l.id));
  saveLogs(logs);
  recSel.clear();
  recLastClicked = null;
  refreshAll();
});

/* OT goal: pick a payday, set target OT hours, see the pay computation */
const GOALS_KEY = "ot_tracker_goals_v1";
function loadGoals() {
  try { return JSON.parse(localStorage.getItem(GOALS_KEY)) || {}; }
  catch (e) { return {}; }
}
function saveGoals() {
  try { localStorage.setItem(GOALS_KEY, JSON.stringify(goals)); }
  catch (e) { console.error("Could not save goals:", e); }
}
let goals = loadGoals();      // { cutoffKey: targetOtHours }
let goalKey = null;           // cut-off currently selected in the payday dropdown

const g = id => document.getElementById(id);

function nextPeriod(period) {
  const d = new Date(period.end + "T00:00:00");
  d.setDate(d.getDate() + 1);
  return getCutoffPeriod(d);
}
// Every cut-off whose payday hasn't passed yet (current one included),
// soonest first. Uses the same list as the Records dropdown.
function goalPeriods() {
  const today = toISODate(new Date());
  return listRecentCutoffs()
    .filter(p => p.payday >= today)
    .sort((a, b) => a.start < b.start ? -1 : a.start > b.start ? 1 : 0);
}

// Keep the OT goal dropdown on the same payday as the Records dropdown.
// Past cut-offs aren't in the goal list, so the goal dropdown stays as is for those.
function syncGoalTo(key) {
  if (goalPeriods().some(p => p.key === key)) {
    goalKey = key;
    renderGoal();
  }
}

// Working days left in a cut-off (Mon–Sat). For the current cut-off, today counts unless already logged.
function workdaysLeft(period) {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const todayISO = toISODate(today);
  const loggedToday = logs.some(l => l.log_date === todayISO);
  const periodStart = new Date(period.start + "T00:00:00");
  const end = new Date(period.end + "T00:00:00");
  const from = periodStart > today ? periodStart : today;
  let n = 0;
  for (const c = new Date(from); c <= end; c.setDate(c.getDate() + 1)) {
    if (c.getDay() === 0 || isOffSat(toISODate(c))) continue; // rest days
    if (loggedToday && toISODate(c) === todayISO) continue; // already logged
    n++;
  }
  return n;
}

function renderGoal() {
  const periods = goalPeriods();
  if (!periods.some(p => p.key === goalKey)) {
    // Default to the current cut-off (the list can start with an earlier one whose payday is still ahead).
    const curKey = getCutoffPeriod(new Date()).key;
    goalKey = (periods.find(p => p.key === curKey) || periods[0]).key;
  }
  const period = periods.find(p => p.key === goalKey);

  const sel = g("goal-payday");
  sel.innerHTML = periods.map(p =>
    `<option value="${p.key}">${p.paydayLabel} (${p.label.replace(/, \d{4}$/, "")})${goals[p.key] ? " – " + goals[p.key] + " hrs goal" : ""}</option>`
  ).join("");
  sel.value = goalKey;

  const goal = goals[goalKey];
  if (document.activeElement !== g("goal-input")) g("goal-input").value = goal != null ? goal : "";

  const rate = ratesFor(period.end).ot;
  g("goal-sub").classList.remove("ok");
  g("goal-sub").textContent = `OT rate ${peso(rate)} per hour`;

  const hasGoal = goal != null && goal > 0;
  g("goal-results").classList.toggle("hidden", !hasGoal);
  g("goal-empty").classList.toggle("hidden", hasGoal);
  if (!hasGoal) return;

  const base = summarizePeriod(period);                 // what your logged OT gives now
  // Progress only counts OT on days that have already happened; planned (future-dated) OT doesn't add to it yet.
  const todayISO = toISODate(new Date());
  const done = round2(getAllLogs(period.key).filter(l => l.log_date <= todayISO).reduce((s, l) => s + l.approved_ot_hours, 0));
  const targetHrs = Math.max(goal, base.totals.total_ot_hours); // the pay estimate still includes planned OT
  const proj = summarizePeriod(period, targetHrs).totals; // pay if you reach the goal
  const remaining = Math.max(0, round2(goal - done));
  const pct = Math.min(100, round2((done / goal) * 100));
  const days = workdaysLeft(period);
  const reached = done >= goal;

  // Estimate and computation
  g("goal-est-label").textContent = `Estimated salary on ${period.paydayLabel}`;
  g("goal-net").textContent = peso(proj.net_pay);
  const gain = round2(proj.net_pay - base.totals.net_pay);
  g("goal-gain").textContent = gain > 0
    ? `${peso(gain)} more than your logged OT`
    : (reached ? "Logged OT already meets this goal" : "Your planned OT already covers this goal");

  g("goal-basic").textContent = peso(proj.regular_pay);
  g("goal-ot-label").textContent = `Overtime (${targetHrs} hrs × ${peso(rate)})`;
  g("goal-ot").textContent = peso(proj.ot_pay);
  g("goal-nwnp-row").classList.toggle("hidden", !proj.no_work_deduction);
  g("goal-nwnp").textContent = "\u2212" + peso(proj.no_work_deduction);
  g("goal-premium-row").classList.toggle("hidden", !proj.premium_pay);
  g("goal-premium").textContent = peso(proj.premium_pay);
  g("goal-perf-row").classList.toggle("hidden", !proj.perfect_configured);
  g("goal-perf-row").firstElementChild.textContent = proj.perfect_attendance ? "Perfect attendance allowance" : "Perfect attendance allowance (not earned)";
  g("goal-perf").textContent = peso(proj.perfect_allowance);
  g("goal-rice-row").classList.toggle("hidden", !proj.rice_allowance);
  g("goal-rice").textContent = peso(proj.rice_allowance);
  g("goal-gross").textContent = peso(proj.gross_pay);
  g("goal-sss").textContent = "\u2212" + peso(proj.sss_share);
  g("goal-ph-row").classList.toggle("hidden", period.half !== "second");
  g("goal-ph").textContent = "\u2212" + peso(proj.philhealth_share);
  g("goal-pi-row").classList.toggle("hidden", period.half !== "first");
  g("goal-pi").textContent = "\u2212" + peso(proj.pagibig_share);
  g("goal-deduct").textContent = "\u2212" + peso(proj.total_deductions);
  g("goal-net2").textContent = peso(proj.net_pay);

  // Pace
  g("goal-done").textContent = `${done.toFixed(1)} hrs`;
  g("goal-done-sub").textContent = `of ${round2(goal)} hrs goal`;
  g("goal-progress-val").textContent = `${done.toFixed(1)} / ${round2(goal)} hrs (${pct}%)`;
  g("goal-remaining").textContent = `${remaining.toFixed(1)} hrs`;
  g("goal-remaining-sub").textContent = `about ${peso(round2(remaining * rate))}`;
  g("goal-perday").textContent = reached ? "None" : (days ? `${(remaining / days).toFixed(2)} hrs` : "--");
  g("goal-perday-sub").textContent = reached ? "goal reached" : `${days} work day${days === 1 ? "" : "s"} left`;
  g("goal-bar").style.width = `${pct}%`;

  const status = g("goal-status");
  status.classList.toggle("done", reached);
  if (reached) status.textContent = `Goal reached, ${round2(done - goal).toFixed(1)} hrs over.`;
  else if (!days) status.textContent = `No working days left in this cut-off. You're ${remaining.toFixed(1)} hrs short.`;
  else status.textContent = "";
}

function goalToast(msg) {
  const el = g("goal-sub");
  el.textContent = msg;
  el.classList.add("ok");
  setTimeout(renderGoal, 2500);
}

// OT goal dropdown: the Records dropdown follows to the same payday.
g("goal-payday").addEventListener("change", () => {
  goalKey = g("goal-payday").value;
  els.cutoffFilter.value = goalKey;
  renderRecords(goalKey);
  renderGoal();
});
g("goal-save-btn").addEventListener("click", () => {
  const val = parseFloat(g("goal-input").value);
  if (!(val > 0)) { goalToast("Enter a goal greater than 0."); return; }
  goals[goalKey] = round2(val);
  saveGoals();
  renderGoal();
  goalToast("Goal saved");
});
g("goal-clear-btn").addEventListener("click", () => {
  delete goals[goalKey];
  saveGoals();
  g("goal-input").value = "";
  renderGoal();
});
g("goal-input").addEventListener("keydown", e => { if (e.key === "Enter") g("goal-save-btn").click(); });

/* 13th month pay forecast: basic salary earned January to November, divided by 12.
   Only "No work, no pay" (absent) days reduce it. OT, holiday premium and
   allowances are not part of it. Each cut-off uses the salary in effect then. */
const TH_MONTHS = 11; // January to November
let thYear = new Date().getFullYear();

function thirteenthMonth(year) {
  const todayISO = toISODate(new Date());
  const months = [];
  let basic = 0, deducted = 0, absentDays = 0, earnedSoFar = 0;
  for (let m = 0; m < TH_MONTHS; m++) {
    let mBasic = 0, mDed = 0, mDays = 0, finished = true, started = false;
    for (const day of [1, 16]) {
      const p = getCutoffPeriod(new Date(year, m, day));
      const t = summarizePeriod(p).totals;
      mBasic += t.regular_pay;
      mDed += t.no_work_deduction;
      mDays += t.absent_days;
      if (p.end >= todayISO) finished = false;
      if (p.start <= todayISO) started = true;
      if (p.end < todayISO) earnedSoFar += t.regular_pay - t.no_work_deduction;
    }
    mBasic = round2(mBasic); mDed = round2(mDed);
    months.push({
      month: new Date(year, m, 1).toLocaleString("en-US", { month: "long" }),
      basic: mBasic, deducted: mDed, days: mDays, net: round2(mBasic - mDed),
      status: finished ? "Done" : started ? "In progress" : "Projected",
    });
    basic += mBasic; deducted += mDed; absentDays += mDays;
  }
  basic = round2(basic); deducted = round2(deducted); earnedSoFar = round2(earnedSoFar);
  const netBasic = round2(basic - deducted);
  return {
    months, basic, deducted, absentDays, netBasic, earnedSoFar,
    remaining: round2(netBasic - earnedSoFar),
    total: round2(netBasic / 12),
    full: round2(basic / 12),
  };
}

function renderThirteenth() {
  const cur = new Date().getFullYear();
  const sel = g("th-year");
  sel.innerHTML = [cur - 1, cur, cur + 1].map(y => `<option value="${y}">${y}</option>`).join("");
  sel.value = String(thYear);

  const r = thirteenthMonth(thYear);
  g("th-sub").textContent = `Basic pay from Jan 1 to Nov 30, ${thYear}, divided by 12. Full pay with no absences would be ${peso(r.full)}.`;
  g("th-total").textContent = peso(r.total);
  g("th-earned").textContent = peso(r.earnedSoFar);
  g("th-remaining").textContent = peso(r.remaining);
  g("th-reduced").textContent = r.deducted ? "\u2212" + peso(round2(r.full - r.total)) : peso(0);
  g("th-days").textContent = String(r.absentDays);

  const right = 'style="text-align:right"';
  g("th-body").innerHTML = r.months.map(m => `<tr>
      <td>${m.month}${m.days ? `<span class="day-tag">${m.days} absent</span>` : ""}</td>
      <td ${right}>${peso(m.basic)}</td>
      <td ${right}>${m.deducted ? "\u2212" + peso(m.deducted) : "\u2014"}</td>
      <td ${right}>${peso(m.net)}</td>
      <td style="padding-left:16px;color:var(--muted)">${m.status}</td>
    </tr>`).join("") + `<tr style="font-weight:600">
      <td>Total</td>
      <td ${right}>${peso(r.basic)}</td>
      <td ${right}>${r.deducted ? "\u2212" + peso(r.deducted) : "\u2014"}</td>
      <td ${right}>${peso(r.netBasic)}</td>
      <td></td>
    </tr>`;
}

g("th-year").addEventListener("change", () => { thYear = Number(g("th-year").value); renderThirteenth(); });

/* Tabs (bottom-right panel) */
document.querySelectorAll(".tab").forEach(btn => btn.addEventListener("click", () => {
  document.querySelectorAll(".tab").forEach(b => b.setAttribute("aria-selected", String(b === btn)));
  document.querySelectorAll(".tab-pane").forEach(p => p.classList.toggle("hidden", p.id !== "tab-" + btn.dataset.tab));
}));

/* Calendar: month view with multi-date selection */
let calYear = new Date().getFullYear();
let calMonth = new Date().getMonth();
const selectedDates = new Set();
let lastClicked = null;

function renderCalendar() {
  const todayISO = toISODate(new Date());
  const first = new Date(calYear, calMonth, 1);
  const dim = new Date(calYear, calMonth + 1, 0).getDate();
  const lead = first.getDay();
  const total = Math.ceil((lead + dim) / 7) * 7;
  const byDate = {};
  logs.forEach(l => { (byDate[l.log_date] = byDate[l.log_date] || []).push(l); });

  let html = "";
  for (let i = 0; i < total; i++) {
    const day = i - lead + 1;
    if (day < 1 || day > dim) { html += '<div class="cal-cell blank"></div>'; continue; }
    const date = new Date(calYear, calMonth, day);
    const iso = toISODate(date);
    const dl = byDate[iso] || [];
    const ot = round2(dl.reduce((sum, l) => sum + (l.approved_ot_hours || 0), 0));
    let badge = "";
    if (dl.some(l => l.day_type === "absent")) badge = '<span class="cal-b neg">No pay</span>';
    else if (dl.some(l => l.day_type === "paid_off")) badge = '<span class="cal-b mute">Paid off</span>';
    else if (dl.some(l => isHoliday(l))) badge = `<span class="cal-b">Holiday${ot ? " +" + ot + "h" : ""}</span>`;
    else if (dl.length) badge = ot > 0 ? `<span class="cal-b">OT ${ot}h</span>` : '<span class="cal-b mute">Logged</span>';
    if (!badge && isOffSat(iso)) badge = '<span class="cal-b mute">Sat off</span>';
    const cls = ["cal-cell"];
    if (date.getDay() === 0) cls.push("sun");
    if (iso === todayISO) cls.push("today");
    if (iso > todayISO) cls.push("future");
    if (day === 16) cls.push("cut");
    const sel = selectedDates.has(iso);
    if (sel) cls.push("selected");
    html += `<button type="button" class="${cls.join(" ")}" data-date="${iso}" aria-pressed="${sel}" aria-label="${date.toDateString()}"><span class="cal-n">${day}</span>${badge}</button>`;
  }
  g("cal-grid").innerHTML = html;
  g("cal-title").textContent = first.toLocaleString("en-US", { month: "long", year: "numeric" });

  // Take-home preview for the two cut-offs that fall in this month
  g("cal-sums").innerHTML = [new Date(calYear, calMonth, 1), new Date(calYear, calMonth, 16)].map(d => {
    const p = getCutoffPeriod(d);
    const t = summarizePeriod(p).totals;
    const upcoming = p.start > todayISO;
    return `<div class="cal-sum">
      <div><div class="cal-sum-l">${p.label} \u00b7 payday ${p.paydayLabel}</div>
        <button type="button" class="link-btn" data-pick="${p.key}">Select Mon\u2013Sat</button></div>
      <div class="cal-sum-r"><span>OT ${t.total_ot_hours.toFixed(1)} hrs</span><b>${peso(t.net_pay)}${upcoming ? " (projected)" : ""}</b></div>
    </div>`;
  }).join("");
}

function syncSelectionUI() {
  const sorted = [...selectedDates].sort();
  const n = sorted.length;
  if (n === 1) els.logDate.value = sorted[0];
  els.logDate.disabled = n > 1;

  const note = g("multi-note");
  note.classList.toggle("hidden", n < 2);
  if (n > 1) {
    const fmt = d => new Date(d + "T00:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" });
    const shown = sorted.slice(0, 5).map(fmt).join(", ") + (n > 5 ? ` +${n - 5} more` : "");
    note.textContent = `Saving to ${n} dates: ${shown}. Same times and day type for each.`;
  }
  els.submitBtn.textContent = els.logId.value ? "Update log" : (n > 1 ? `Save ${n} logs` : "Save log");

  g("cal-sel-text").textContent = n ? `${n} date${n === 1 ? "" : "s"} selected. Fill in the form to log ${n === 1 ? "it" : "them"}.` : "Click dates to select. Shift-click selects a range.";
  g("cal-clear").classList.toggle("hidden", !n);
  g("cal-remove").classList.toggle("hidden", !sorted.some(d => logs.some(l => l.log_date === d)));
  updateDateTrigger();
  renderCalendar();
  renderDatePicker();
}

// One log per selected date, all with the form's times and day type.
function saveMultiple(payload) {
  const dates = [...selectedDates].sort();
  const clash = dates.filter(d => logs.some(l => l.log_date === d)).length;
  if (clash && !confirm(`${clash} of the selected dates already ${clash === 1 ? "has a log" : "have logs"}. Replace ${clash === 1 ? "it" : "them"}?`)) return;
  // Mixed days (e.g. Mon-Fri) left on the normal time out: give each day its own
  const outs = new Set(dates.map(schedOut));
  const perDay = outs.size > 1 && outs.has(payload.timeOut);
  const records = dates.map(d => buildLogRecord(Object.assign({}, payload, { logDate: d }, perDay ? { timeOut: schedOut(d) } : {})));
  logs = logs.filter(l => !selectedDates.has(l.log_date));
  records.forEach(r => logs.push(r));
  saveLogs(logs);
  const onCalendar = !g("tab-calendar").classList.contains("hidden");
  const firstKey = records[0].cutoff_key;
  resetForm();
  refreshAll();
  if (!onCalendar) { // show the first saved date's cut-off in Records
    els.cutoffFilter.value = firstKey;
    renderRecords(firstKey);
    syncGoalTo(firstKey);
    document.querySelector('.tab[data-tab="records"]').click();
  }
}

// Shared by the calendar tab and the date picker popup.
function pickDate(iso, shift, seedFromForm) {
  if (els.logId.value) resetForm(); // leave edit mode
  // The date showing by default is only a placeholder: a plain click replaces it,
  // but a shift-click ranges from it.
  if (seedFromForm && shift && selectedDates.size === 0 && els.logDate.value) {
    selectedDates.add(els.logDate.value);
    lastClicked = els.logDate.value;
  }
  if (shift && lastClicked) {
    const [a, z] = lastClicked < iso ? [lastClicked, iso] : [iso, lastClicked];
    for (const d = new Date(a + "T00:00:00"); toISODate(d) <= z; d.setDate(d.getDate() + 1)) {
      if (d.getDay() !== 0 && !isOffSat(toISODate(d))) selectedDates.add(toISODate(d));
    }
    selectedDates.add(iso);
  } else if (selectedDates.has(iso)) {
    selectedDates.delete(iso);
    lastClicked = iso;
  } else {
    selectedDates.add(iso);
    lastClicked = iso;
  }
  if (selectedDates.size === 0) els.logDate.value = "";
  syncSelectionUI();
}

g("cal-grid").addEventListener("click", (e) => {
  const b = e.target.closest("[data-date]");
  if (!b) return;
  pickDate(b.dataset.date, e.shiftKey, false);
});

g("cal-sums").addEventListener("click", (e) => {
  const b = e.target.closest("[data-pick]");
  if (!b) return;
  if (els.logId.value) resetForm();
  const [start, end] = b.dataset.pick.split("_");
  for (const d = new Date(start + "T00:00:00"); toISODate(d) <= end; d.setDate(d.getDate() + 1)) {
    if (d.getDay() !== 0 && !isOffSat(toISODate(d))) selectedDates.add(toISODate(d));
  }
  lastClicked = null;
  syncSelectionUI();
});

g("cal-prev").addEventListener("click", () => { calMonth--; if (calMonth < 0) { calMonth = 11; calYear--; } renderCalendar(); });
g("cal-next").addEventListener("click", () => { calMonth++; if (calMonth > 11) { calMonth = 0; calYear++; } renderCalendar(); });
g("cal-today").addEventListener("click", () => { const n = new Date(); calYear = n.getFullYear(); calMonth = n.getMonth(); renderCalendar(); });
g("cal-clear").addEventListener("click", () => { selectedDates.clear(); lastClicked = null; els.logDate.value = ""; syncSelectionUI(); });
g("cal-remove").addEventListener("click", () => {
  const n = logs.filter(l => selectedDates.has(l.log_date)).length;
  if (!n || !confirm(`Remove ${n} log${n === 1 ? "" : "s"} on the selected dates?`)) return;
  logs = logs.filter(l => !selectedDates.has(l.log_date));
  saveLogs(logs);
  selectedDates.clear();
  lastClicked = null;
  refreshAll();
  syncSelectionUI();
});
// Typing a different date in the form moves a single calendar selection with it.
els.logDate.addEventListener("change", () => {
  if (selectedDates.size === 1) {
    selectedDates.clear();
    if (els.logDate.value) selectedDates.add(els.logDate.value);
    syncSelectionUI();
  }
});

/* Date field: popup calendar that allows several dates */
let dpYear = new Date().getFullYear();
let dpMonth = new Date().getMonth();

function updateDateTrigger() {
  const fmt = d => new Date(d + "T00:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  const n = selectedDates.size;
  let text = "Select date(s)";
  if (n > 1) text = `${n} dates selected`;
  else if (n === 1) text = fmt([...selectedDates][0]);
  else if (els.logDate.value) text = fmt(els.logDate.value);
  g("date-trigger-text").textContent = text;
  cwsTimeDefault();
}

function datePickerOpen() { return !g("datepop").classList.contains("hidden"); }

function positionDatePicker() {
  if (!datePickerOpen()) return;
  const pop = g("datepop");
  const r = g("date-trigger").getBoundingClientRect();
  const ph = pop.offsetHeight, pw = pop.offsetWidth;
  let top = r.bottom + 6;
  if (top + ph > window.innerHeight - 8) top = Math.max(8, r.top - ph - 6);
  const left = Math.max(8, Math.min(r.left, window.innerWidth - pw - 8));
  pop.style.top = top + "px";
  pop.style.left = left + "px";
}

function renderDatePicker() {
  if (!datePickerOpen()) return;
  const editing = !!els.logId.value;
  const eff = selectedDates.size ? selectedDates : new Set(els.logDate.value ? [els.logDate.value] : []);
  const todayISO = toISODate(new Date());
  const first = new Date(dpYear, dpMonth, 1);
  const dim = new Date(dpYear, dpMonth + 1, 0).getDate();
  const logged = new Set(logs.map(l => l.log_date));
  let html = "";
  for (let i = 0; i < first.getDay(); i++) html += "<span></span>";
  for (let day = 1; day <= dim; day++) {
    const date = new Date(dpYear, dpMonth, day);
    const iso = toISODate(date);
    const cls = ["dp-cell"];
    if (date.getDay() === 0) cls.push("sun");
    if (iso === todayISO) cls.push("today");
    if (eff.has(iso)) cls.push("selected");
    if (logged.has(iso)) cls.push("has");
    html += `<button type="button" class="${cls.join(" ")}" data-dp="${iso}" aria-pressed="${eff.has(iso)}" aria-label="${date.toDateString()}">${day}</button>`;
  }
  g("dp-grid").innerHTML = html;
  g("dp-title").textContent = first.toLocaleString("en-US", { month: "long", year: "numeric" });
  g("dp-count").textContent = editing ? "" : (eff.size ? `${eff.size} selected` : "");
  g("dp-hint").textContent = editing ? "Pick the new date for this log." : "Click to add or remove dates. Shift-click for a range. A dot marks days that already have a log.";
  g("dp-clear").classList.toggle("hidden", editing);
  positionDatePicker();
}

function openDatePicker() {
  const base = selectedDates.size ? [...selectedDates].sort()[0] : (els.logDate.value || toISODate(new Date()));
  const d = new Date(base + "T00:00:00");
  dpYear = d.getFullYear(); dpMonth = d.getMonth();
  g("datepop").classList.remove("hidden");
  g("date-trigger").setAttribute("aria-expanded", "true");
  renderDatePicker();
}
function closeDatePicker() {
  g("datepop").classList.add("hidden");
  g("date-trigger").setAttribute("aria-expanded", "false");
}

g("date-trigger").addEventListener("click", () => { datePickerOpen() ? closeDatePicker() : openDatePicker(); });
g("dp-done").addEventListener("click", closeDatePicker);
g("dp-prev").addEventListener("click", () => { dpMonth--; if (dpMonth < 0) { dpMonth = 11; dpYear--; } renderDatePicker(); });
g("dp-next").addEventListener("click", () => { dpMonth++; if (dpMonth > 11) { dpMonth = 0; dpYear++; } renderDatePicker(); });
g("dp-clear").addEventListener("click", () => {
  selectedDates.clear(); lastClicked = null; els.logDate.value = "";
  syncSelectionUI();
});
g("dp-today").addEventListener("click", () => {
  const n = new Date();
  dpYear = n.getFullYear(); dpMonth = n.getMonth();
  const iso = toISODate(n);
  if (els.logId.value) { els.logDate.value = iso; updateDateTrigger(); closeDatePicker(); return; }
  const eff = selectedDates.size ? selectedDates : new Set([els.logDate.value]);
  if (eff.has(iso)) renderDatePicker(); else pickDate(iso, false, true);
});
g("dp-grid").addEventListener("click", (e) => {
  const b = e.target.closest("[data-dp]");
  if (!b) return;
  const iso = b.dataset.dp;
  if (els.logId.value) { // editing one log: just move it to the picked date
    els.logDate.value = iso;
    updateDateTrigger();
    closeDatePicker();
    return;
  }
  pickDate(iso, e.shiftKey, true);
});
document.addEventListener("pointerdown", (e) => {
  if (!datePickerOpen()) return;
  if (g("datepop").contains(e.target) || g("date-trigger").contains(e.target)) return;
  closeDatePicker();
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeDatePicker(); });
window.addEventListener("resize", positionDatePicker);
window.addEventListener("scroll", positionDatePicker, true);

/* Perfect attendance per cut-off */
document.querySelectorAll('input[name="att"]').forEach(r => r.addEventListener("change", () => {
  attendance[els.cutoffFilter.value] = r.value === "yes";
  saveAttendance();
  refreshAll();
}));
document.getElementById("att-auto").addEventListener("click", () => {
  delete attendance[els.cutoffFilter.value];
  saveAttendance();
  refreshAll();
});

/* Init */
els.logDate.value = toISODate(new Date());
els.salaryEffective.value = "";
renderSettings();
resetForm();
refreshAll();
