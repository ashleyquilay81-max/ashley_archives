/* =========================================================================
   cloud.js - Supabase login + cloud sync
   - Shows a login / sign-up / reset screen and keeps the app hidden until signed in.
   - After login it pulls your rows from Postgres into localStorage (as a fast cache),
     THEN loads the app scripts, so overtime.js / budget.js / workout.js work unchanged.
   - Every write the app makes to an "ot_tracker_*" key is saved to Postgres (debounced).
   ========================================================================= */
(function () {
  "use strict";

  const APP_SCRIPTS = ["overtime.js", "budget.js", "workout.js", "app.js"];
  const LOCAL_ONLY = new Set(["ot_tracker_theme", "ot_tracker_view", "ot_tracker_cloud_uid"]); // per-device, not synced
  const PREFIX = "ot_tracker_";
  const UID_KEY = "ot_tracker_cloud_uid";
  const SAVE_DELAY = 700;

  const $ = id => document.getElementById(id);
  const syncKey = k => typeof k === "string" && k.startsWith(PREFIX) && !LOCAL_ONLY.has(k);

  /* ---------- config check ---------- */
  const cfgOk = window.SUPABASE_URL && window.SUPABASE_ANON_KEY &&
    !window.SUPABASE_URL.includes("YOUR-PROJECT") && !window.SUPABASE_ANON_KEY.includes("YOUR-ANON");
  if (!window.supabase || !cfgOk) {
    document.addEventListener("DOMContentLoaded", () => buildOverlay());
    if (document.readyState !== "loading") buildOverlay();
    function buildOverlay() {
      if ($("auth-overlay")) return;
      injectStyles();
      const o = document.createElement("div");
      o.id = "auth-overlay";
      o.innerHTML = '<div class="auth-card"><h2>Setup needed</h2><p>Open <b>config.js</b> and paste your Supabase project URL and anon key, then reload (also check your internet connection, since the Supabase library loads from a CDN). See DEPLOY.md.</p></div>';
      document.body.prepend(o);
    }
    return;
  }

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

  /* ---------- UI ---------- */
  function injectStyles() {
    if ($("auth-style")) return;
    const css = document.createElement("style");
    css.id = "auth-style";
    css.textContent = `
      html.locked body > *:not(#auth-overlay):not(script):not(style) { display: none !important; }
      #auth-overlay { position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center; padding: 16px; background: var(--bg); color: var(--ink); overflow: auto; }
      #auth-overlay.hidden { display: none !important; }
      .auth-card { width: min(380px, 100%); display: flex; flex-direction: column; gap: 14px; background: var(--surface); border: 1px solid var(--line-strong); border-radius: 12px; padding: 22px; box-shadow: 0 10px 30px rgba(0,0,0,.15); }
      .auth-card h2 { margin: 0; font-size: 20px; }
      .auth-card p { margin: 0; font-size: 13px; color: var(--muted); }
      .auth-card label { display: block; font-size: 13px; color: var(--muted); margin-bottom: 4px; }
      .auth-field { display: flex; flex-direction: column; }
      .auth-msg { min-height: 16px; font-size: 13px; color: var(--neg, #c0392b); }
      .auth-msg.ok { color: var(--accent); }
      .auth-row { display: flex; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
      .auth-link { background: none; border: 0; padding: 0; font: inherit; font-size: 12px; color: var(--accent); cursor: pointer; }
      .auth-link:hover { text-decoration: underline; }
      #sync-status { position: fixed; right: 12px; bottom: 12px; z-index: 60; font-size: 12px; padding: 4px 10px; border-radius: 999px; background: var(--surface); color: var(--muted); border: 1px solid var(--line-strong); pointer-events: none; transition: opacity .3s; }
      #sync-status.error { color: var(--neg, #c0392b); border-color: var(--neg, #c0392b); }
      #sync-status.fade { opacity: 0; }
    `;
    document.head.appendChild(css);
  }

  let mode = "login"; // login | signup | forgot | recovery
  function buildUI() {
    injectStyles();
    const o = document.createElement("div");
    o.id = "auth-overlay";
    o.innerHTML = `
      <form class="auth-card" id="auth-form" novalidate>
        <div><h2 id="auth-title"></h2><p id="auth-sub"></p></div>
        <div class="auth-field" id="f-email"><label for="auth-email">Email</label>
          <input id="auth-email" type="email" autocomplete="email" autocapitalize="none" spellcheck="false"></div>
        <div class="auth-field" id="f-pass"><label for="auth-pass" id="l-pass">Password</label>
          <input id="auth-pass" type="password"></div>
        <div class="auth-field" id="f-pass2"><label for="auth-pass2">Confirm password</label>
          <input id="auth-pass2" type="password" autocomplete="new-password"></div>
        <div class="auth-msg" id="auth-msg" role="alert"></div>
        <button type="submit" class="btn" id="auth-submit"></button>
        <div class="auth-row">
          <button type="button" class="auth-link" id="auth-toggle"></button>
          <button type="button" class="auth-link" id="auth-forgot">Forgot password?</button>
        </div>
      </form>`;
    document.body.prepend(o);

    const sync = document.createElement("div");
    sync.id = "sync-status"; sync.className = "fade";
    document.body.appendChild(sync);

    $("auth-form").addEventListener("submit", onSubmit);
    $("auth-toggle").addEventListener("click", () => setMode(mode === "login" ? "signup" : "login"));
    $("auth-forgot").addEventListener("click", () => setMode("forgot"));
    setMode("login");
  }

  function setMode(m, msg, ok) {
    mode = m;
    const t = { login: ["Welcome back", "Log in to open your tracker.", "Log in"],
                signup: ["Create your account", "Your data is saved to your account and syncs across devices.", "Sign up"],
                forgot: ["Reset password", "We'll email you a link to set a new one.", "Send reset link"],
                recovery: ["Set a new password", "Choose a new password for your account.", "Update password"] }[m];
    $("auth-title").textContent = t[0];
    $("auth-sub").textContent = t[1];
    $("auth-submit").textContent = t[2];
    $("f-email").classList.toggle("hidden", m === "recovery");
    $("f-pass").classList.toggle("hidden", m === "forgot");
    $("f-pass2").classList.toggle("hidden", !(m === "signup" || m === "recovery"));
    $("l-pass").textContent = m === "recovery" ? "New password" : "Password";
    $("auth-pass").setAttribute("autocomplete", m === "login" ? "current-password" : "new-password");
    $("auth-toggle").textContent = m === "login" ? "Create an account" : "Back to log in";
    $("auth-toggle").classList.toggle("hidden", m === "recovery");
    $("auth-forgot").classList.toggle("hidden", m !== "login");
    showMsg(msg || "", ok);
  }
  function showMsg(text, ok) { const el = $("auth-msg"); el.textContent = text; el.classList.toggle("ok", !!ok); }

  async function onSubmit(e) {
    e.preventDefault();
    const email = $("auth-email").value.trim();
    const pass = $("auth-pass").value;
    const btn = $("auth-submit");
    showMsg("");
    btn.disabled = true;
    try {
      if (mode === "login") {
        if (!email || !pass) return showMsg("Enter your email and password.");
        const { error } = await sb.auth.signInWithPassword({ email, password: pass });
        if (error) return showMsg(error.message);
        // onAuthStateChange takes it from here
      } else if (mode === "signup") {
        if (!email || !pass) return showMsg("Enter an email and a password.");
        if (pass.length < 6) return showMsg("Use at least 6 characters.");
        if (pass !== $("auth-pass2").value) return showMsg("Passwords don't match.");
        const { data, error } = await sb.auth.signUp({ email, password: pass, options: { emailRedirectTo: location.origin + location.pathname } });
        if (error) return showMsg(error.message);
        if (!data.session) setMode("login", "Account created. Check your email to confirm it, then log in.", true);
      } else if (mode === "forgot") {
        if (!email) return showMsg("Enter your email.");
        const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname });
        if (error) return showMsg(error.message);
        setMode("login", "If that email has an account, a reset link is on its way.", true);
      } else if (mode === "recovery") {
        if (pass.length < 6) return showMsg("Use at least 6 characters.");
        if (pass !== $("auth-pass2").value) return showMsg("Passwords don't match.");
        const { error } = await sb.auth.updateUser({ password: pass });
        if (error) return showMsg(error.message);
        recovering = false;
        await enter((await sb.auth.getSession()).data.session);
      }
    } catch (ex) {
      showMsg("Something went wrong. Check your connection and try again.");
    } finally { btn.disabled = false; }
  }

  let statusTimer = null;
  function setStatus(s) {
    const el = $("sync-status"); if (!el) return;
    clearTimeout(statusTimer);
    el.classList.remove("fade", "error");
    if (s === "saving") el.textContent = "Saving…";
    else if (s === "saved") { el.textContent = "Saved"; statusTimer = setTimeout(() => el.classList.add("fade"), 1500); }
    else { el.textContent = "Not saved - retrying"; el.classList.add("error"); }
  }

  function showLogin(msg) {
    document.documentElement.classList.add("locked");
    $("auth-overlay").classList.remove("hidden");
    if (msg) showMsg(msg);
  }

  /* ---------- logout button (injected into the top bar) ---------- */
  function addLogoutButton() {
    if ($("logout-btn")) return;
    const toggle = $("theme-toggle");
    if (!toggle) return;
    const b = document.createElement("button");
    b.type = "button"; b.id = "logout-btn"; b.className = "theme-toggle";
    b.setAttribute("aria-label", "Log out");
    b.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/></svg><span>Log out</span>';
    toggle.insertAdjacentElement("afterend", b);
    b.addEventListener("click", logout);
  }
  async function logout() {
    const b = $("logout-btn"); if (b) { b.disabled = true; }
    await flush();
    if (dirty.size) {
      if (!confirm("Some recent changes could not be saved (you may be offline). Log out anyway and lose them?")) { if (b) b.disabled = false; return; }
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
    entering = true;
    try {
      showMsg("");
      const user = session.user;
      if (!currentUser || currentUser.id !== user.id) {
        currentUser = null;                  // not syncing until the pull is done
        await pullAndPrepare(user);
        currentUser = user;
      }
      await startApp();
      document.documentElement.classList.remove("locked");
      $("auth-overlay").classList.add("hidden");
      addLogoutButton();
    } catch (err) {
      console.error(err);
      currentUser = null;
      showLogin("Couldn't load your data: " + (err.message || err) + " Did you run supabase-setup.sql?");
    } finally { entering = false; }
  }

  /* ---------- boot ---------- */
  function boot() {
    buildUI();
    sb.auth.onAuthStateChange((event, session) => {
      if (event === "PASSWORD_RECOVERY") {
        recovering = true;
        showLogin(); setMode("recovery");
      } else if (event === "SIGNED_IN" && !recovering) {
        setTimeout(() => enter(session), 0);   // don't await Supabase calls inside this callback
      } else if (event === "SIGNED_OUT" && appLoaded) {
        location.reload();
      }
    });
    sb.auth.getSession().then(({ data }) => {
      if (data.session && !recovering) enter(data.session);
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot); else boot();
})();