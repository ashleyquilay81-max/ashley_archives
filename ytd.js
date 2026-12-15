/* =========================================================================
   ytd.js - Year-to-date earnings and income tax estimate
   Load AFTER overtime.js (and budget.js). Read-only: it never changes your
   logs, settings or take-home. It reuses summarizePeriod() for every cut-off
   and adds a "YTD & tax" tab next to Settings.

   Main function:  ytdSummary(year)  ->  { rows, paid, full, thirteenth, tax }
   ========================================================================= */

// First year to track (tracking starts January 2027)
const YTD_FIRST_YEAR = 2027;

// Which year does a cut-off belong to?
//   "payday": the year its payday falls. This is how BIR counts pay (when it is
//             received), so the Dec 16-31 cut-off, paid Jan 5, counts in the NEW year.
//   "period": the year its dates fall in.
const YTD_BASIS = "payday";

// ---- Tax rules (TRAIN law table, in force since Jan 1, 2023) ----
const YTD_TAX_EXEMPT_LIMIT = 250000;     // first P250,000 of the year is tax-free
const YTD_BENEFITS_EXEMPT_CAP = 90000;   // 13th month + other bonuses are tax-free up to this
const YTD_RICE_EXEMPT_MONTHLY = 2500;    // rice subsidy tax-free limit per month (RR 29-2025)
// Perfect attendance allowance is not on BIR's de minimis list, so it is treated as taxable.
// Set to false if your employer treats it as tax-free (the effect is at most 15% of it).
const YTD_PERFECT_ATT_TAXABLE = true;
const YTD_TAX_BRACKETS = [
  { over: 0,       base: 0,       rate: 0.00 },
  { over: 250000,  base: 0,       rate: 0.15 },
  { over: 400000,  base: 22500,   rate: 0.20 },
  { over: 800000,  base: 102500,  rate: 0.25 },
  { over: 2000000, base: 402500,  rate: 0.30 },
  { over: 8000000, base: 2202500, rate: 0.35 },
];

function ytdBracket(income) {
  let row = YTD_TAX_BRACKETS[0];
  for (const b of YTD_TAX_BRACKETS) if (income > b.over) row = b;
  return row;
}
// Income tax for a whole year of taxable income
function ytdAnnualTax(taxableIncome) {
  const x = Math.max(0, taxableIncome);
  const b = ytdBracket(x);
  return round2(b.base + (x - b.over) * b.rate);
}
// What the employer withholds on ONE cut-off. BIR's semi-monthly table is the annual
// table divided by 24 (matches it to within a few centavos).
function ytdWithholding(cutoffTaxable) {
  return round2(ytdAnnualTax(Math.max(0, cutoffTaxable) * 24) / 24);
}

// The cut-offs that belong to `year`
function ytdCutoffs(year) {
  const cands = [getCutoffPeriod(new Date(year - 1, 11, 16))];   // Dec 16-31 of last year (paid Jan 5)
  for (let m = 0; m < 12; m++) {
    cands.push(getCutoffPeriod(new Date(year, m, 1)));
    cands.push(getCutoffPeriod(new Date(year, m, 16)));
  }
  const yr = String(year);
  return cands
    .filter(p => (YTD_BASIS === "payday" ? p.payday : p.start).slice(0, 4) === yr)
    .sort((a, b) => (a.start < b.start ? -1 : 1));
}

// One cut-off: earnings, contributions, taxable pay and the tax a payslip would withhold
function ytdRow(p, todayISO) {
  const t = summarizePeriod(p).totals;
  const riceTaxFree = Math.min(t.rice_allowance, round2(YTD_RICE_EXEMPT_MONTHLY / 2));
  const perfTaxable = YTD_PERFECT_ATT_TAXABLE ? t.perfect_allowance : 0;
  const taxableAllow = round2(perfTaxable + (t.rice_allowance - riceTaxFree));
  const exemptAllow = round2(t.allowance_total - taxableAllow);
  // Taxable pay = gross pay - SSS/PhilHealth/Pag-IBIG + the taxable part of allowances
  const taxable = round2(t.gross_pay - t.total_deductions + taxableAllow);
  const withheld = ytdWithholding(taxable);
  return {
    period: p,
    paid: p.payday <= todayISO,
    basic: round2(t.regular_pay - t.no_work_deduction),
    ot: t.ot_pay,
    premium: t.premium_pay,
    gross: t.gross_pay,
    allowances: t.allowance_total,
    earnings: round2(t.gross_pay + t.allowance_total),
    sss: t.sss_share,
    philhealth: t.philhealth_share,
    pagibig: t.pagibig_share,
    contributions: t.total_deductions,
    exemptAllow,
    taxable,
    withheld,
    net: t.net_pay,                              // take-home before any income tax
    netAfterTax: round2(t.net_pay - withheld),
  };
}

function ytdTotals(list) {
  const out = { paydays: list.length };
  ["basic", "ot", "premium", "gross", "allowances", "earnings", "sss", "philhealth", "pagibig",
    "contributions", "exemptAllow", "taxable", "withheld", "net", "netAfterTax"]
    .forEach(k => { out[k] = round2(list.reduce((s, r) => s + r[k], 0)); });
  return out;
}

/* The main function.
   paid = cut-offs already paid (payday today or earlier), full = the whole year projected
   (unlogged days count as basic pay only, logged or planned OT is included). */
function ytdSummary(year = Math.max(new Date().getFullYear(), YTD_FIRST_YEAR)) {
  const today = toISODate(new Date());
  const rows = ytdCutoffs(year).map(p => ytdRow(p, today));
  const paid = ytdTotals(rows.filter(r => r.paid));
  const full = ytdTotals(rows);

  // 13th month pay (paid by Dec 24): tax-free up to P90,000
  const thAmount = thirteenthMonth(year).total;
  const thExempt = Math.min(thAmount, YTD_BENEFITS_EXEMPT_CAP);
  const thTaxable = round2(thAmount - thExempt);
  const thReceived = today >= `${year}-12-24`;

  const paidTaxable = round2(paid.taxable + (thReceived ? thTaxable : 0));
  const fullTaxable = round2(full.taxable + thTaxable);
  const fullTax = ytdAnnualTax(fullTaxable);
  const room = round2(YTD_TAX_EXEMPT_LIMIT - fullTaxable);          // > 0: still under the limit
  const otRate = ratesFor(`${year}-12-31`).ot;

  return {
    year, basis: YTD_BASIS, today, rows, paid, full,
    thirteenth: { amount: thAmount, exempt: thExempt, taxable: thTaxable, received: thReceived },
    tax: {
      limit: YTD_TAX_EXEMPT_LIMIT,
      paidTaxable,
      paidTax: ytdAnnualTax(paidTaxable),       // tax on what you have been paid so far
      fullTaxable,
      fullTax,                                  // estimated tax for the whole year
      bracketRate: ytdBracket(fullTaxable).rate,
      withheldPaid: paid.withheld,              // what payslips would have withheld so far
      withheldFull: full.withheld,
      yearEndAdjustment: round2(full.withheld - fullTax),   // > 0 refund, < 0 still owed
      room,
      otRate,
      otHoursRoom: room > 0 && otRate > 0 ? Math.floor(room / otRate) : 0,
    },
  };
}

/* ---- "YTD & tax" tab ---- */
(function ytdUI() {
  const proto = document.querySelector('.tab[data-tab="settings"]') || document.querySelector(".tab");
  const settingsPane = document.getElementById("tab-settings");
  if (!proto || !settingsPane) { console.warn("ytd.js: tab bar not found. ytdSummary() still works."); return; }

  let year = Math.max(new Date().getFullYear(), YTD_FIRST_YEAR);

  const style = document.createElement("style");
  style.textContent = `
    #tab-ytd .ytd-head{display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between}
    #tab-ytd .ytd-box{border:1px solid var(--line);border-radius:10px;padding:12px 14px;margin:12px 0;line-height:1.45}
    #tab-ytd .ytd-box p{margin:0 0 6px}
    #tab-ytd .ytd-box p:last-child{margin:0}
    #tab-ytd .ytd-track{height:8px;border-radius:99px;background:var(--line);overflow:hidden;margin:8px 0 4px}
    #tab-ytd .ytd-fill{height:100%;background:var(--accent)}
    #tab-ytd .ytd-fill.over{background:var(--neg)}
    #tab-ytd .ytd-wrap{overflow-x:auto}
    #tab-ytd table{width:100%;border-collapse:collapse;font-size:13px}
    #tab-ytd th,#tab-ytd td{padding:6px 8px;border-bottom:1px solid var(--line);text-align:right;white-space:nowrap}
    #tab-ytd th:first-child,#tab-ytd td:first-child{text-align:left}
    #tab-ytd th{font-weight:500;color:var(--muted)}
    #tab-ytd .strong td{font-weight:600}
    #tab-ytd .soft td{color:var(--muted)}
    #tab-ytd .proj td{color:var(--muted)}
    #tab-ytd .ytd-note{font-size:12px;color:var(--muted);margin:8px 0 0}
    #tab-ytd details{margin-top:14px}
    #tab-ytd summary{cursor:pointer;font-size:13px;margin-bottom:8px}`;
  document.head.appendChild(style);

  // New tab button (before Settings) and its pane
  const tab = proto.cloneNode(false);
  tab.removeAttribute("id");
  tab.dataset.tab = "ytd";
  tab.textContent = "YTD & tax";
  tab.setAttribute("aria-selected", "false");
  if (tab.hasAttribute("aria-controls")) tab.setAttribute("aria-controls", "tab-ytd");
  proto.parentElement.insertBefore(tab, proto);

  const pane = document.createElement("div");
  pane.id = "tab-ytd";
  pane.className = "tab-pane hidden";
  settingsPane.after(pane);

  const minus = v => (v ? "\u2212" + peso(v) : peso(0));

  function render() {
    const r = ytdSummary(year);
    const { paid, full, tax, thirteenth: th } = r;
    const limit = tax.limit;

    let opts = "";
    const lastYear = Math.max(YTD_FIRST_YEAR, new Date().getFullYear());
    for (let y = YTD_FIRST_YEAR; y <= lastYear; y++) opts += `<option value="${y}"${y === year ? " selected" : ""}>${y}</option>`;

    // Do I have tax?
    let verdict;
    if (tax.fullTax <= 0) {
      verdict = `<p><b>No income tax expected for ${year}.</b> Your projected taxable income is ${peso(tax.fullTaxable)}, which is ${peso(tax.room)} under the ${peso(limit)} tax-free limit.</p>
        <p>That leaves room for about ${tax.otHoursRoom} more OT hours (at ${peso(tax.otRate)}/hr) before any tax starts.</p>`;
    } else {
      verdict = `<p><b>Expect income tax of about ${peso(tax.fullTax)} for ${year}.</b> Your projected taxable income is ${peso(tax.fullTaxable)}, which is ${peso(-tax.room)} over the ${peso(limit)} tax-free limit. The excess is taxed at ${Math.round(tax.bracketRate * 100)}%.</p>`;
    }
    if (tax.withheldFull > 0 || tax.fullTax > 0) {
      const adj = tax.yearEndAdjustment;
      verdict += `<p>Payslips: your employer withholds tax per cut-off using BIR's table, about ${peso(tax.withheldFull)} over the year (${peso(tax.withheldPaid)} so far). ` +
        (adj > 0.5 ? `The yearly tax is lower, so about ${peso(adj)} should be refunded at year-end.`
          : adj < -0.5 ? `The yearly tax is higher by about ${peso(-adj)}, which is usually caught up on the last payroll of the year.`
          : "That matches the yearly tax.") + `</p>`;
    }

    // Progress toward the tax-free limit, based on pay received so far
    const pct = Math.min(100, Math.max(0, tax.paidTaxable / limit * 100));
    const over = tax.paidTaxable > limit;
    const progress = `<div class="ytd-track"><div class="ytd-fill${over ? " over" : ""}" style="width:${pct}%"></div></div>
      <div class="ytd-note" style="margin:0">${peso(tax.paidTaxable)} taxable so far of the ${peso(limit)} tax-free limit (${pct.toFixed(0)}%)</div>`;

    const row = (label, a, b, cls = "") => `<tr${cls ? ` class="${cls}"` : ""}><td>${label}</td><td>${a}</td><td>${b}</td></tr>`;
    const both = (label, k, cls) => row(label, peso(paid[k]), peso(full[k]), cls);
    const bothLess = (label, k) => row(label, minus(paid[k]), minus(full[k]));

    const summary = `<div class="ytd-wrap"><table>
      <thead><tr><th></th><th>Paid so far</th><th>Full year (projected)</th></tr></thead>
      <tbody>
        ${row("Paydays", paid.paydays, full.paydays)}
        ${both("Basic pay", "basic")}
        ${both("Overtime", "ot")}
        ${full.premium || paid.premium ? both("Holiday premium", "premium") : ""}
        ${both("Gross pay", "gross", "strong")}
        ${both("Allowances", "allowances")}
        ${both("Total earnings", "earnings", "strong")}
        ${bothLess("SSS", "sss")}
        ${bothLess("PhilHealth", "philhealth")}
        ${bothLess("Pag-IBIG", "pagibig")}
        ${bothLess("Tax-free allowances", "exemptAllow")}
        ${row("13th month pay, December (tax-free up to " + peso(YTD_BENEFITS_EXEMPT_CAP) + ")", th.received ? peso(th.amount) : "\u2014", peso(th.amount), "soft")}
        ${th.taxable ? row("13th month above the limit (taxable)", th.received ? peso(th.taxable) : "\u2014", peso(th.taxable)) : ""}
        ${row("Taxable income", peso(tax.paidTaxable), peso(tax.fullTaxable), "strong")}
        ${row("Income tax (yearly table)", peso(tax.paidTax), peso(tax.fullTax), "strong")}
        ${row("Tax withheld by payslips", peso(tax.withheldPaid), peso(tax.withheldFull))}
        ${both("Take-home before tax", "net")}
        ${both("Take-home after withheld tax", "netAfterTax", "strong")}
      </tbody></table></div>`;

    const detail = `<details><summary>Every payday</summary><div class="ytd-wrap"><table>
      <thead><tr><th>Payday</th><th>Earnings</th><th>Contributions</th><th>Taxable</th><th>Tax (table)</th><th>Take-home after tax</th></tr></thead>
      <tbody>${r.rows.map(x => `<tr${x.paid ? "" : ' class="proj"'}>
        <td>${x.period.paydayLabel}<br><span class="ytd-note" style="margin:0">${x.period.label}${x.paid ? "" : " \u00b7 projected"}</span></td>
        <td>${peso(x.earnings)}</td><td>${minus(x.contributions)}</td><td>${peso(x.taxable)}</td><td>${peso(x.withheld)}</td><td>${peso(x.netAfterTax)}</td></tr>`).join("")}
      </tbody></table></div></details>`;

    const firstPay = r.rows[0] ? r.rows[0].period.paydayLabel : "";
    const basisNote = YTD_BASIS === "payday"
      ? `Each cut-off counts in the year its payday falls, so the Dec 16\u201331 cut-off paid on Jan 5 counts in the new year.`
      : `Each cut-off counts in the year its dates fall in.`;

    pane.innerHTML = `
      <div class="ytd-head">
        <h3 style="margin:0;font-size:16px">Year-to-date earnings &amp; tax</h3>
        <label>Year <select id="ytd-year">${opts}</select></label>
      </div>
      <div class="ytd-box">${verdict}${progress}</div>
      ${paid.paydays === 0 ? `<p class="ytd-note">No ${year} paydays yet. The first one is ${firstPay}. Figures below are projections.</p>` : ""}
      ${summary}
      ${detail}
      <p class="ytd-note">${basisNote} This is an estimate. It assumes you are not a minimum wage earner (they pay no income tax), your rice allowance stays within ${peso(YTD_RICE_EXEMPT_MONTHLY)} a month, and your perfect attendance allowance is ${YTD_PERFECT_ATT_TAXABLE ? "taxable" : "tax-free"}. Take-home elsewhere in this app does not subtract income tax. Your payslip is the final word.</p>`;
  }

  pane.addEventListener("change", e => {
    if (e.target.id === "ytd-year") { year = Number(e.target.value); render(); }
  });
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach(b => b.setAttribute("aria-selected", String(b === tab)));
    document.querySelectorAll(".tab-pane").forEach(p => p.classList.toggle("hidden", p.id !== "tab-ytd"));
    render();
  });
})();