/* =========================================================================
   cloud.js - Supabase login, welcome page and cloud sync
   - The login screen is part of index.html. This file drives it.
   - After login it pulls your rows from Postgres into localStorage (a fast cache),
     THEN loads the app scripts, so overtime.js / budget.js / workout.js work unchanged.
   - Every write the app makes to an "ot_tracker_*" key is saved to Postgres (debounced).
   ========================================================================= */
(function () {
  "use strict";

  const APP_SCRIPTS = ["overtime.js", "budget.js", "ytd.js", "workout.js", "app.js"];
  const LOCAL_ONLY = new Set(["ot_tracker_theme", "ot_tracker_view", "ot_tracker_cloud_uid"]); // per-device, not synced
  const PREFIX = "ot_tracker_";
  const UID_KEY = "ot_tracker_cloud_uid";
  const VIEW_KEY = "ot_tracker_view";
  const SAVE_DELAY = 700;

  const $ = id => document.getElementById(id);
  const root = $("auth-root");
  const html = document.documentElement.classList;
  const syncKey = k => typeof k === "string" && k.startsWith(PREFIX) && !LOCAL_ONLY.has(k);

  /* ---------- which screen is showing: "auth" | "welcome" | "app" ---------- */
  function showScreen(which) {
    html.toggle("locked", which === "auth");
    html.toggle("welcome", which === "welcome");
  }
  showScreen("auth");

  /* ---------- config check ---------- */
  const cfgOk = window.SUPABASE_URL && window.SUPABASE_ANON_KEY &&
    !window.SUPABASE_URL.includes("YOUR-PROJECT") && !window.SUPABASE_ANON_KEY.includes("YOUR-ANON");
  if (!window.supabase || !cfgOk) { root.dataset.state = "setup"; return; }

  const sb = window.supabase.createClient(window.SUPABASE_URL, window.SUPABASE_ANON_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
  });

  /* ---------- value <-> jsonb ---------- */
  function toJson(raw) { try { return JSON.parse(raw); } catch (e) { return { __raw: raw }; } }
  function fromJson(v) { return v && typeof v === "object" && !Array.isArray(v) && "__raw" in v ? v.__raw : JSON.stringify(v); }

  /* ---------- sync state ---------- */
  let currentUser = null;
  let appLoaded = false;
  let pulling = false;                 // true while we fill localStorage from the cloud
  const dirty = new Set();             // keys changed locally, not yet saved
  let timer = null;
  let inFlight = null;
  let lastError = false;

  const rawSet = Storage.prototype.setItem;
  const rawRemove = Storage.prototype.removeItem;

  Storage.prototype.setItem = function (k, v) {
    rawSet.call(this, k, v);
    if (this === window.localStorage && currentUser && !pulling && syncKey(k)) markDirty(k);
  };
  Storage.prototype.removeItem = function (k) {
    rawRemove.call(this, k);
    if (this === window.localStorage && currentUser && !pulling && syncKey(k)) markDirty(k);
  };

  function markDirty(k) {
    dirty.add(k);
    setStatus("saving");
    clearTimeout(timer);
    timer = setTimeout(flush, SAVE_DELAY);
  }

  async function flush() {
    clearTimeout(timer);
    if (inFlight) { await inFlight; }
    if (!currentUser || dirty.size === 0) return;
    const keys = [...dirty];
    dirty.clear();
    inFlight = (async () => {
      try {
        const upserts = [], deletes = [];
        keys.forEach(k => {
          const raw = localStorage.getItem(k);
          if (raw === null) deletes.push(k);
          else upserts.push({ user_id: currentUser.id, key: k, value: toJson(raw), updated_at: new Date().toISOString() });
        });
        if (upserts.length) {
          const { error } = await sb.from("user_data").upsert(upserts, { onConflict: "user_id,key" });
          if (error) throw error;
        }
        if (deletes.length) {
          const { error } = await sb.from("user_data").delete().eq("user_id", currentUser.id).in("key", deletes);
          if (error) throw error;
        }
        lastError = false;
        if (dirty.size === 0) setStatus("saved");
      } catch (e) {
        console.error("Cloud save failed:", e);
        keys.forEach(k => dirty.add(k));          // retry later
        lastError = true;
        setStatus("error");
        clearTimeout(timer);
        timer = setTimeout(flush, 8000);
      } finally { inFlight = null; }
    })();
    await inFlight;
  }
  window.addEventListener("online", () => { if (dirty.size) flush(); });
  window.addEventListener("pagehide", () => { if (dirty.size) flush(); });                // best effort
  document.addEventListener("visibilitychange", () => { if (document.hidden && dirty.size) flush(); });

  /* ---------- pull from cloud into localStorage ---------- */
  function localDataKeys() {
    const out = [];
    for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (syncKey(k)) out.push(k); }
    return out;
  }
  function wipeLocalData() { pulling = true; try { localDataKeys().forEach(k => rawRemove.call(localStorage, k)); } finally { pulling = false; } }

  async function pullAndPrepare(user) {
    const { data, error } = await sb.from("user_data").select("key,value");
    if (error) throw error;
    const cloudRows = (data || []).filter(r => syncKey(r.key));
    const localKeys = localDataKeys();
    const sameOwner = localStorage.getItem(UID_KEY) === user.id;

    if (cloudRows.length === 0 && localKeys.length > 0 && !sameOwner) {
      // First login for this account, and this browser already has tracker data: offer to upload it.
      const ok = confirm("This browser already has tracker data saved on it.\n\nUpload it to your new account?\n\nOK = upload it   |   Cancel = start with an empty account");
      if (ok) {
        rawSet.call(localStorage, UID_KEY, user.id);
        currentUser = user;
        localKeys.forEach(k => dirty.add(k));
        await flush();
        if (lastError) throw new Error("Upload failed. Check your connection and try again.");
        return;
      }
    }
    // Cloud is the source of truth: replace local cache with it.
    wipeLocalData();
    pulling = true;
    try { cloudRows.forEach(r => rawSet.call(localStorage, r.key, fromJson(r.value))); } finally { pulling = false; }
    rawSet.call(localStorage, UID_KEY, user.id);
  }

  /* ---------- load the app ---------- */
  function loadScript(src) {
    return new Promise((res, rej) => {
      const s = document.createElement("script");
      s.src = src; s.async = false;
      s.onload = res; s.onerror = () => rej(new Error("Could not load " + src));
      document.body.appendChild(s);
    });
  }
  async function startApp() {
    if (appLoaded) return;
    appLoaded = true;
    for (const src of APP_SCRIPTS) await loadScript(src);
  }

  /* ---------- save badge ---------- */
  let statusTimer = null;
  function setStatus(s) {
    const el = $("sync-status"); if (!el) return;
    clearTimeout(statusTimer);
    el.classList.remove("fade", "error");
    if (s === "saving") el.textContent = "Saving…";
    else if (s === "saved") { el.textContent = "Saved"; statusTimer = setTimeout(() => el.classList.add("fade"), 1500); }
    else { el.textContent = "Not saved - retrying"; el.classList.add("error"); }
  }

  /* ---------- login form ---------- */
  const MODES = {
    login:    { title: "Welcome back",          sub: "Log in to open your trackers.",                         btn: "Log in",         fields: ["email", "pass"],                tabs: true  },
    signup:   { title: "Create your account",   sub: "Your data stays private and syncs across your devices.", btn: "Create account", fields: ["name", "email", "pass", "pass2"], tabs: true  },
    forgot:   { title: "Reset your password",   sub: "Enter your email and we'll send you a reset link.",     btn: "Send reset link", fields: ["email"],                        tabs: false },
    recovery: { title: "Choose a new password", sub: "Enter a new password for your account.",                btn: "Update password", fields: ["pass", "pass2"],                tabs: false },
  };
  let mode = "login";

  function showMsg(text, ok) {
    const el = $("auth-msg");
    el.textContent = text || "";
    el.hidden = !text;
    el.classList.toggle("ok", !!ok);
  }
  function setMode(m, msg, ok) {
    mode = m;
    const cfg = MODES[m];
    $("auth-title").textContent = cfg.title;
    $("auth-sub").textContent = cfg.sub;
    $("auth-submit-label").textContent = cfg.btn;
    ["name", "email", "pass", "pass2"].forEach(f => { $("f-" + f).hidden = !cfg.fields.includes(f); });
    $("auth-tabs").hidden = !cfg.tabs;
    document.querySelectorAll(".auth-tab").forEach(t => t.setAttribute("aria-selected", String(t.dataset.mode === m)));
    $("auth-forgot").hidden = m !== "login";
    $("auth-back").hidden = m !== "forgot";
    $("l-pass").textContent = m === "recovery" ? "New password" : "Password";
    $("auth-pass").setAttribute("autocomplete", m === "login" ? "current-password" : "new-password");
    $("auth-pass").placeholder = m === "login" ? "Enter your password" : "At least 6 characters";
    $("auth-pass").type = "password"; $("pw-toggle").textContent = "Show";
    showMsg(msg || "", ok);
  }
  function setBusy(b) { const btn = $("auth-submit"); btn.disabled = b; btn.classList.toggle("busy", b); }

  async function onSubmit(e) {
    e.preventDefault();
    const email = $("auth-email").value.trim();
    const pass = $("auth-pass").value;
    showMsg("");
    setBusy(true);
    let keepBusy = false;                    // stay "busy" while the app opens after a successful login
    try {
      if (mode === "login") {
        if (!email || !pass) return showMsg("Enter your email and password.");
        const { error } = await sb.auth.signInWithPassword({ email, password: pass });
        if (error) return showMsg(error.message);
        keepBusy = true;                     // onAuthStateChange takes it from here
        return;
      } else if (mode === "signup") {
        if (!email || !pass) return showMsg("Enter an email and a password.");
        if (pass.length < 6) return showMsg("Use at least 6 characters for your password.");
        if (pass !== $("auth-pass2").value) return showMsg("The two passwords don't match.");
        const name = $("auth-name").value.trim();
        const { data, error } = await sb.auth.signUp({
          email, password: pass,
          options: { emailRedirectTo: location.origin + location.pathname, data: name ? { full_name: name } : {} },
        });
        if (error) return showMsg(error.message);
        if (!data.session) setMode("login", "Account created. Check your email to confirm it, then log in.", true);
        else keepBusy = true;
      } else if (mode === "forgot") {
        if (!email) return showMsg("Enter your email.");
        const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname });
        if (error) return showMsg(error.message);
        setMode("login", "If that email has an account, a reset link is on its way.", true);
      } else if (mode === "recovery") {
        if (pass.length < 6) return showMsg("Use at least 6 characters for your password.");
        if (pass !== $("auth-pass2").value) return showMsg("The two passwords don't match.");
        const { error } = await sb.auth.updateUser({ password: pass });
        if (error) return showMsg(error.message);
        recovering = false;
        await enter((await sb.auth.getSession()).data.session);
      }
    } catch (ex) {
      showMsg("Something went wrong. Check your connection and try again.");
    } finally {
      if (!keepBusy) setBusy(false);
    }
  }

  /* ---------- welcome page ---------- */
  function firstName(user) {
    const n = user && user.user_metadata && (user.user_metadata.full_name || user.user_metadata.name);
    return n ? String(n).trim().split(/\s+/)[0] : "";
  }
  function renderWelcome(user) {
    const h = new Date().getHours();
    const hello = h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
    const name = firstName(user);
    $("wl-greet").textContent = name ? hello + ", " + name : hello;
    $("wl-date").textContent = new Date().toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
    $("wl-email").textContent = user.email || "";
    $("wl-setname").hidden = !!name;
    let last = null;
    try { last = localStorage.getItem(VIEW_KEY); } catch (e) {}
    document.querySelectorAll(".wl-card").forEach(c => { c.querySelector(".wl-badge").hidden = c.dataset.view !== last; });
  }
  function openTracker(view) {
    showScreen("app");
    const btn = document.querySelector('.vs-btn[data-view="' + view + '"]');
    if (btn) btn.click();
    window.scrollTo(0, 0);
  }
  function goHome() {
    if (currentUser) renderWelcome(currentUser);
    showScreen("welcome");
    window.scrollTo(0, 0);
  }

  /* ---------- header buttons (Home + Log out), added to the tracker's top bar ---------- */
  function addHeaderButtons() {
    if ($("logout-btn")) return;
    const toggle = $("theme-toggle");
    if (!toggle) return;
    const mk = (id, label, svg, fn) => {
      const b = document.createElement("button");
      b.type = "button"; b.id = id; b.className = "theme-toggle";
      b.setAttribute("aria-label", label);
      b.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + svg + '</svg><span>' + label + '</span>';
      b.addEventListener("click", fn);
      return b;
    };
    const home = mk("home-btn", "Home", '<path d="M3 11l9-8 9 8"/><path d="M5 10v10h14V10"/>', goHome);
    const out = mk("logout-btn", "Log out", '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>', logout);
    toggle.insertAdjacentElement("afterend", out);
    toggle.insertAdjacentElement("afterend", home);
  }

  async function logout() {
    document.querySelectorAll("#logout-btn, #wl-logout").forEach(b => { b.disabled = true; });
    await flush();
    if (dirty.size) {
      if (!confirm("Some recent changes could not be saved (you may be offline). Log out anyway and lose them?")) {
        document.querySelectorAll("#logout-btn, #wl-logout").forEach(b => { b.disabled = false; });
        return;
      }
    }
    currentUser = null;
    await sb.auth.signOut();
    wipeLocalData();                         // don't leave your data in the browser for the next person
    try { rawRemove.call(localStorage, UID_KEY); } catch (e) {}
    location.reload();
  }

  /* ---------- sign-in flow ---------- */
  let entering = false, recovering = false;
  async function enter(session) {
    if (!session || entering) return;
    if (currentUser && currentUser.id === session.user.id && appLoaded) return;   // already in (e.g. token refresh)
    entering = true;
    try {
      root.dataset.state = "boot";           // splash while we load your data
      showScreen("auth");
      const user = session.user;
      if (!currentUser || currentUser.id !== user.id) {
        currentUser = null;                  // not syncing until the pull is done
        await pullAndPrepare(user);
        currentUser = user;
      }
      await startApp();
      addHeaderButtons();
      renderWelcome(user);
      showScreen("welcome");
    } catch (err) {
      console.error(err);
      currentUser = null;
      root.dataset.state = "auth";
      showScreen("auth");
      setMode("login", "Couldn't load your data: " + (err.message || err) + " Did you run supabase-setup.sql?");
    } finally { entering = false; setBusy(false); }
  }

  /* ---------- wire up the page ---------- */
  function wire() {
    $("auth-form").addEventListener("submit", onSubmit);
    document.querySelectorAll(".auth-tab").forEach(t => t.addEventListener("click", () => setMode(t.dataset.mode)));
    $("auth-forgot").addEventListener("click", () => setMode("forgot"));
    $("auth-back").addEventListener("click", () => setMode("login"));
    $("pw-toggle").addEventListener("click", () => {
      const p = $("auth-pass"), show = p.type === "password";
      p.type = show ? "text" : "password";
      $("pw-toggle").textContent = show ? "Hide" : "Show";
      $("pw-toggle").setAttribute("aria-label", show ? "Hide password" : "Show password");
    });
    $("wl-logout").addEventListener("click", logout);
    document.querySelectorAll(".wl-card").forEach(c => c.addEventListener("click", () => openTracker(c.dataset.view)));
    $("wl-setname").addEventListener("click", async () => {
      const name = (prompt("What should we call you?") || "").trim();
      if (!name || !currentUser) return;
      const { data, error } = await sb.auth.updateUser({ data: { full_name: name } });
      if (!error && data && data.user) { currentUser = data.user; renderWelcome(data.user); }
    });
    setMode("login");
  }

  /* ---------- boot ---------- */
  function boot() {
    wire();
    sb.auth.onAuthStateChange((event, session) => {
      if (event === "PASSWORD_RECOVERY") {
        recovering = true;
        root.dataset.state = "auth"; showScreen("auth"); setMode("recovery");
      } else if (event === "SIGNED_IN" && !recovering) {
        setTimeout(() => enter(session), 0);   // don't await Supabase calls inside this callback
      } else if (event === "SIGNED_OUT" && appLoaded) {
        location.reload();
      }
    });
    sb.auth.getSession().then(({ data }) => {
      if (data.session && !recovering) enter(data.session);
      else if (!recovering) root.dataset.state = "auth";     // no session: show the login form
    }).catch(() => { root.dataset.state = "auth"; });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot); else boot();
})();