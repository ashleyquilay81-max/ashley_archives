/* =========================================================================
   workout.js - Workout tracker
   Log lifts (type, exercise, weight, sets, reps), get progressive-overload
   targets, and keep age / weight / height for reference.
   Wrapped in an IIFE so nothing clashes with overtime.js / budget.js.
   ========================================================================= */
(function () {
  const LOG_KEY = "ot_tracker_workouts_v1";
  const PROFILE_KEY = "ot_tracker_wprofile_v1";
  const $ = (id) => document.getElementById(id);

  /* Rep ranges per goal: hit the top of the range, then add weight (double progression) */
  const GOALS = {
    muscle:    { label: "Build muscle", lo: 8,  hi: 12 },
    strength:  { label: "Get stronger", lo: 3,  hi: 6 },
    endurance: { label: "Endurance",    lo: 12, hi: 20 },
  };
  const DEFAULT_EXERCISES = [
    ["Bench press", "Chest"], ["Incline dumbbell press", "Chest"], ["Push-up", "Chest"],
    ["Overhead press", "Shoulders"], ["Lateral raise", "Shoulders"],
    ["Barbell row", "Back"], ["Lat pulldown", "Back"], ["Pull-up", "Back"], ["Deadlift", "Back"],
    ["Squat", "Legs"], ["Leg press", "Legs"], ["Romanian deadlift", "Legs"], ["Lunges", "Legs"],
    ["Bicep curl", "Arms"], ["Tricep pushdown", "Arms"],
    ["Plank", "Core"], ["Crunch", "Core"],
  ];

  function load(key, fallback) {
    try { const raw = localStorage.getItem(key); if (raw) return JSON.parse(raw); } catch (e) {}
    return fallback;
  }
  function save(key, val) { try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) {} }

  let logs = load(LOG_KEY, []);
  if (!Array.isArray(logs)) logs = [];
  let profile = load(PROFILE_KEY, {});
  if (!profile || typeof profile !== "object") profile = {};
  let filterKey = "";
  let suggestion = null; // numbers offered by the live hint

  /* ---------- helpers ---------- */
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const pad = (n) => String(n).padStart(2, "0");
  function todayISO() { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
  function dayNum(iso) { const [y, m, d] = iso.split("-").map(Number); return Date.UTC(y, m - 1, d) / 86400000; }
  const fmt = (n) => String(+Number(n).toFixed(2));
  const fmtLoad = (w) => (w === 0 ? "Bodyweight" : `${fmt(w)} kg`);
  function fmtDate(iso) {
    const [y, m, d] = iso.split("-").map(Number);
    const opts = y === new Date().getFullYear() ? { day: "numeric", month: "short" } : { day: "numeric", month: "short", year: "numeric" };
    return new Date(y, m - 1, d).toLocaleDateString("en", opts);
  }
  const keyOf = (name) => name.trim().toLowerCase().replace(/\s+/g, " ");

  function groupByExercise(upTo, skipId) {
    const map = new Map();
    for (const l of logs) {
      if ((upTo && l.date > upTo) || l.id === skipId) continue;
      const k = keyOf(l.exercise);
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(l);
    }
    for (const list of map.values()) list.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id));
    return map;
  }

  /* ---------- progressive overload ---------- */
  function incrementFor(e) { return e.weight < 20 ? 1 : (e.type === "Legs" ? 5 : 2.5); }

  function advise(list, today) {
    const { lo, hi } = GOALS[profile.goal] || GOALS.muscle;
    const last = list[list.length - 1];
    const prev = list.length > 1 ? list[list.length - 2] : null;
    const gap = dayNum(today) - dayNum(last.date);
    const inc = incrementFor(last);
    const r1 = (x) => Math.max(0, Math.round(x * 2) / 2);
    const next = { weight: last.weight, sets: Math.max(last.sets, 3), reps: last.reps };
    const recent = list.slice(-3);
    const stalled = recent.length === 3 && recent.every((e) => e.weight === last.weight) && last.reps <= recent[0].reps && last.reps < hi;
    let reason, flag = "hold";

    if (gap >= 28) {
      flag = "back";
      next.weight = r1(last.weight * 0.9);
      reason = `It has been ${gap} days. Ease back in about 10% lighter and rebuild.`;
    } else if (gap >= 14) {
      flag = "back";
      reason = `It has been ${gap} days. Repeat your last numbers before pushing further.`;
    } else if (stalled && last.weight > 0) {
      flag = "deload";
      next.weight = r1(last.weight * 0.9);
      next.reps = hi;
      reason = `No progress over your last 3 sessions at ${fmt(last.weight)} kg. Drop about 10% and work back up; it usually breaks the plateau.`;
    } else if (last.reps >= hi) {
      flag = "up";
      next.reps = lo;
      if (last.weight === 0) {
        next.weight = 2.5;
        reason = `You reached ${hi} bodyweight reps. Add 2.5 kg (or a harder variation) and rebuild from ${lo} reps.`;
      } else {
        next.weight = last.weight + inc;
        reason = `You hit the top of your ${lo}\u2013${hi} rep range, so add ${fmt(inc)} kg and rebuild from ${lo} reps.`;
      }
    } else if (last.reps < lo) {
      if (prev && prev.weight === last.weight && prev.reps < lo && last.weight > 0) {
        flag = "deload";
        next.weight = r1(last.weight - inc);
        next.reps = lo;
        reason = `Under ${lo} reps twice in a row at ${fmt(last.weight)} kg. Go down ${fmt(inc)} kg and own ${lo} reps first.`;
      } else {
        next.reps = last.reps + 1;
        reason = `Below your ${lo}\u2013${hi} rep range. Keep ${fmtLoad(last.weight)} and add a rep or two until you reach ${lo}.`;
      }
    } else {
      next.reps = last.reps + 1;
      reason = `Keep ${fmtLoad(last.weight)} and add a rep per set. Once you reach ${hi} reps, add weight.`;
    }
    if (last.sets < 3) reason += " Aim for at least 3 sets.";
    return { last, next, reason, flag, count: list.length, first: list[0] };
  }

  const fmtNext = (n) => `${fmtLoad(n.weight)} \u00d7 ${n.sets} sets \u00d7 ${n.reps} reps`;

  /* ---------- rendering ---------- */
  function renderDatalist() {
    const seen = new Map();
    DEFAULT_EXERCISES.forEach(([n]) => seen.set(keyOf(n), n));
    logs.forEach((l) => seen.set(keyOf(l.exercise), l.exercise));
    $("wk-exercise-list").innerHTML = [...seen.values()].sort().map((n) => `<option value="${esc(n)}"></option>`).join("");
  }

  function renderAdvice() {
    const today = todayISO();
    const goal = GOALS[profile.goal] || GOALS.muscle;
    $("wk-advice-sub").textContent = `Goal: ${goal.label} (${goal.lo}\u2013${goal.hi} reps)`;
    const groups = groupByExercise(today);
    if (!groups.size) {
      $("wk-advice").innerHTML = '<p class="goal-empty">Log a workout and your next target for each exercise will show up here.</p>';
      return;
    }
    const items = [...groups.values()].map((list) => advise(list, today))
      .sort((x, y) => (x.last.date < y.last.date ? 1 : x.last.date > y.last.date ? -1 : y.last.id - x.last.id));
    // Group by workout type (an exercise belongs to the type of its latest log)
    const byType = new Map();
    items.forEach((a) => { if (!byType.has(a.last.type)) byType.set(a.last.type, []); byType.get(a.last.type).push(a); });
    const order = ["Chest", "Back", "Shoulders", "Arms", "Legs", "Core", "Full body", "Other"];
    const types = [...byType.keys()].sort((x, y) => (order.indexOf(x) + 1 || 99) - (order.indexOf(y) + 1 || 99) || (x < y ? -1 : 1));
    $("wk-advice").innerHTML = types.map((type) => `
      <div class="wk-group">
        <p class="wk-group-title">${esc(type)}<span>${byType.get(type).length} exercise${byType.get(type).length === 1 ? "" : "s"}</span></p>
        ${byType.get(type).map(adviceCard).join("")}
      </div>`).join("");
  }

  function adviceCard(a) {
    return `
      <div class="wk-card${a.flag === "deload" || a.flag === "back" ? " warn" : ""}">
        <div class="wk-card-head">
          <p class="name">${esc(a.last.exercise)}</p>
          <p class="wk-last">Last ${fmtDate(a.last.date)}: ${fmtLoad(a.last.weight)} \u00d7 ${a.last.sets} \u00d7 ${a.last.reps}</p>
        </div>
        <div class="wk-next"><span class="lbl">Next time</span><span class="val">${fmtNext(a.next)}</span></div>
        <p class="wk-why">${esc(a.reason)}</p>
        ${a.count > 1 ? `<p class="wk-why">${a.first.weight === a.last.weight ? `${a.count} sessions at ${fmtLoad(a.last.weight)}` : `Trend: ${fmtLoad(a.first.weight)} \u2192 ${fmtLoad(a.last.weight)} across ${a.count} sessions`}</p>` : ""}
      </div>`;
  }

  function renderHistory() {
    const sel = $("wk-filter");
    const names = new Map();
    logs.forEach((l) => names.set(keyOf(l.exercise), l.exercise));
    if (filterKey && !names.has(filterKey)) filterKey = "";
    sel.innerHTML = '<option value="">All exercises</option>' +
      [...names.entries()].sort((a, b) => (a[1] < b[1] ? -1 : 1)).map(([k, n]) => `<option value="${esc(k)}">${esc(n)}</option>`).join("");
    sel.value = filterKey;

    const rows = logs.filter((l) => !filterKey || keyOf(l.exercise) === filterKey)
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.id - a.id));
    $("wk-empty").classList.toggle("hidden", rows.length > 0);
    $("wk-body").innerHTML = rows.map((l) => {
      const vol = l.weight * l.sets * l.reps;
      return `
      <tr>
        <td class="lft">${fmtDate(l.date)}</td>
        <td class="lft">${esc(l.exercise)}<span class="day-tag">${esc(l.type)}</span>${l.notes ? `<div class="wk-note">${esc(l.notes)}</div>` : ""}</td>
        <td class="num">${fmtLoad(l.weight)}</td>
        <td class="num">${l.sets} \u00d7 ${l.reps}</td>
        <td class="num">${vol ? fmt(vol) : "\u2014"}</td>
        <td class="lft actions">
          <button type="button" data-wk-edit="${l.id}" class="link-btn edit">Edit</button>
          <button type="button" data-wk-del="${l.id}" class="link-btn delete">Delete</button>
        </td>
      </tr>`;
    }).join("");
  }

  function weeklyGoal() {
    const min = Math.min(7, Math.max(1, parseInt(profile.freqMin, 10) || 2));
    const max = Math.min(7, Math.max(min, parseInt(profile.freqMax, 10) || Math.max(min, 3)));
    return { min, max };
  }

  /* Best day for the next workout: needs a rest day between sessions, aims at the weekly goal,
     and picks the better weekend day (Saturday or Sunday). Days are numbers from dayNum(). */
  function planNext() {
    const now = new Date();
    const t = dayNum(todayISO());
    const ws = t - ((now.getDay() + 6) % 7);          // Monday of this week
    const sat = ws + 5, sun = ws + 6;
    const past = logs.map((l) => dayNum(l.date)).filter((d) => d <= t);
    const lastDay = past.length ? Math.max(...past) : null;
    const weekDays = new Set(past.filter((d) => d >= ws));
    const done = weekDays.size;
    const { min, max } = weeklyGoal();
    const need = Math.max(0, min - done);
    const earliest = lastDay === null ? t : Math.max(t, lastDay + 2); // at least one full rest day in between

    const planned = [];
    if (done < max) for (let d = earliest, i = 0; i < need && d <= sun; i++, d += 2) planned.push(d);

    const next = done >= max ? Math.max(earliest, ws + 7) : earliest;
    let nextWhy;
    if (done >= max) nextWhy = `You've hit this week's max of ${max}. Start fresh next week.`;
    else if (lastDay === null) nextWhy = "You haven't logged a workout yet, so you can start right away.";
    else if (next === t) nextWhy = "You've had at least a full rest day since your last workout, so you're recovered.";
    else nextWhy = `Your last workout was ${dayLabel(lastDay, t)}. A rest day in between helps your muscles recover.`;
    if (done < max && need > 0 && planned.length < need) {
      nextWhy += planned.length ? ` You need ${need} more this week but only ${planned.length} fit with rest days, so don't delay.` : " There aren't enough days left this week to hit your minimum, so aim for a fresh week.";
    } else if (done < max && need === 0 && done > 0) {
      nextWhy += " This one is optional, since you've already hit your minimum.";
    }

    // Weekend pick
    let weekend = null, weekendWhy;
    if (weekDays.has(sat) || weekDays.has(sun)) {
      weekendWhy = "You've already trained this weekend. Rest up.";
    } else if (done >= max) {
      weekendWhy = "Rest this weekend: you've already reached your max for the week.";
    } else {
      const fixed = planned.filter((d) => d >= sat);
      if (fixed.length) {
        weekend = fixed[0];
        weekendWhy = "You still need this session to reach your weekly goal.";
      } else if (max - done - planned.length > 0) {
        const before = planned.filter((d) => d < sat);
        const base = Math.max(t, Math.max(lastDay === null ? -Infinity : lastDay, ...before) + 2);
        if (sat >= base) { weekend = sat; weekendWhy = "An optional extra. Saturday leaves Sunday free to rest before the week starts."; }
        else if (sun >= base) { weekend = sun; weekendWhy = "An optional extra. Saturday would be too soon after your last workout, so Sunday gives you the recovery."; }
      }
      if (weekend === null && !weekendWhy) weekendWhy = "Rest this weekend. A session would come too soon after your workouts.";
    }
    return { t, next, nextWhy, weekend, weekendWhy };
  }

  function dayLabel(d, t) {
    const name = new Date(d * 86400000).toLocaleDateString("en", { weekday: "long", timeZone: "UTC" });
    const date = new Date(d * 86400000).toLocaleDateString("en", { day: "numeric", month: "short", timeZone: "UTC" });
    if (d === t) return `today (${name})`;
    if (d === t + 1) return `tomorrow (${name})`;
    if (d === t - 1) return `yesterday (${name})`;
    return `${name}, ${date}`;
  }
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

  function renderPlan() {
    const p = planNext();
    $("wk-plan").innerHTML = `
      <div><p class="k">Best day for your next workout</p><p class="v">${esc(cap(dayLabel(p.next, p.t)))}</p><p class="s">${esc(p.nextWhy)}</p></div>
      <div class="we"><p class="k">This weekend</p><p class="v">${p.weekend === null ? "Rest" : esc(cap(dayLabel(p.weekend, p.t)))}</p><p class="s">${esc(p.weekendWhy)}</p></div>`;
  }

  function renderStats() {
    const w = parseFloat(profile.weight), h = parseFloat(profile.height);
    if (w > 0 && h > 0) {
      const bmi = w / Math.pow(h / 100, 2);
      const cat = bmi < 18.5 ? "Underweight" : bmi < 25 ? "Normal range" : bmi < 30 ? "Overweight" : "Obese range";
      $("wk-bmi").textContent = bmi.toFixed(1);
      $("wk-bmi-note").textContent = `${cat}. A rough guide only; it doesn't account for muscle mass.`;
    } else {
      $("wk-bmi").textContent = "--";
      $("wk-bmi-note").textContent = "Add your weight and height to see your BMI.";
    }
    // This week = Monday to today
    const now = new Date();
    const today = dayNum(todayISO());
    const weekStart = today - ((now.getDay() + 6) % 7);
    const week = logs.filter((l) => dayNum(l.date) >= weekStart && dayNum(l.date) <= today);
    const done = new Set(week.map((l) => l.date)).size;
    const { min, max } = weeklyGoal();
    const range = min === max ? `${min}` : `${min}\u2013${max}`;
    $("wk-week-days").textContent = `${done} / ${range}`;
    $("wk-week-vol").textContent = fmt(week.reduce((s, l) => s + l.weight * l.sets * l.reps, 0));
    $("wk-week-bar").style.width = Math.min(100, Math.round((done / min) * 100)) + "%";
    const left = 6 - (now.getDay() + 6) % 7; // days left after today (Sunday ends the week)
    $("wk-week-note").textContent =
      done >= max ? `You've hit your max of ${max} for the week. Rest up and recover.`
      : done >= min ? `Weekly goal reached. You can fit in up to ${max - done} more if you feel good.`
      : done === 0 ? `Aim for ${range} workouts this week.`
      : `${min - done} more to reach your minimum of ${min}${left < min - done ? " (it will be tight, so don't skip the next one)" : ""}.`;
    renderPlan();
    $("wk-tip").textContent = max <= 3 ? "Tip: at 2\u20133 workouts a week, full-body sessions work well. Try to hit each major muscle group about twice a week." : "";
  }

  function fillProfileForm() {
    $("wk-age").value = profile.age ?? "";
    $("wk-pweight").value = profile.weight ?? "";
    $("wk-height").value = profile.height ?? "";
    $("wk-goal").value = GOALS[profile.goal] ? profile.goal : "muscle";
    const f = weeklyGoal();
    $("wk-fmin").value = f.min;
    $("wk-fmax").value = f.max;
  }

  function updateHint() {
    const hint = $("wk-hint");
    const name = $("wk-exercise").value.trim();
    suggestion = null;
    if (!name) { hint.classList.add("hidden"); return; }
    const editId = Number($("wk-id").value) || null;
    const list = groupByExercise(todayISO(), editId).get(keyOf(name));
    hint.classList.remove("hidden");
    if (!list) {
      const goal = GOALS[profile.goal] || GOALS.muscle;
      $("wk-hint-text").textContent = `New exercise. Start with a weight you can lift for ${goal.lo}\u2013${goal.hi} reps with 1\u20132 reps left in the tank.`;
      $("wk-use").classList.add("hidden");
      return;
    }
    const a = advise(list, todayISO());
    suggestion = a.next;
    $("wk-hint-text").textContent = `Last time (${fmtDate(a.last.date)}): ${fmtLoad(a.last.weight)} \u00d7 ${a.last.sets} \u00d7 ${a.last.reps}. Try today: ${fmtNext(a.next)}.`;
    $("wk-use").classList.remove("hidden");
  }

  function renderAll() {
    renderDatalist();
    renderAdvice();
    renderHistory();
    renderStats();
    if (!$("wk-date").value) resetForm();
    else updateHint();
  }

  /* ---------- form ---------- */
  let toastTimer = null;
  function say(msg, err) {
    const t = $("wk-toast");
    t.textContent = msg;
    t.classList.toggle("err", !!err);
    clearTimeout(toastTimer);
    if (msg) toastTimer = setTimeout(() => { t.textContent = ""; }, 3000);
  }

  function resetForm() {
    $("wk-id").value = "";
    $("wk-date").value = todayISO();
    $("wk-date").max = todayISO();
    $("wk-exercise").value = "";
    $("wk-weight").value = "";
    $("wk-sets").value = "";
    $("wk-reps").value = "";
    $("wk-notes").value = "";
    $("wk-form-title").textContent = "Log a workout";
    $("wk-submit").textContent = "Add workout";
    $("wk-cancel").classList.add("hidden");
    updateHint();
  }

  $("wk-exercise").addEventListener("input", () => {
    const k = keyOf($("wk-exercise").value);
    const known = logs.find((l) => keyOf(l.exercise) === k) || null;
    const def = DEFAULT_EXERCISES.find(([n]) => keyOf(n) === k);
    if (known) $("wk-type").value = known.type;
    else if (def) $("wk-type").value = def[1];
    updateHint();
  });

  $("wk-use").addEventListener("click", () => {
    if (!suggestion) return;
    $("wk-weight").value = suggestion.weight;
    $("wk-sets").value = suggestion.sets;
    $("wk-reps").value = suggestion.reps;
  });

  $("wk-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const exercise = $("wk-exercise").value.trim().replace(/\s+/g, " ");
    const date = $("wk-date").value;
    const weight = parseFloat($("wk-weight").value);
    const sets = parseInt($("wk-sets").value, 10);
    const reps = parseInt($("wk-reps").value, 10);
    if (!exercise) return say("Enter the exercise you did.", true);
    if (!date || date > todayISO()) return say("Pick today or an earlier date.", true);
    if (!(weight >= 0) || !(sets >= 1) || !(reps >= 1)) return say("Enter weight, sets and reps (weight can be 0 for bodyweight).", true);

    const record = { date, type: $("wk-type").value, exercise, weight, sets, reps, notes: $("wk-notes").value.trim() };
    const editId = Number($("wk-id").value) || null;
    if (editId) {
      const i = logs.findIndex((l) => l.id === editId);
      if (i !== -1) logs[i] = { ...record, id: editId };
    } else {
      logs.push({ ...record, id: logs.reduce((m, l) => Math.max(m, l.id), 0) + 1 });
    }
    save(LOG_KEY, logs);
    resetForm();
    renderAll();
    say(editId ? "Workout updated." : "Workout added.");
  });

  $("wk-cancel").addEventListener("click", () => { resetForm(); say(""); });

  $("wk-body").addEventListener("click", (e) => {
    const editId = Number(e.target.getAttribute("data-wk-edit"));
    const delId = Number(e.target.getAttribute("data-wk-del"));
    if (editId) {
      const l = logs.find((x) => x.id === editId);
      if (!l) return;
      $("wk-id").value = l.id;
      $("wk-date").value = l.date;
      $("wk-type").value = l.type;
      $("wk-exercise").value = l.exercise;
      $("wk-weight").value = l.weight;
      $("wk-sets").value = l.sets;
      $("wk-reps").value = l.reps;
      $("wk-notes").value = l.notes || "";
      $("wk-form-title").textContent = "Edit workout";
      $("wk-submit").textContent = "Update workout";
      $("wk-cancel").classList.remove("hidden");
      updateHint();
      $("wk-form").scrollIntoView({ block: "nearest" });
    }
    if (delId && confirm("Delete this workout entry?")) {
      logs = logs.filter((x) => x.id !== delId);
      save(LOG_KEY, logs);
      if (Number($("wk-id").value) === delId) resetForm();
      renderAll();
    }
  });

  $("wk-filter").addEventListener("change", () => { filterKey = $("wk-filter").value; renderHistory(); });

  /* ---------- profile (age / weight / height / goal) ---------- */
  $("wk-profile").addEventListener("submit", (e) => {
    e.preventDefault();
    const num = (id) => { const v = parseFloat($(id).value); return Number.isFinite(v) ? v : null; };
    const fmin = Math.min(7, Math.max(1, Math.round(num("wk-fmin") || 2)));
    const fmax = Math.min(7, Math.max(fmin, Math.round(num("wk-fmax") || 3)));
    profile = { age: num("wk-age"), weight: num("wk-pweight"), height: num("wk-height"), goal: $("wk-goal").value, freqMin: fmin, freqMax: fmax };
    save(PROFILE_KEY, profile);
    fillProfileForm();
    renderAll();
    const t = $("wk-profile-toast");
    t.textContent = "Saved.";
    setTimeout(() => { t.textContent = ""; }, 2500);
  });

  fillProfileForm();
  window.renderWorkout = renderAll;
  resetForm();
  renderAll();
})();