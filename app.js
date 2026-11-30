// Fitness Tracker — nutrition, workouts and weight.
// All data is stored in the browser's localStorage.
// Canonical storage units: weight in kg, distance in km, elevation in meters, duration in seconds.

// ======================================================================
// Constants
// ======================================================================
const MACROS = [
  { key: "calories", label: "Calories", unit: "kcal", color: "var(--c-calories)" },
  { key: "protein",  label: "Protein",  unit: "g",    color: "var(--c-protein)" },
  { key: "fat",      label: "Fat",      unit: "g",    color: "var(--c-fat)" },
  { key: "carbs",    label: "Carbs",    unit: "g",    color: "var(--c-carbs)" },
];

const MUSCLE_GROUPS = [
  "Chest", "Back", "Shoulders", "Biceps", "Triceps", "Forearms",
  "Core / Abs", "Quads", "Hamstrings", "Glutes", "Calves", "Full body",
];

const WORKOUT_KINDS = {
  strength: "Strength",
  cardio: "Cardio",
  flexibility: "Flexibility",
  sports: "Sports",
  other: "Other",
};

const DEFAULT_TARGETS = { calories: 2200, protein: 150, fat: 70, carbs: 240 };
const DEFAULT_PREFS = { weightUnit: "lb", distUnit: "mi", goalWeightKg: null, stepGoal: 10000 };
const STORAGE_KEY = "macroTracker.v1";
const APP_VERSION = "1.6"; // bump with each release (and CACHE in sw.js)

const KG_PER_LB = 0.45359237;
const KM_PER_MI = 1.609344;
const M_PER_FT = 0.3048;

// ======================================================================
// State
// ======================================================================
// Data lives in a Supabase database (settings in config.js) so the app works
// the same on phone and computer. Every edit is recorded as a small "op"
// (add meal, set steps, ...). Ops are applied on this device immediately,
// kept in this device's storage until the server confirms them (so the app
// works offline), and replayed on top of the newest server copy if another
// device saved first -- so edits from two devices are merged, not lost.

function normalizeState(raw) {
  raw = raw && typeof raw === "object" ? raw : {};
  return {
    targets: { ...DEFAULT_TARGETS, ...(raw.targets || {}) },
    prefs: { ...DEFAULT_PREFS, ...(raw.prefs || {}) },
    days: raw.days || {},          // date -> [meal entries]
    workouts: raw.workouts || {},  // date -> [workouts]
    weights: raw.weights || {},    // date -> kg
    steps: raw.steps || {},        // date -> step count
    foods: raw.foods || {},        // barcode -> saved food (per-serving macros)
  };
}
const clone = (o) => JSON.parse(JSON.stringify(o));
function replaceState(raw) {
  const fresh = normalizeState(raw);
  for (const k of Object.keys(state)) delete state[k];
  Object.assign(state, fresh);
}
const hasAnyData = (s) =>
  [s.days, s.workouts, s.weights, s.steps].some((o) => o && Object.keys(o).length > 0);

// ---- Ops ----
function putInList(map, date, entry) {
  const list = map[date] || (map[date] = []);
  const i = list.findIndex((e) => e.id === entry.id);
  if (i >= 0) list[i] = entry; else list.push(entry);
}
function removeFromList(map, date, id) {
  if (!map[date]) return;
  map[date] = map[date].filter((e) => e.id !== id);
  if (!map[date].length) delete map[date];
}
function applyOp(s, op) {
  switch (op.t) {
    case "meal.put":    putInList(s.days, op.date, op.entry); break;
    case "meal.del":    removeFromList(s.days, op.date, op.id); break;
    case "workout.put": putInList(s.workouts, op.date, op.entry); break;
    case "workout.del": removeFromList(s.workouts, op.date, op.id); break;
    case "weight.set":  s.weights[op.date] = op.kg; break;
    case "weight.del":  delete s.weights[op.date]; break;
    case "steps.set":   s.steps[op.date] = op.steps; break;
    case "steps.del":   delete s.steps[op.date]; break;
    case "food.put":    s.foods[op.food.barcode] = op.food; break;
    case "food.del":    delete s.foods[op.barcode]; break;
    case "settings":
      Object.assign(s.targets, op.targets || {});
      Object.assign(s.prefs, op.prefs || {});
      break;
    case "replace": {
      const fresh = normalizeState(clone(op.data));
      for (const k of Object.keys(s)) delete s[k];
      Object.assign(s, fresh);
      break;
    }
  }
}
function applyOps(base, ops) {
  const s = normalizeState(clone(base));
  for (const op of ops) applyOp(s, op);
  return s;
}

// ---- This device's copy ----
// base/baseRev = the last server copy we know of; pending = our ops not yet on the server.
const sync = { userId: null, email: "", base: normalizeState(null), baseRev: 0, pending: [] };
const cacheKey = (uid) => `fitnessTracker.cache.${uid}`;
const LAST_USER_KEY = "fitnessTracker.lastUser";

function loadCache(uid) {
  try {
    const c = JSON.parse(localStorage.getItem(cacheKey(uid)));
    if (c) {
      sync.base = normalizeState(c.base);
      sync.baseRev = c.baseRev || 0;
      sync.pending = Array.isArray(c.pending) ? c.pending : [];
      return;
    }
  } catch { /* fall through */ }
  sync.base = normalizeState(null);
  sync.baseRev = 0;
  sync.pending = [];
}
function persistCache() {
  if (!sync.userId) return;
  localStorage.setItem(cacheKey(sync.userId),
    JSON.stringify({ base: sync.base, baseRev: sync.baseRev, pending: sync.pending }));
}

// Every change in the app goes through here.
function commit(op) {
  op.ts = Date.now();
  applyOp(state, op);
  sync.pending.push(op);
  persistCache();
  updateSyncStatus();
  scheduleSync(250);
}

// ---- Server (Supabase) ----
let sb = null;
const supabaseRemote = {
  async get() {
    const { data, error } = await sb.from("app_state").select("data, rev").eq("user_id", sync.userId).maybeSingle();
    if (error) throw error;
    return data ? { data: data.data, rev: Number(data.rev) } : null;
  },
  // Saves only if the server is still at baseRev. Returns the new rev, or null if
  // another device saved first.
  async put(data, baseRev) {
    if (!baseRev) {
      const { error } = await sb.from("app_state").insert({ user_id: sync.userId, data, rev: 1 });
      if (error) { if (error.code === "23505") return null; throw error; }
      return 1;
    }
    const { data: rows, error } = await sb.from("app_state")
      .update({ data, rev: baseRev + 1 })
      .eq("user_id", sync.userId).eq("rev", baseRev)
      .select("rev");
    if (error) throw error;
    return rows && rows.length ? Number(rows[0].rev) : null;
  },
};
const remote = () => window.__testRemote || supabaseRemote;

let syncing = false;
let syncAgain = false;
let syncFailed = false;
let syncTimer = null;

function scheduleSync(delay = 0) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(runSync, delay);
}

async function runSync() {
  if (!sync.userId) return;
  if (syncing) { syncAgain = true; return; }
  if (!navigator.onLine) { updateSyncStatus(); return; }
  syncing = true;
  updateSyncStatus();
  try {
    for (let attempt = 0; attempt < 6; attempt++) {
      syncAgain = false;
      if (!sync.pending.length) {
        // Nothing to send: just pick up changes made on other devices.
        const r = await remote().get();
        if (r && r.rev !== sync.baseRev) adoptRemote(r);
        break;
      }
      const sending = sync.pending.slice();
      const next = applyOps(sync.base, sending);
      const rev = await remote().put(next, sync.baseRev);
      if (rev == null) {
        // Another device saved first: take its copy and replay our changes on top.
        const r = await remote().get();
        if (r) adoptRemote(r); else { sync.baseRev = 0; }
        continue;
      }
      sync.base = next;
      sync.baseRev = rev;
      sync.pending = sync.pending.slice(sending.length);
      persistCache();
      if (!sync.pending.length) break;
    }
    syncFailed = false;
  } catch (err) {
    console.error("Sync failed:", err);
    syncFailed = true;
    scheduleSync(20000); // keep trying quietly
  } finally {
    syncing = false;
    updateSyncStatus();
    if (syncAgain) scheduleSync(0);
  }
}

function adoptRemote(r) {
  sync.base = normalizeState(r.data);
  sync.baseRev = r.rev;
  replaceState(applyOps(sync.base, sync.pending));
  persistCache();
  safeRender();
}

// Don't redraw underneath someone who's typing or has a form open.
let renderDeferred = false;
function safeRender() {
  const a = document.activeElement;
  const busy = document.querySelector("dialog[open]") ||
    (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName));
  if (busy) { renderDeferred = true; return; }
  renderDeferred = false;
  render();
}
document.addEventListener("focusout", () => setTimeout(() => { if (renderDeferred) safeRender(); }, 0));
document.querySelectorAll("dialog").forEach((d) =>
  d.addEventListener("close", () => setTimeout(() => { if (renderDeferred) safeRender(); }, 0)));

window.addEventListener("online", () => scheduleSync(0));
window.addEventListener("offline", updateSyncStatus);
document.addEventListener("visibilitychange", () => { if (!document.hidden) scheduleSync(0); });
setInterval(() => { if (!document.hidden) scheduleSync(0); }, 60000);

function updateSyncStatus() {
  const el = $("#saveStatus");
  if (!el) return;
  const n = sync.pending.length;
  const changes = `${n} change${n === 1 ? "" : "s"}`;
  let cls, text;
  if (!sync.userId) { el.textContent = ""; return; }
  if (!navigator.onLine) { cls = "warn"; text = n ? `Offline – ${changes} will sync later` : "Offline"; }
  else if (syncing) { cls = "busy"; text = "Syncing…"; }
  else if (syncFailed) { cls = "bad"; text = n ? `Not synced – ${changes} waiting, retrying` : "Can't reach server – retrying"; }
  else if (n) { cls = "busy"; text = `${changes} waiting`; }
  else { cls = "ok"; text = "Synced"; }
  el.className = `save-status ${cls}`;
  el.textContent = text;
  el.title = text;
}

// ---- Banner ----
let bannerKind = null;
function showBanner(kind, html) {
  const b = $("#banner");
  bannerKind = kind;
  b.className = `banner ${kind}`;
  b.innerHTML = `<div>${html}</div><button class="banner-close" aria-label="Dismiss">✕</button>`;
  b.hidden = false;
  b.querySelector(".banner-close").addEventListener("click", () => { b.hidden = true; });
}
function hideBanner(kind) {
  if (!kind || bannerKind === kind) $("#banner").hidden = true;
}

const state = normalizeState(null);
let currentDate = todayKey();
let currentPage = "nutrition";
let weightRange = "90";

// ======================================================================
// Helpers
// ======================================================================
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));
const fmt = (n, digits = 1) => {
  const p = 10 ** digits;
  return (Math.round(n * p) / p).toLocaleString(undefined, { maximumFractionDigits: digits });
};
const newId = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now() + Math.random()));
const num = (v) => { const n = Number(v); return Number.isFinite(n) && v !== "" && v != null ? n : null; };

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// Unit conversion: display <-> canonical
const wUnit = () => state.prefs.weightUnit;
const dUnit = () => state.prefs.distUnit;
const eUnit = () => (dUnit() === "mi" ? "ft" : "m");
const kgToDisp = (kg) => (wUnit() === "lb" ? kg / KG_PER_LB : kg);
const dispToKg = (v) => (wUnit() === "lb" ? v * KG_PER_LB : v);
const kmToDisp = (km) => (dUnit() === "mi" ? km / KM_PER_MI : km);
const dispToKm = (v) => (dUnit() === "mi" ? v * KM_PER_MI : v);
const mToDisp = (m) => (eUnit() === "ft" ? m / M_PER_FT : m);
const dispToM = (v) => (eUnit() === "ft" ? v * M_PER_FT : v);

function fmtDuration(sec) {
  sec = Math.round(sec || 0);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  if (h) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}
function fmtMinutes(sec) {
  const mins = Math.round((sec || 0) / 60);
  if (mins < 60) return `${mins} min`;
  return `${Math.floor(mins / 60)}h ${mins % 60}m`;
}
function paceText(distKm, sec) {
  if (!distKm || !sec) return "";
  const d = kmToDisp(distKm);
  const pace = sec / d;            // sec per unit
  const speed = d / (sec / 3600);  // unit per hour
  return `${fmtDuration(pace)} /${dUnit()} · ${fmt(speed)} ${dUnit() === "mi" ? "mph" : "km/h"}`;
}

// ======================================================================
// Date helpers
// ======================================================================
function todayKey() { return toKey(new Date()); }
function toKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function fromKey(key) {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(y, m - 1, d);
}
function shiftDay(key, delta) {
  const d = fromKey(key);
  d.setDate(d.getDate() + delta);
  return toKey(d);
}
function prettyDay(key) {
  const diff = Math.round((fromKey(key) - fromKey(todayKey())) / 86400000);
  const base = fromKey(key).toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
  if (diff === 0) return `Today · ${base}`;
  if (diff === -1) return `Yesterday · ${base}`;
  if (diff === 1) return `Tomorrow · ${base}`;
  return base;
}
const shortDate = (key, withYear = false) =>
  fromKey(key).toLocaleDateString(undefined, { month: "short", day: "numeric", ...(withYear ? { year: "numeric" } : {}) });

// ======================================================================
// Page switching
// ======================================================================
function showPage(page) {
  if (!["today", "nutrition", "workouts", "steps", "weight"].includes(page)) page = "today";
  currentPage = page;
  $$(".tab").forEach((t) => t.setAttribute("aria-selected", String(t.dataset.page === page)));
  $$(".page").forEach((p) => { p.hidden = p.id !== `page-${page}`; });
  $("#dayNav").hidden = page === "weight" || page === "steps";
  if (location.hash !== `#${page}`) history.replaceState(null, "", `#${page}`);
  render();
}
$$(".tab").forEach((t) => t.addEventListener("click", () => showPage(t.dataset.page)));

function render() {
  $$(".wunit").forEach((el) => (el.textContent = wUnit()));
  $$(".dunit").forEach((el) => (el.textContent = dUnit()));
  $$(".eunit").forEach((el) => (el.textContent = eUnit()));
  $("#dayName").textContent = prettyDay(currentDate);
  $("#goToday").hidden = currentDate === todayKey();
  if (currentPage === "today") renderToday();
  if (currentPage === "nutrition") renderNutrition();
  if (currentPage === "workouts") renderWorkouts();
  if (currentPage === "steps") renderSteps();
  if (currentPage === "weight") renderWeight();
}

// ======================================================================
// TODAY (dashboard)
// ======================================================================
function progressBar(label, pct, color, over = false) {
  return `<div class="bar" role="progressbar" aria-label="${label}" aria-valuenow="${Math.round(pct)}" aria-valuemin="0" aria-valuemax="100">
    <div class="fill" style="width:${Math.min(Math.max(pct, 0), 100)}%; background-color:${over ? "var(--over)" : color}"></div>
  </div>`;
}

function workoutLine(w) {
  const parts = [];
  if (w.kind === "cardio" && w.distanceKm) parts.push(`${fmt(kmToDisp(w.distanceKm), 2)} ${dUnit()}`);
  if (w.durationSec) parts.push(w.kind === "cardio" ? fmtDuration(w.durationSec) : fmtMinutes(w.durationSec));
  if (w.kind === "cardio") { const p = paceText(w.distanceKm, w.durationSec); if (p) parts.push(p.split(" · ")[0]); }
  if (w.kind === "strength" && w.exercises?.length) parts.push(`${w.exercises.length} exercise${w.exercises.length === 1 ? "" : "s"}`);
  if (w.caloriesBurned) parts.push(`${fmt(w.caloriesBurned, 0)} kcal`);
  return parts.join(" · ");
}

function renderToday() {
  const day = currentDate;

  // ---- Macros ----
  const meals = mealsFor(day);
  const eaten = meals.filter((e) => !e.planned);
  const planned = sortPlanned(meals.filter((e) => e.planned));
  $("#dashMacros").innerHTML = macroBarsHtml(macroTotals(eaten), macroTotals(planned));
  $("#dashMealsNote").textContent = !meals.length ? "No meals logged yet"
    : `${eaten.length} eaten${planned.length ? ` · ${planned.length} planned (${fmt(macroTotals(planned).calories, 0)} kcal)` : ""}`;
  $("#dashPlanned").innerHTML = planned.length
    ? `<li class="list-heading">Planned</li>` + planned.map(plannedRowHtml).join("") : "";

  // ---- Steps ----
  const goal = Number(state.prefs.stepGoal) || 0;
  const steps = state.steps[day];
  const sPct = goal ? ((steps || 0) / goal) * 100 : 0;
  $("#dashSteps").innerHTML = `
    <div class="dash-big"><span class="big-num">${steps != null ? fmtInt(steps) : "—"}</span>
      <span class="muted">${goal ? `/ ${fmtInt(goal)} steps` : "steps"}</span></div>
    ${goal ? progressBar("Steps", sPct, "var(--accent)") : ""}
    <div class="dash-note">${steps == null ? "Not logged yet"
      : !goal ? "No daily goal set"
      : steps >= goal ? `Goal reached · ${Math.round(sPct)}%`
      : `${fmtInt(goal - steps)} to go · ${Math.round(sPct)}%`}</div>`;

  // ---- Weight ----
  const u = wUnit();
  const all = sortedWeights();
  const todays = state.weights[day];
  const latest = [...all].reverse().find((p) => p.date <= day);
  const goalKg = state.prefs.goalWeightKg;
  let wHtml;
  if (!latest) {
    wHtml = `<div class="dash-big"><span class="big-num">—</span></div><div class="dash-note">No weigh-ins yet</div>`;
  } else {
    const cur = kgToDisp(latest.kg);
    const prev = [...all].reverse().find((p) => p.date < latest.date);
    const delta = prev ? cur - kgToDisp(prev.kg) : null;
    const when = todays != null ? "Weighed in this day" : `Last weigh-in: ${shortDate(latest.date)}`;
    let goalLine = "";
    if (goalKg) {
      const g = kgToDisp(goalKg);
      const start = kgToDisp(all[0].kg);
      const toGo = cur - g;
      const pct = Math.abs(start - g) < 0.05 ? (Math.abs(toGo) < 0.05 ? 100 : 0) : ((start - cur) / (start - g)) * 100;
      goalLine = `${progressBar("Progress to goal weight", pct, "var(--c-carbs)")}
        <div class="dash-note">${Math.abs(toGo) < 0.05 ? "Goal reached!"
          : `${fmt(Math.abs(toGo))} ${u} to ${toGo > 0 ? "lose" : "gain"} to reach ${fmt(g)} ${u} · ${Math.round(Math.max(0, Math.min(pct, 100)))}% of the way`}</div>`;
    }
    wHtml = `
      <div class="dash-big"><span class="big-num">${fmt(cur)}</span> <span class="muted">${u}</span>
        ${delta != null && Math.abs(delta) >= 0.05 ? `<span class="muted small">${delta > 0 ? "+" : "−"}${fmt(Math.abs(delta))} since last</span>` : ""}</div>
      <div class="dash-note">${when}</div>
      ${goalLine || `<div class="dash-note">Set a goal weight in Settings to track progress.</div>`}`;
  }
  $("#dashWeight").innerHTML = wHtml;

  // ---- Workouts ----
  const ws = workoutsFor(day);
  const totalSec = ws.reduce((a, w) => a + (w.durationSec || 0), 0);
  const burn = ws.reduce((a, w) => a + (w.caloriesBurned || 0), 0);
  $("#dashWorkouts").innerHTML = ws.length ? `
    <ul class="list dash-list">${ws.map((w) => `
      <li class="entry"><div>
        <div class="title">${escapeHtml(workoutTitle(w))}<span class="tag">${WORKOUT_KINDS[w.kind]}</span></div>
        ${workoutLine(w) ? `<div class="detail">${workoutLine(w)}</div>` : ""}
        ${w.kind === "strength" && w.muscles?.length ? `<div class="chips">${w.muscles.map((m) => `<span class="chip">${escapeHtml(m)}</span>`).join("")}</div>` : ""}
      </div></li>`).join("")}
    </ul>
    <div class="dash-note">${ws.length} workout${ws.length === 1 ? "" : "s"} · ${fmtMinutes(totalSec)} active${burn ? ` · ${fmt(burn, 0)} kcal burned` : ""}</div>`
    : `<div class="dash-note">No workouts logged yet</div>`;
}

// Dashboard buttons: quick-add and "view" links
$("#page-today").addEventListener("click", (ev) => {
  const eat = ev.target.closest("[data-eat]");
  if (eat) { markEaten(eat.dataset.eat); return; }
  const b = ev.target.closest("[data-dash]");
  if (!b) return;
  switch (b.dataset.dash) {
    case "add-meal": openMealDialog(null); break;
    case "scan-meal": openMealDialog(null, { scan: true }); break;
    case "add-workout": openWorkoutDialog(null); break;
    case "log-steps":
      stepsForm.elements.date.value = currentDate;
      showPage("steps");
      stepsForm.elements.steps.focus();
      break;
    case "log-weight":
      weightForm.elements.date.value = currentDate;
      showPage("weight");
      weightForm.elements.weight.focus();
      break;
    default: showPage(b.dataset.dash); // view a tab
  }
});

// ======================================================================
// NUTRITION
// ======================================================================
const mealsFor = (key) => state.days[key] || [];

function macroTotals(entries) {
  const t = { calories: 0, protein: 0, fat: 0, carbs: 0 };
  for (const e of entries) for (const m of MACROS) t[m.key] += Number(e[m.key]) || 0;
  return t;
}

function renderNutrition() {
  const list = mealsFor(currentDate);
  const eaten = list.filter((e) => !e.planned);
  const planned = sortPlanned(list.filter((e) => e.planned));
  $("#progress").innerHTML = macroBarsHtml(macroTotals(eaten), macroTotals(planned));

  $("#emptyMsg").hidden = list.length > 0;
  $("#entries").innerHTML = mealListHtml(eaten) +
    (planned.length ? `<li class="list-heading">Planned for later</li>` + mealListHtml(planned) : "");
}

// ---- Planned meals ----
// A meal with planned: true is scheduled for later (optional time "HH:MM").
// It doesn't count toward the day's totals until it's checked off as eaten.
const fmtTime = (hhmm) => {
  if (!hhmm) return "";
  const [h, m] = hhmm.split(":").map(Number);
  return new Date(2000, 0, 1, h, m).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
};
const sortPlanned = (list) => [...list].sort((a, b) => (a.time || "99:99").localeCompare(b.time || "99:99"));

function plannedRowHtml(e) {
  return `
    <li class="entry planned-row">
      <div>
        <div class="title">${escapeHtml(e.name)}<span class="tag tag-planned">${escapeHtml(e.type)}${e.time ? ` · ${fmtTime(e.time)}` : ""}</span></div>
        <div class="detail"><b>${fmt(e.calories)}</b> kcal · P ${fmt(e.protein)}g · F ${fmt(e.fat)}g · C ${fmt(e.carbs)}g</div>
      </div>
      <div class="entry-actions">
        <button class="eat-btn" data-eat="${e.id}" aria-label="Mark ${escapeHtml(e.name)} as eaten">✓ Eaten</button>
      </div>
    </li>`;
}

function markEaten(id) {
  const entry = mealsFor(currentDate).find((e) => e.id === id);
  if (!entry) return;
  commit({ t: "meal.put", date: currentDate, entry: { ...entry, planned: false, eatenAt: Date.now() } });
  render();
}

function macroBarsHtml(t, plannedT = null) {
  const bars = MACROS.map((m) => {
    const target = Number(state.targets[m.key]) || 0;
    const value = t[m.key];
    const plan = plannedT ? plannedT[m.key] : 0;
    const pct = target > 0 ? (value / target) * 100 : 0;
    const planPct = target > 0 ? Math.max(0, Math.min((plan / target) * 100, 100 - Math.min(pct, 100))) : 0;
    const over = target > 0 && value > target;
    const remaining = target - value;
    const note = target === 0 ? "" : over ? ` · ${fmt(-remaining)} over` : ` · ${fmt(remaining)} left`;
    return `
      <div class="macro${over ? " over" : ""}">
        <div class="macro-head">
          <span class="name"><span class="dot" style="background:${m.color}"></span>${m.label}</span>
          <span class="nums">${fmt(value)} / ${fmt(target)} ${m.unit} (${Math.round(pct)}%)${note}</span>
        </div>
        <div class="bar" role="progressbar" aria-label="${m.label}"
             aria-valuenow="${Math.round(pct)}" aria-valuemin="0" aria-valuemax="100">
          <div class="fill" style="width:${Math.min(pct, 100)}%; background-color:${over ? "var(--over)" : m.color}"></div>
          ${planPct > 0 ? `<div class="fill-planned" style="left:${Math.min(pct, 100)}%; width:${planPct}%; background-color:${m.color}"></div>` : ""}
        </div>
      </div>`;
  }).join("");
  if (!plannedT || !plannedT.calories && !plannedT.protein && !plannedT.fat && !plannedT.carbs) return bars;
  const after = MACROS.filter((m) => (Number(state.targets[m.key]) || 0) > 0 && t[m.key] + plannedT[m.key] > state.targets[m.key]).map((m) => m.label.toLowerCase());
  return bars + `<div class="planned-note"><span class="planned-swatch" aria-hidden="true"></span>
    Lighter = planned: ${fmt(plannedT.calories, 0)} kcal · P ${fmt(plannedT.protein)}g · F ${fmt(plannedT.fat)}g · C ${fmt(plannedT.carbs)}g${
    after.length ? `<span class="planned-warn">Eating everything planned would put you over on ${after.join(", ")}.</span>` : ""}</div>`;
}

function mealListHtml(list) {
  return list.map((e) => `
    <li class="entry${e.planned ? " planned-row" : ""}">
      <div>
        <div class="title">${escapeHtml(e.name)}<span class="tag${e.planned ? " tag-planned" : ""}">${escapeHtml(e.type)}${e.planned && e.time ? ` · ${fmtTime(e.time)}` : ""}</span></div>
        ${e.items?.length ? `<div class="detail ing-summary">${e.items.map((i) =>
          escapeHtml(i.name) + (i.food ? ` ×${fmt(i.food.servings, 2)}` : "")).join(", ")}</div>` : ""}
        <div class="macros">
          <b>${fmt(e.calories)}</b> kcal ·
          P <b>${fmt(e.protein)}</b>g ·
          F <b>${fmt(e.fat)}</b>g ·
          C <b>${fmt(e.carbs)}</b>g
        </div>
      </div>
      <div class="entry-actions">
        ${e.planned ? `<button class="eat-btn" data-eat="${e.id}" aria-label="Mark ${escapeHtml(e.name)} as eaten">✓ Eaten</button>` : ""}
        <button class="icon-btn small" data-edit="${e.id}" title="Edit" aria-label="Edit">✎</button>
        <button class="icon-btn small" data-delete="${e.id}" title="Delete" aria-label="Delete">✕</button>
      </div>
    </li>`).join("");
}

// ---- Meal dialog ----
const entryDialog = $("#entryDialog");
const entryForm = $("#entryForm");
let editingMealId = null;

function guessMealType() {
  const h = new Date().getHours();
  if (h < 11) return "Breakfast";
  if (h < 15) return "Lunch";
  if (h < 21) return "Dinner";
  return "Snack";
}

function openMealDialog(entry, opts = {}) {
  editingMealId = entry ? entry.id : null;
  $("#entryTitle").textContent = entry ? "Edit meal or snack" : "Add meal or snack";
  const f = entryForm.elements;
  f.name.value = entry ? entry.name : "";
  f.type.value = entry ? entry.type : guessMealType();
  const plannedDefault = entry ? !!entry.planned : (opts.planned ?? currentDate > todayKey());
  f.status.value = plannedDefault ? "planned" : "eaten";
  f.time.value = entry?.time || "";
  updateStatusUI();
  for (const m of MACROS) f[m.key].value = entry ? entry[m.key] : 0;
  if (entry?.items?.length) mealItems = clone(entry.items);
  else if (entry?.food) {
    // Meal logged from one scanned food (before ingredients existed): treat it as one ingredient.
    mealItems = [{ id: newId(), name: entry.name, food: { ...entry.food },
      ...Object.fromEntries(MACROS.map((m) => [m.key, entry[m.key]])) }];
  } else mealItems = [];
  renderMealItems();
  entryDialog.showModal();
  if (opts.food) openIngredientDialog(null, { barcode: opts.food });
  else if (opts.scan) startIngredientScan();
  else if (!isTouch()) f.name.focus();
}

$("#addEntry").addEventListener("click", () => openMealDialog(null));

function updateStatusUI() {
  const planned = entryForm.elements.status.value === "planned";
  $("#plannedTimeRow").hidden = !planned;
  $("#mealSubmit").textContent = planned ? "Save planned meal" : "Save meal";
}
entryForm.addEventListener("change", (ev) => { if (ev.target.name === "status") updateStatusUI(); });

// ---- Ingredients in the open meal form ----
let mealItems = [];

function mealAutoName() {
  const n = mealItems.map((i) => i.name).filter(Boolean);
  if (!n.length) return "";
  if (n.length === 1) return n[0];
  if (n.length === 2) return `${n[0]} & ${n[1]}`;
  return `${n[0]}, ${n[1]} + ${n.length - 2} more`;
}

function renderMealItems() {
  const f = entryForm.elements;
  $("#ingList").innerHTML = mealItems.map((i, idx) => `
    <li class="entry ing-row">
      <div>
        <div class="title">${escapeHtml(i.name)}${i.food ? ` <span class="muted small">×${fmt(i.food.servings, 2)}</span>` : ""}</div>
        <div class="detail"><b>${fmt(i.calories)}</b> kcal · P ${fmt(i.protein)}g · F ${fmt(i.fat)}g · C ${fmt(i.carbs)}g</div>
      </div>
      <div class="entry-actions">
        <button type="button" class="icon-btn small" data-ing-edit="${idx}" title="Edit" aria-label="Edit ingredient">✎</button>
        <button type="button" class="icon-btn small" data-ing-del="${idx}" title="Remove" aria-label="Remove ingredient">✕</button>
      </div>
    </li>`).join("");
  $("#ingEmpty").hidden = mealItems.length > 0;
  const has = mealItems.length > 0;
  for (const m of MACROS) {
    f[m.key].readOnly = has;
    if (has) f[m.key].value = round1(mealItems.reduce((a, i) => a + (Number(i[m.key]) || 0), 0));
  }
  $("#mealTotals").classList.toggle("computed", has);
  $("#totalsNote").textContent = has
    ? `added up from ${mealItems.length} ingredient${mealItems.length === 1 ? "" : "s"}`
    : "type the totals, or add ingredients above";
  f.name.placeholder = mealAutoName() || "e.g. Chicken & rice";
}

$("#ingList").addEventListener("click", (ev) => {
  const edit = ev.target.closest("[data-ing-edit]");
  const del = ev.target.closest("[data-ing-del]");
  if (edit) openIngredientDialog(Number(edit.dataset.ingEdit));
  if (del) { mealItems.splice(Number(del.dataset.ingDel), 1); renderMealItems(); }
});
$("#ingAdd").addEventListener("click", () => openIngredientDialog(null));
$("#scanBtn").addEventListener("click", startIngredientScan);
$("#ingFromFoods").addEventListener("click", () => openMyFoods(true));

entryForm.addEventListener("submit", () => {
  const f = entryForm.elements;
  const data = { name: f.name.value.trim() || mealAutoName() || "Untitled", type: f.type.value };
  data.planned = f.status.value === "planned";
  data.time = data.planned ? (f.time.value || null) : null;
  if (mealItems.length) {
    data.items = clone(mealItems);
    for (const m of MACROS) data[m.key] = round1(mealItems.reduce((a, i) => a + (Number(i[m.key]) || 0), 0));
  } else {
    data.items = null;
    for (const m of MACROS) data[m.key] = Math.max(0, Number(f[m.key].value) || 0);
  }
  data.food = null; // replaced by items
  const existing = editingMealId && mealsFor(currentDate).find((e) => e.id === editingMealId);
  commit({ t: "meal.put", date: currentDate, entry: existing ? { ...existing, ...data } : { id: newId(), ...data } });
  render();
});

$("#entries").addEventListener("click", (ev) => {
  const eat = ev.target.closest("[data-eat]");
  if (eat) { markEaten(eat.dataset.eat); return; }
  const editBtn = ev.target.closest("[data-edit]");
  const delBtn = ev.target.closest("[data-delete]");
  const list = mealsFor(currentDate);
  if (editBtn) {
    openMealDialog(list.find((e) => e.id === editBtn.dataset.edit));
  } else if (delBtn) {
    const entry = list.find((e) => e.id === delBtn.dataset.delete);
    if (entry && confirm(`Delete "${entry.name}"?`)) {
      commit({ t: "meal.del", date: currentDate, id: entry.id });
      render();
    }
  }
});

// ======================================================================
// BARCODES & MY FOODS
// ======================================================================
// Foods are saved with per-serving macros, keyed by barcode; foods added by
// hand (no barcode) get a "custom-<id>" key in the same field and custom: true. A meal made from a
// food keeps {barcode, servings} plus its own macro totals, so later edits to
// the food never change meals you already logged.
const ZXING_URL = "https://cdn.jsdelivr.net/npm/@zxing/browser@0.2.1/umd/zxing-browser.min.js";
const isTouch = () => matchMedia("(pointer: coarse)").matches;

// Store barcodes in one form: digits only, 12-digit UPC-A as 13-digit EAN.
function normalizeBarcode(raw) {
  const d = String(raw || "").replace(/\D/g, "");
  if (d.length < 6 || d.length > 14) return null;
  return d.length === 12 ? "0" + d : d;
}
const round1 = (n) => Math.round(n * 10) / 10;

// ---- Ingredient dialog (one item of a meal, optionally linked to a saved food) ----
const ingDialog = $("#ingDialog");
const ingForm = $("#ingForm");
let ingCtx = null; // { index: number|null, food: {barcode, servings}|null }

function openIngredientDialog(index, link = null) {
  const item = index != null ? mealItems[index] : null;
  ingCtx = {
    index,
    food: link ? { barcode: link.barcode, servings: link.servings ?? 1 }
      : item?.food && state.foods[item.food.barcode] ? { ...item.food } : null,
  };
  const f = ingForm.elements;
  $("#ingTitle").textContent = item ? "Edit ingredient" : "Add ingredient";
  $("#ingSubmit").textContent = item ? "Save" : "Add";
  f.name.value = item?.name || "";
  for (const m of MACROS) f[m.key].value = item ? item[m.key] : "";
  f.saveFood.checked = true;
  f.ingServing.value = "";
  $("#foodNames").innerHTML = Object.values(state.foods)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((x) => `<option value="${escapeHtml(x.name)}"></option>`).join("");
  showLinkedFood();
  if (link) { f.name.value = state.foods[link.barcode]?.name || f.name.value; applyServings(); }
  ingDialog.showModal();
  if (isTouch()) return;
  if (ingCtx.food) f.servings.select(); else f.name.focus();
}

function showLinkedFood() {
  const food = ingCtx?.food && state.foods[ingCtx.food.barcode];
  $("#linkedFood").hidden = !food;
  $("#ingScanBtn").hidden = !!food;
  $("#ingSaveRow").hidden = !!food; // already in My foods
  if (!food) return;
  $("#linkedFoodName").textContent = food.name;
  $("#linkedFoodServing").textContent = food.servingLabel ? `per ${food.servingLabel}: ` : "per serving: ";
  $("#linkedFoodMacros").textContent =
    `${fmt(food.calories)} kcal · P ${fmt(food.protein)}g · F ${fmt(food.fat)}g · C ${fmt(food.carbs)}g`;
  ingForm.elements.servings.value = ingCtx.food.servings;
}

function applyServings() {
  const food = ingCtx?.food && state.foods[ingCtx.food.barcode];
  if (!food) return;
  const n = Math.max(0, Number(ingForm.elements.servings.value) || 0);
  ingCtx.food.servings = n;
  for (const m of MACROS) ingForm.elements[m.key].value = round1((Number(food[m.key]) || 0) * n);
}

ingForm.elements.servings.addEventListener("input", applyServings);

// Typing (or picking from the suggestions) the exact name of a saved food links it.
ingForm.elements.name.addEventListener("input", () => {
  if (!ingCtx || ingCtx.food) return;
  const v = ingForm.elements.name.value.trim().toLowerCase();
  const match = v && Object.values(state.foods).find((x) => x.name.trim().toLowerCase() === v);
  if (!match) return;
  ingCtx.food = { barcode: match.barcode, servings: 1 };
  showLinkedFood();
  applyServings();
  if (!isTouch()) ingForm.elements.servings.select();
});
$("#unlinkFood").addEventListener("click", () => { ingCtx.food = null; showLinkedFood(); });
$("#editLinkedFood").addEventListener("click", () => {
  const food = ingCtx?.food && state.foods[ingCtx.food.barcode];
  if (food) openFoodDialog(food, { isNew: false, onSave: (saved) => {
    ingForm.elements.name.value = saved.name;
    showLinkedFood();
    applyServings();
  } });
});
// Scan from inside the ingredient form: link this ingredient to the scanned food.
$("#ingScanBtn").addEventListener("click", () => {
  openScanner((code) => {
    const link = (barcode) => {
      ingCtx.food = { barcode, servings: 1 };
      ingForm.elements.name.value = state.foods[barcode].name;
      showLinkedFood();
      applyServings();
    };
    if (state.foods[code]) link(code);
    else openFoodDialog({ barcode: code }, { isNew: true, onSave: (food) => link(food.barcode) });
  });
});

ingForm.addEventListener("submit", () => {
  const f = ingForm.elements;
  const prev = ingCtx.index != null ? mealItems[ingCtx.index] : null;
  const item = {
    id: prev?.id || newId(),
    name: f.name.value.trim() || "Ingredient",
    food: ingCtx.food ? { ...ingCtx.food } : null,
  };
  for (const m of MACROS) item[m.key] = Math.max(0, round1(Number(f[m.key].value) || 0));
  if (!item.food && f.saveFood.checked) {
    // Save to My foods: these values become 1 serving. Reuse a hand-added food
    // with the same name (updating it) instead of creating duplicates.
    const same = Object.values(state.foods).find((x) => x.custom && x.name.trim().toLowerCase() === item.name.toLowerCase());
    const food = {
      barcode: same?.barcode || `custom-${newId()}`,
      custom: true,
      name: item.name,
      servingLabel: f.ingServing.value.trim() || same?.servingLabel || "",
      updatedAt: Date.now(),
    };
    for (const m of MACROS) food[m.key] = item[m.key];
    commit({ t: "food.put", food });
    item.food = { barcode: food.barcode, servings: 1 };
  }
  if (prev) mealItems[ingCtx.index] = item; else mealItems.push(item);
  ingCtx = null;
  renderMealItems();
});

// Scan from the meal form: each scan adds an ingredient.
function startIngredientScan() {
  openScanner((code) => {
    if (state.foods[code]) openIngredientDialog(null, { barcode: code });
    else openFoodDialog({ barcode: code }, { isNew: true, onSave: (food) => openIngredientDialog(null, { barcode: food.barcode }) });
  });
}

// ---- Scanner ----
const scanDialog = $("#scanDialog");
let scanControls = null;
let onScanned = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const el = document.createElement("script");
    el.src = src;
    el.onload = resolve;
    el.onerror = () => reject(new Error("load failed"));
    document.head.appendChild(el);
  });
}

function setScanMsg(text, bad = false) {
  const m = $("#scanMsg");
  m.textContent = text;
  m.classList.toggle("bad", bad);
}

function stopScanner() {
  try { scanControls?.stop(); } catch { /* already stopped */ }
  scanControls = null;
}

function finishScan(code) {
  stopScanner();
  if (scanDialog.open) scanDialog.close();
  navigator.vibrate?.(60);
  const cb = onScanned;
  onScanned = null;
  cb?.(code);
}

async function openScanner(cb) {
  onScanned = cb;
  $("#manualCodeForm").elements.code.value = "";
  setScanMsg("Starting camera…");
  scanDialog.showModal();
  if (!navigator.mediaDevices?.getUserMedia) {
    setScanMsg("This device or browser can't use the camera here. Type the barcode number below.", true);
    return;
  }
  try {
    if (!window.ZXingBrowser) await loadScript(ZXING_URL);
  } catch {
    setScanMsg("Couldn't load the scanner (are you offline?). Type the barcode number below.", true);
    return;
  }
  if (!scanDialog.open) return; // cancelled while loading
  try {
    const reader = new window.ZXingBrowser.BrowserMultiFormatOneDReader();
    scanControls = await reader.decodeFromConstraints(
      { video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } } },
      $("#scanVideo"),
      (result) => {
        if (!result || !scanControls) return;
        const code = normalizeBarcode(result.getText());
        if (code) finishScan(code);
      }
    );
    if (!scanDialog.open) { stopScanner(); return; }
    setScanMsg("Point the camera at the barcode and hold steady.");
  } catch (err) {
    const name = err?.name || "";
    setScanMsg(
      name === "NotAllowedError" ? "Camera access was blocked. Allow camera access for this app (on iPhone: Settings → Safari → Camera), or type the number below."
      : name === "NotFoundError" || name === "OverconstrainedError" ? "No camera found on this device. Type the barcode number below."
      : name === "NotReadableError" ? "The camera is being used by another app. Close it and try again, or type the number below."
      : "Couldn't start the camera. Type the barcode number below.", true);
  }
}

scanDialog.addEventListener("close", stopScanner);
$("#scanCancel").addEventListener("click", () => { onScanned = null; scanDialog.close(); });
$("#manualCodeForm").addEventListener("submit", (ev) => {
  ev.preventDefault();
  const code = normalizeBarcode(ev.target.elements.code.value);
  if (!code) { setScanMsg("That doesn't look like a barcode number (6–14 digits).", true); return; }
  finishScan(code);
});

// ---- Food dialog (new / edit) ----
const foodDialog = $("#foodDialog");
const foodForm = $("#foodForm");
let foodDialogCtx = null;

function openFoodDialog(food, ctx) {
  foodDialogCtx = { ...ctx, barcode: food.barcode, touched: new Set() };
  const f = foodForm.elements;
  $("#foodTitle").textContent = ctx.isNew ? "New food" : "Edit food";
  $("#foodBarcode").textContent = food.custom ? "" : food.barcode;
  $("#foodBarcodeRow").hidden = !!food.custom;
  f.name.value = food.name || "";
  f.servingLabel.value = food.servingLabel || "";
  for (const m of MACROS) f[m.key].value = food[m.key] ?? "";
  $("#foodLookupMsg").textContent = "";
  $("#foodLookupMsg").className = "food-lookup small";
  foodDialog.showModal();
  if (ctx.isNew) lookupOpenFoodFacts(food.barcode);
  else if (!isTouch()) f.name.focus();
}

// Fields the person has typed in are never overwritten by the lookup.
foodForm.addEventListener("input", (ev) => foodDialogCtx?.touched.add(ev.target.name));

async function lookupOpenFoodFacts(barcode) {
  const msg = $("#foodLookupMsg");
  if (!navigator.onLine) { msg.textContent = "Offline: enter the details from the nutrition label."; return; }
  // EAN-13 prefixes 20-29 (and UPC number system 2, "02...") are in-store codes
  // (deli, produce, priced-by-weight) that different stores reuse, so a public
  // database match could be the wrong product.
  if (barcode.length === 13 && (barcode[0] === "2" || barcode.startsWith("02"))) {
    msg.textContent = "This is a store's own barcode (e.g. deli or produce), so it isn't looked up. Enter the details from the label.";
    return;
  }
  msg.textContent = "Looking up this barcode in Open Food Facts…";
  try {
    const res = await fetch(`https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(barcode)}.json?fields=product_name,brands,serving_size,serving_quantity,nutriments`);
    const j = await res.json();
    if (!foodDialog.open || foodDialogCtx?.barcode !== barcode) return;
    const p = j.status === 1 ? j.product || {} : null;
    const filled = p ? offToFood(p) : null;
    if (!filled) {
      msg.textContent = "Not found in Open Food Facts. Enter the details from the nutrition label.";
      if (!isTouch()) foodForm.elements.name.focus();
      return;
    }
    const f = foodForm.elements;
    for (const [k, v] of Object.entries(filled)) {
      if (v !== "" && v != null && !foodDialogCtx.touched.has(k)) f[k].value = v;
    }
    msg.textContent = filled.calories === ""
      ? "Found the product name in Open Food Facts, but no nutrition info. Enter it from the label."
      : "Filled in from Open Food Facts. Check it against the nutrition label before saving.";
    msg.classList.add("found");
  } catch {
    if (foodDialog.open) msg.textContent = "Couldn't reach Open Food Facts. Enter the details from the nutrition label.";
  }
}

// Open Food Facts product -> our per-serving food fields.
function offToFood(p) {
  const n = p.nutriments || {};
  const brand = p.brands ? String(p.brands).split(",")[0].trim() : "";
  const product = String(p.product_name || "").trim();
  const name = brand && !product.toLowerCase().includes(brand.toLowerCase())
    ? `${brand} ${product}`.trim() : (product || brand);
  const keys = { calories: "energy-kcal", protein: "proteins", fat: "fat", carbs: "carbohydrates" };
  const get = (suffix) => {
    const out = {};
    for (const [k, off] of Object.entries(keys)) {
      const v = Number(n[`${off}_${suffix}`]);
      out[k] = Number.isFinite(v) && n[`${off}_${suffix}`] !== undefined ? v : null;
    }
    return out;
  };
  let per = get("serving");
  let servingLabel = p.serving_size || "";
  if (per.calories == null) {
    const per100 = get("100g");
    const q = Number(p.serving_quantity);
    if (per100.calories != null && q > 0) {
      per = Object.fromEntries(Object.entries(per100).map(([k, v]) => [k, v == null ? null : (v * q) / 100]));
      servingLabel = p.serving_size || `${q} g`;
    } else if (per100.calories != null) {
      per = per100;
      servingLabel = "100 g";
    }
  }
  if (!name && per.calories == null) return null;
  const val = (v) => (v == null ? "" : round1(v));
  return {
    name,
    servingLabel,
    calories: val(per.calories), protein: val(per.protein), fat: val(per.fat), carbs: val(per.carbs),
  };
}

foodForm.addEventListener("submit", () => {
  const f = foodForm.elements;
  const food = {
    barcode: foodDialogCtx.barcode,
    name: f.name.value.trim() || "Unnamed food",
    servingLabel: f.servingLabel.value.trim(),
    updatedAt: Date.now(),
  };
  for (const m of MACROS) food[m.key] = Math.max(0, Number(f[m.key].value) || 0);
  commit({ t: "food.put", food });
  const cb = foodDialogCtx.onSave;
  foodDialogCtx = null;
  cb?.(food);
  if (myFoodsDialog.open) renderMyFoods();
});

// ---- My foods ----
const myFoodsDialog = $("#myFoodsDialog");
let myFoodsPick = false; // true when choosing an ingredient for the open meal

function openMyFoods(pick = false) {
  myFoodsPick = pick;
  $("#myFoodsTitle").textContent = pick ? "Add from My foods" : "My foods";
  $("#foodSearch").value = "";
  renderMyFoods();
  myFoodsDialog.showModal();
}

function renderMyFoods() {
  const q = $("#foodSearch").value.trim().toLowerCase();
  const foods = Object.values(state.foods)
    .filter((x) => !q || x.name.toLowerCase().includes(q) || x.barcode.includes(q))
    .sort((a, b) => a.name.localeCompare(b.name));
  const total = Object.keys(state.foods).length;
  $("#myFoodsEmpty").hidden = foods.length > 0;
  $("#myFoodsEmpty").textContent = total
    ? "No saved foods match your search."
    : "No saved foods yet. Foods you scan or add as ingredients are saved here.";
  $("#myFoodsList").innerHTML = foods.map((x) => `
    <li class="entry">
      <div>
        <div class="title">${escapeHtml(x.name)}</div>
        <div class="detail">${x.servingLabel ? `${escapeHtml(x.servingLabel)} · ` : ""}<b>${fmt(x.calories)}</b> kcal · P ${fmt(x.protein)}g · F ${fmt(x.fat)}g · C ${fmt(x.carbs)}g</div>
        <div class="detail barcode-num">${x.custom ? "Added manually" : escapeHtml(x.barcode)}</div>
      </div>
      <div class="entry-actions">
        <button class="primary small-btn" data-food-log="${escapeHtml(x.barcode)}">${myFoodsPick ? "Add" : "Log"}</button>
        <button class="icon-btn small" data-food-edit="${escapeHtml(x.barcode)}" title="Edit" aria-label="Edit">✎</button>
        <button class="icon-btn small" data-food-del="${escapeHtml(x.barcode)}" title="Delete" aria-label="Delete">✕</button>
      </div>
    </li>`).join("");
}

$("#openMyFoods").addEventListener("click", () => openMyFoods(false));
$("#foodSearch").addEventListener("input", renderMyFoods);
$("#myFoodsList").addEventListener("click", (ev) => {
  const log = ev.target.closest("[data-food-log]");
  const edit = ev.target.closest("[data-food-edit]");
  const del = ev.target.closest("[data-food-del]");
  if (log) {
    myFoodsDialog.close();
    if (myFoodsPick) openIngredientDialog(null, { barcode: log.dataset.foodLog });
    else openMealDialog(null, { food: log.dataset.foodLog });
  } else if (edit) {
    const food = state.foods[edit.dataset.foodEdit];
    if (food) openFoodDialog(food, { isNew: false });
  } else if (del) {
    const food = state.foods[del.dataset.foodDel];
    if (food && confirm(`Delete "${food.name}" from My foods? Meals you already logged stay as they are.`)) {
      commit({ t: "food.del", barcode: food.barcode });
      renderMyFoods();
    }
  }
});
$("#scanNewFood").addEventListener("click", () => {
  openScanner((code) => {
    const food = state.foods[code];
    openFoodDialog(food || { barcode: code }, { isNew: !food });
  });
});

// ======================================================================
// WORKOUTS
// ======================================================================
const workoutsFor = (key) => state.workouts[key] || [];

function workoutTitle(w) {
  if (w.name) return w.name;
  if (w.kind === "cardio") return w.activity || "Cardio";
  if (w.kind === "strength" && w.muscles?.length) return `${w.muscles.slice(0, 3).join(", ")} workout`;
  return WORKOUT_KINDS[w.kind] || "Workout";
}

function renderWorkouts() {
  const list = workoutsFor(currentDate);
  const totalSec = list.reduce((a, w) => a + (w.durationSec || 0), 0);
  const totalKm = list.reduce((a, w) => a + (w.kind === "cardio" ? w.distanceKm || 0 : 0), 0);
  const totalBurn = list.reduce((a, w) => a + (w.caloriesBurned || 0), 0);
  const muscles = [...new Set(list.flatMap((w) => (w.kind === "strength" ? w.muscles || [] : [])))];

  $("#workoutSummary").innerHTML = `
    <div class="tile"><div class="label">Workouts</div><div class="value">${list.length}</div></div>
    <div class="tile"><div class="label">Active time</div><div class="value">${fmtMinutes(totalSec)}</div></div>
    <div class="tile"><div class="label">Distance</div><div class="value">${fmt(kmToDisp(totalKm), 2)} <small>${dUnit()}</small></div></div>
    <div class="tile"><div class="label">Calories burned</div><div class="value">${fmt(totalBurn, 0)} <small>kcal</small></div></div>
    ${muscles.length ? `<div class="tile" style="grid-column:1/-1"><div class="label">Muscle groups trained</div>
      <div class="chips">${muscles.map((m) => `<span class="chip">${escapeHtml(m)}</span>`).join("")}</div></div>` : ""}
  `;

  $("#emptyWorkouts").hidden = list.length > 0;
  $("#workouts").innerHTML = list.map((w) => {
    const parts = [];
    if (w.kind === "cardio") {
      if (w.distanceKm) parts.push(`<b>${fmt(kmToDisp(w.distanceKm), 2)}</b> ${dUnit()}`);
      if (w.durationSec) parts.push(`<b>${fmtDuration(w.durationSec)}</b>`);
      const pace = paceText(w.distanceKm, w.durationSec);
      if (pace) parts.push(pace);
      if (w.heartRate) parts.push(`${fmt(w.heartRate, 0)} bpm`);
      if (w.elevationM) parts.push(`${fmt(mToDisp(w.elevationM), 0)} ${eUnit()} gain`);
    } else if (w.durationSec) {
      parts.push(`<b>${fmtMinutes(w.durationSec)}</b>`);
    }
    if (w.caloriesBurned) parts.push(`${fmt(w.caloriesBurned, 0)} kcal burned`);

    const chips = w.kind === "strength" && w.muscles?.length
      ? `<div class="chips">${w.muscles.map((m) => `<span class="chip">${escapeHtml(m)}</span>`).join("")}</div>` : "";
    const exercises = w.kind === "strength" && w.exercises?.length
      ? `<ul class="ex-list">${w.exercises.map((x) => {
          const sr = x.sets && x.reps ? `${x.sets}×${x.reps}` : x.sets ? `${x.sets} sets` : x.reps ? `${x.reps} reps` : "";
          const wt = x.weightKg ? ` @ ${fmt(kgToDisp(x.weightKg))} ${wUnit()}` : "";
          return `<li>${escapeHtml(x.name || "Exercise")}${sr ? ` — ${sr}` : ""}${wt}</li>`;
        }).join("")}</ul>` : "";

    return `
      <li class="entry">
        <div>
          <div class="title">${escapeHtml(workoutTitle(w))}<span class="tag">${WORKOUT_KINDS[w.kind]}</span></div>
          ${parts.length ? `<div class="detail">${parts.join(" · ")}</div>` : ""}
          ${chips}${exercises}
          ${w.notes ? `<div class="notes">${escapeHtml(w.notes)}</div>` : ""}
        </div>
        <div class="entry-actions">
          <button class="icon-btn small" data-edit="${w.id}" title="Edit" aria-label="Edit">✎</button>
          <button class="icon-btn small" data-delete="${w.id}" title="Delete" aria-label="Delete">✕</button>
        </div>
      </li>`;
  }).join("");
}

// ---- Workout dialog ----
const workoutDialog = $("#workoutDialog");
const workoutForm = $("#workoutForm");
let editingWorkoutId = null;

// Muscle-group dropdown
const msRoot = $("#muscleSelect");
const msPanel = msRoot.querySelector(".ms-panel");
const msValue = msRoot.querySelector(".ms-value");
msPanel.innerHTML = MUSCLE_GROUPS.map((g) =>
  `<label><input type="checkbox" value="${escapeHtml(g)}"> ${escapeHtml(g)}</label>`).join("");

function selectedMuscles() {
  return Array.from(msPanel.querySelectorAll("input:checked")).map((i) => i.value);
}
function setSelectedMuscles(list) {
  msPanel.querySelectorAll("input").forEach((i) => (i.checked = list.includes(i.value)));
  updateMuscleLabel();
}
function updateMuscleLabel() {
  const sel = selectedMuscles();
  msValue.textContent = sel.length ? sel.join(", ") : "Select muscle groups";
}
msRoot.querySelector(".ms-toggle").addEventListener("click", () => { msPanel.hidden = !msPanel.hidden; });
msPanel.addEventListener("change", updateMuscleLabel);
document.addEventListener("click", (ev) => {
  if (!msRoot.contains(ev.target)) msPanel.hidden = true;
});

// Exercise rows
function addExerciseRow(x = {}) {
  const tr = document.createElement("tr");
  tr.innerHTML = `
    <td><input data-f="name" type="text" placeholder="e.g. Bench press" value="${escapeHtml(x.name || "")}"></td>
    <td><input data-f="sets" type="number" min="0" step="1" value="${x.sets ?? ""}"></td>
    <td><input data-f="reps" type="number" min="0" step="1" value="${x.reps ?? ""}"></td>
    <td><input data-f="weight" type="number" min="0" step="any" value="${x.weightKg ? fmt(kgToDisp(x.weightKg)).replace(/,/g, "") : ""}"></td>
    <td><button type="button" class="icon-btn small" title="Remove" aria-label="Remove exercise">✕</button></td>`;
  tr.querySelector("button").addEventListener("click", () => tr.remove());
  $("#exerciseRows").appendChild(tr);
}
$("#addExercise").addEventListener("click", () => {
  addExerciseRow();
  $("#exerciseRows tr:last-child input").focus();
});

function readExercises() {
  return Array.from($("#exerciseRows").querySelectorAll("tr")).map((tr) => {
    const g = (f) => tr.querySelector(`[data-f="${f}"]`).value;
    const w = num(g("weight"));
    return {
      name: g("name").trim(),
      sets: num(g("sets")),
      reps: num(g("reps")),
      weightKg: w != null ? dispToKg(w) : null,
    };
  }).filter((x) => x.name || x.sets || x.reps || x.weightKg);
}

function updateKindSections() {
  const kind = workoutForm.elements.kind.value;
  $$("#workoutForm .kind-section").forEach((s) => (s.hidden = s.dataset.kind !== kind));
  updatePaceHint();
}

function formDurationSec() {
  const f = workoutForm.elements;
  return (Number(f.dh.value) || 0) * 3600 + (Number(f.dm.value) || 0) * 60 + (Number(f.ds.value) || 0);
}
function updatePaceHint() {
  const f = workoutForm.elements;
  const dist = num(f.distance.value);
  const text = f.kind.value === "cardio" && dist ? paceText(dispToKm(dist), formDurationSec()) : "";
  $("#paceHint").textContent = text ? `Pace: ${text}` : "";
  $("#paceHint").hidden = !text;
}
workoutForm.elements.kind.addEventListener("change", updateKindSections);
workoutForm.addEventListener("input", (ev) => {
  if (["distance", "dh", "dm", "ds"].includes(ev.target.name)) updatePaceHint();
});

function openWorkoutDialog(w) {
  editingWorkoutId = w ? w.id : null;
  $("#workoutTitle").textContent = w ? "Edit workout" : "Add workout";
  workoutForm.reset();
  const f = workoutForm.elements;
  f.kind.value = w ? w.kind : "strength";
  f.name.value = w?.name || "";
  setSelectedMuscles(w?.muscles || []);
  $("#exerciseRows").innerHTML = "";
  (w?.exercises?.length ? w.exercises : [{}]).forEach(addExerciseRow);
  f.activity.value = w?.activity || "Running";
  f.distance.value = w?.distanceKm ? fmt(kmToDisp(w.distanceKm), 2).replace(/,/g, "") : "";
  f.heartRate.value = w?.heartRate ?? "";
  f.elevation.value = w?.elevationM ? Math.round(mToDisp(w.elevationM)) : "";
  const sec = w?.durationSec || 0;
  f.dh.value = sec ? Math.floor(sec / 3600) : "";
  f.dm.value = sec ? Math.floor((sec % 3600) / 60) : "";
  f.ds.value = sec ? sec % 60 : "";
  f.caloriesBurned.value = w?.caloriesBurned ?? "";
  f.notes.value = w?.notes || "";
  msPanel.hidden = true;
  updateKindSections();
  workoutDialog.showModal();
}

$("#addWorkout").addEventListener("click", () => openWorkoutDialog(null));

workoutForm.addEventListener("submit", () => {
  const f = workoutForm.elements;
  const kind = f.kind.value;
  const data = {
    kind,
    name: f.name.value.trim(),
    durationSec: formDurationSec(),
    caloriesBurned: num(f.caloriesBurned.value),
    notes: f.notes.value.trim(),
  };
  if (kind === "strength") {
    data.muscles = selectedMuscles();
    data.exercises = readExercises();
  }
  if (kind === "cardio") {
    data.activity = f.activity.value;
    const d = num(f.distance.value);
    data.distanceKm = d != null ? dispToKm(d) : null;
    data.heartRate = num(f.heartRate.value);
    const e = num(f.elevation.value);
    data.elevationM = e != null ? dispToM(e) : null;
  }
  commit({ t: "workout.put", date: currentDate, entry: { id: editingWorkoutId || newId(), ...data } });
  render();
});

$("#workouts").addEventListener("click", (ev) => {
  const editBtn = ev.target.closest("[data-edit]");
  const delBtn = ev.target.closest("[data-delete]");
  const list = workoutsFor(currentDate);
  if (editBtn) {
    openWorkoutDialog(list.find((w) => w.id === editBtn.dataset.edit));
  } else if (delBtn) {
    const w = list.find((x) => x.id === delBtn.dataset.delete);
    if (w && confirm(`Delete "${workoutTitle(w)}"?`)) {
      commit({ t: "workout.del", date: currentDate, id: w.id });
      render();
    }
  }
});

// ======================================================================
// WEIGHT
// ======================================================================
const weightForm = $("#weightForm");

function sortedWeights() {
  return Object.entries(state.weights)
    .map(([date, kg]) => ({ date, kg }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

function syncWeightFormForDate() {
  const date = weightForm.elements.date.value;
  const kg = state.weights[date];
  weightForm.elements.weight.value = kg != null ? fmt(kgToDisp(kg)).replace(/,/g, "") : "";
  $("#weightFormHint").textContent = kg != null
    ? `Already logged for ${shortDate(date, true)} — saving will replace it.`
    : "";
}
weightForm.elements.date.addEventListener("change", syncWeightFormForDate);

weightForm.addEventListener("submit", (ev) => {
  ev.preventDefault();
  const date = weightForm.elements.date.value;
  const v = num(weightForm.elements.weight.value);
  if (!date || v == null || v <= 0) return;
  commit({ t: "weight.set", date, kg: dispToKg(v) });
  render();
});

$("#rangeSeg").addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-range]");
  if (!b) return;
  weightRange = b.dataset.range;
  renderWeight();
});

const HISTORY_PREVIEW = 10;
let showAllHistory = false;

$("#weightHistory").addEventListener("click", (ev) => {
  if (ev.target.closest("#toggleHistory")) {
    showAllHistory = !showAllHistory;
    renderWeight();
    return;
  }
  const del = ev.target.closest("[data-delete-weight]");
  if (!del) return;
  const date = del.dataset.deleteWeight;
  if (confirm(`Delete the weigh-in for ${shortDate(date, true)}?`)) {
    commit({ t: "weight.del", date });
    render();
  }
});

function renderWeight() {
  if (!weightForm.elements.date.value) weightForm.elements.date.value = todayKey();
  syncWeightFormForDate();
  $$("#rangeSeg button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.range === weightRange)));

  const all = sortedWeights();
  let pts = all;
  if (weightRange !== "all") {
    const cutoff = shiftDay(todayKey(), -Number(weightRange));
    pts = all.filter((p) => p.date >= cutoff);
  }

  // ---- Stats ----
  const u = wUnit();
  const goalKg = state.prefs.goalWeightKg;
  const latest = all[all.length - 1];
  const tiles = [];
  tiles.push(`<div class="tile"><div class="label">Current</div>
    <div class="value">${latest ? fmt(kgToDisp(latest.kg)) : "—"} <small>${u}</small></div>
    <div class="sub">${latest ? shortDate(latest.date, true) : "No weigh-ins yet"}</div></div>`);
  if (pts.length >= 2) {
    const delta = kgToDisp(pts[pts.length - 1].kg) - kgToDisp(pts[0].kg);
    tiles.push(`<div class="tile"><div class="label">Change (this range)</div>
      <div class="value">${delta > 0 ? "+" : delta < 0 ? "−" : ""}${fmt(Math.abs(delta))} <small>${u}</small></div>
      <div class="sub">since ${shortDate(pts[0].date)}</div></div>`);
    const vals = pts.map((p) => kgToDisp(p.kg));
    tiles.push(`<div class="tile"><div class="label">Low / high (${u})</div>
      <div class="value">${fmt(Math.min(...vals))} <small>– ${fmt(Math.max(...vals))}</small></div></div>`);
  }
  if (goalKg && latest) {
    const toGo = kgToDisp(latest.kg) - kgToDisp(goalKg);
    tiles.push(`<div class="tile"><div class="label">Goal</div>
      <div class="value">${fmt(kgToDisp(goalKg))} <small>${u}</small></div>
      <div class="sub">${Math.abs(toGo) < 0.05 ? "Goal reached!" : `${fmt(Math.abs(toGo))} ${u} to ${toGo > 0 ? "lose" : "gain"}`}</div></div>`);
  }
  $("#weightStats").innerHTML = tiles.join("");

  // ---- Chart ----
  const hasChart = pts.length >= 2;
  $("#chartWrap").hidden = !hasChart;
  $("#emptyWeights").hidden = hasChart;
  $("#emptyWeights").textContent = all.length >= 2
    ? "Not enough weigh-ins in this range — try a longer range."
    : "Log at least two weigh-ins to see a trend line.";
  if (hasChart) drawWeightChart(pts, goalKg);

  // ---- History (newest first) ----
  const hist = [...all].reverse();
  const shown = showAllHistory ? hist : hist.slice(0, HISTORY_PREVIEW);
  const moreBtn = hist.length > HISTORY_PREVIEW
    ? `<li class="more-row"><button class="link-btn" id="toggleHistory">${
        showAllHistory ? "Show fewer" : `Show all ${hist.length} weigh-ins`}</button></li>` : "";
  $("#weightHistory").innerHTML = (hist.length ? shown.map((p, i) => {
    const prev = hist[i + 1];
    const d = prev ? kgToDisp(p.kg) - kgToDisp(prev.kg) : null;
    const dTxt = d == null ? "" : Math.abs(d) < 0.05 ? "no change" : `${d > 0 ? "+" : "−"}${fmt(Math.abs(d))} ${u}`;
    return `
      <li class="entry">
        <div>
          <div class="title">${fmt(kgToDisp(p.kg))} ${u}</div>
          <div class="detail">${fromKey(p.date).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" })}${dTxt ? ` · ${dTxt}` : ""}</div>
        </div>
        <div class="entry-actions">
          <button class="icon-btn small" data-delete-weight="${p.date}" title="Delete" aria-label="Delete">✕</button>
        </div>
      </li>`;
  }).join("") : `<li class="muted">No weigh-ins logged yet.</li>`) + moreBtn;
}

function niceTicks(min, max, count = 5) {
  const span = max - min || 1;
  const raw = span / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((s) => s * mag).find((s) => s >= raw);
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(+v.toFixed(6));
  return ticks;
}

function drawWeightChart(pts, goalKg) {
  const svg = $("#weightChart");
  const tip = $("#chartTip");
  const W = svg.clientWidth || 600, H = 260;
  const m = { top: 12, right: 16, bottom: 26, left: 44 };
  const iw = W - m.left - m.right, ih = H - m.top - m.bottom;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);

  const data = pts.map((p) => ({ date: p.date, t: fromKey(p.date).getTime(), v: kgToDisp(p.kg) }));
  const goal = goalKg ? kgToDisp(goalKg) : null;
  let lo = Math.min(...data.map((d) => d.v)), hi = Math.max(...data.map((d) => d.v));
  if (goal != null) { lo = Math.min(lo, goal); hi = Math.max(hi, goal); }
  const pad = Math.max((hi - lo) * 0.1, 1);
  const yt = niceTicks(lo - pad, hi + pad, 5);
  const y0 = yt[0], y1 = yt[yt.length - 1];
  const t0 = data[0].t, t1 = data[data.length - 1].t;
  const x = (t) => m.left + ((t - t0) / (t1 - t0 || 1)) * iw;
  const y = (v) => m.top + ih - ((v - y0) / (y1 - y0 || 1)) * ih;

  // X ticks: ~5 evenly spaced dates
  const xtN = Math.min(5, data.length);
  const xt = Array.from({ length: xtN }, (_, i) => t0 + ((t1 - t0) * i) / Math.max(xtN - 1, 1));
  const spanDays = (t1 - t0) / 86400000;
  const xLabel = (t) => new Date(t).toLocaleDateString(undefined,
    spanDays > 300 ? { month: "short", year: "2-digit" } : { month: "short", day: "numeric" });

  const path = data.map((d, i) => `${i ? "L" : "M"}${x(d.t).toFixed(1)},${y(d.v).toFixed(1)}`).join("");
  const showDots = data.length <= 60;

  svg.innerHTML = `
    <g class="grid">${yt.map((v) => `<line x1="${m.left}" x2="${W - m.right}" y1="${y(v)}" y2="${y(v)}"/>`).join("")}</g>
    <g class="axis">
      ${yt.map((v) => `<text x="${m.left - 8}" y="${y(v) + 4}" text-anchor="end">${fmt(v)}</text>`).join("")}
      ${xt.map((t, i) => `<text x="${x(t)}" y="${H - 6}" text-anchor="${i === 0 ? "start" : i === xt.length - 1 ? "end" : "middle"}">${xLabel(t)}</text>`).join("")}
    </g>
    ${goal != null ? `<line class="goal" x1="${m.left}" x2="${W - m.right}" y1="${y(goal)}" y2="${y(goal)}"/>
      <text class="goal-label" x="${W - m.right}" y="${y(goal) - 5}" text-anchor="end">Goal ${fmt(goal)} ${wUnit()}</text>` : ""}
    <path class="line" d="${path}"/>
    ${showDots ? data.map((d) => `<circle class="pt" cx="${x(d.t)}" cy="${y(d.v)}" r="4"/>`).join("") : ""}
    <line class="cross" id="cross" y1="${m.top}" y2="${m.top + ih}" visibility="hidden"/>
    <circle class="hover-pt" id="hoverPt" r="5" visibility="hidden"/>
    <rect id="hit" x="${m.left - 10}" y="0" width="${iw + 20}" height="${H}" fill="transparent"/>
  `;

  const cross = svg.querySelector("#cross");
  const hoverPt = svg.querySelector("#hoverPt");
  const hit = svg.querySelector("#hit");

  const showAt = (clientX) => {
    const rect = svg.getBoundingClientRect();
    const px = ((clientX - rect.left) / rect.width) * W;
    let best = data[0];
    for (const d of data) if (Math.abs(x(d.t) - px) < Math.abs(x(best.t) - px)) best = d;
    const cx = x(best.t), cy = y(best.v);
    cross.setAttribute("x1", cx); cross.setAttribute("x2", cx); cross.setAttribute("visibility", "visible");
    hoverPt.setAttribute("cx", cx); hoverPt.setAttribute("cy", cy); hoverPt.setAttribute("visibility", "visible");
    const i = data.indexOf(best);
    const prev = data[i - 1];
    const diff = prev ? best.v - prev.v : null;
    tip.innerHTML = `<b>${fmt(best.v)} ${wUnit()}</b><br>${shortDate(best.date, true)}${
      diff != null && Math.abs(diff) >= 0.05 ? ` · ${diff > 0 ? "+" : "−"}${fmt(Math.abs(diff))}` : ""}`;
    tip.hidden = false;
    const scale = rect.width / W;
    const left = Math.min(Math.max(cx * scale, 60), rect.width - 60);
    tip.style.left = `${left}px`;
    tip.style.top = `${cy * scale - 12}px`;
  };
  const hide = () => {
    cross.setAttribute("visibility", "hidden");
    hoverPt.setAttribute("visibility", "hidden");
    tip.hidden = true;
  };
  hit.addEventListener("pointermove", (e) => showAt(e.clientX));
  hit.addEventListener("pointerdown", (e) => showAt(e.clientX));
  hit.addEventListener("pointerleave", hide);
}

// ======================================================================
// STEPS
// ======================================================================
const stepsForm = $("#stepsForm");
let stepsRange = "30";
let showAllSteps = false;
const fmtInt = (n) => Math.round(n).toLocaleString();

function syncStepsFormForDate() {
  const date = stepsForm.elements.date.value;
  const v = state.steps[date];
  stepsForm.elements.steps.value = v != null ? v : "";
  $("#stepsFormHint").textContent = v != null
    ? `Already logged for ${shortDate(date, true)}. Saving will replace it.`
    : "";
}
stepsForm.elements.date.addEventListener("change", syncStepsFormForDate);

stepsForm.addEventListener("submit", (ev) => {
  ev.preventDefault();
  const date = stepsForm.elements.date.value;
  const v = num(stepsForm.elements.steps.value);
  if (!date || v == null || v < 0) return;
  commit({ t: "steps.set", date, steps: Math.round(v) });
  render();
});

$("#stepsRangeSeg").addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-range]");
  if (!b) return;
  stepsRange = b.dataset.range;
  renderSteps();
});

$("#stepsHistory").addEventListener("click", (ev) => {
  if (ev.target.closest("#toggleStepsHistory")) {
    showAllSteps = !showAllSteps;
    renderSteps();
    return;
  }
  const del = ev.target.closest("[data-delete-steps]");
  if (!del) return;
  const date = del.dataset.deleteSteps;
  if (confirm(`Delete the step count for ${shortDate(date, true)}?`)) {
    commit({ t: "steps.del", date });
    render();
  }
});

function renderSteps() {
  if (!stepsForm.elements.date.value) stepsForm.elements.date.value = todayKey();
  syncStepsFormForDate();
  $$("#stepsRangeSeg button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.range === stepsRange)));

  const goal = Number(state.prefs.stepGoal) || 0;
  const today = todayKey();

  // ---- Today ----
  const t = state.steps[today] || 0;
  const pct = goal ? (t / goal) * 100 : 0;
  const met = goal && t >= goal;
  $("#stepsToday").innerHTML = `
    <div class="macro">
      <div class="macro-head">
        <span class="name"><span class="big-num">${fmtInt(t)}</span> steps</span>
        <span class="nums">${goal ? `${Math.round(pct)}% of ${fmtInt(goal)}${met ? " · Goal reached!" : ` · ${fmtInt(goal - t)} to go`}` : "No daily goal set"}</span>
      </div>
      <div class="bar" role="progressbar" aria-label="Steps today" aria-valuenow="${Math.round(pct)}" aria-valuemin="0" aria-valuemax="100">
        <div class="fill" style="width:${Math.min(pct, 100)}%; background-color:var(--accent)"></div>
      </div>
    </div>`;

  // ---- Range: every calendar day from start to today ----
  const n = Number(stepsRange);
  const daysInRange = Array.from({ length: n }, (_, i) => shiftDay(today, i - n + 1));
  const logged = daysInRange.filter((d) => state.steps[d] != null).map((d) => ({ date: d, v: state.steps[d] }));

  // Streak: consecutive goal-met days ending today (or yesterday if today isn't logged/met yet)
  let streak = 0;
  if (goal) {
    let d = (state.steps[today] || 0) >= goal ? today : shiftDay(today, -1);
    while ((state.steps[d] || 0) >= goal) { streak++; d = shiftDay(d, -1); }
  }

  const tiles = [];
  if (logged.length) {
    const avg = logged.reduce((a, p) => a + p.v, 0) / logged.length;
    const best = logged.reduce((a, p) => (p.v > a.v ? p : a));
    tiles.push(`<div class="tile"><div class="label">Daily average</div>
      <div class="value">${fmtInt(avg)}</div><div class="sub">${logged.length} day${logged.length === 1 ? "" : "s"} logged</div></div>`);
    tiles.push(`<div class="tile"><div class="label">Best day</div>
      <div class="value">${fmtInt(best.v)}</div><div class="sub">${shortDate(best.date)}</div></div>`);
    if (goal) {
      const hit = logged.filter((p) => p.v >= goal).length;
      tiles.push(`<div class="tile"><div class="label">Goal met</div>
        <div class="value">${hit} <small>of ${logged.length} days</small></div></div>`);
    }
  }
  if (goal) {
    tiles.push(`<div class="tile"><div class="label">Current streak</div>
      <div class="value">${streak} <small>day${streak === 1 ? "" : "s"}</small></div></div>`);
  }
  $("#stepsStats").innerHTML = tiles.join("");

  const hasChart = logged.length > 0;
  $("#stepsChartWrap").hidden = !hasChart;
  $("#emptySteps").hidden = hasChart;
  if (hasChart) drawStepsChart(daysInRange, goal);

  // ---- History (newest first) ----
  const hist = Object.keys(state.steps).sort().reverse();
  const shown = showAllSteps ? hist : hist.slice(0, HISTORY_PREVIEW);
  const moreBtn = hist.length > HISTORY_PREVIEW
    ? `<li class="more-row"><button class="link-btn" id="toggleStepsHistory">${
        showAllSteps ? "Show fewer" : `Show all ${hist.length} days`}</button></li>` : "";
  $("#stepsHistory").innerHTML = (hist.length ? shown.map((d) => {
    const v = state.steps[d];
    return `
      <li class="entry">
        <div>
          <div class="title">${fmtInt(v)} steps${goal && v >= goal ? `<span class="tag">Goal met</span>` : ""}</div>
          <div class="detail">${fromKey(d).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" })}</div>
        </div>
        <div class="entry-actions">
          <button class="icon-btn small" data-delete-steps="${d}" title="Delete" aria-label="Delete">✕</button>
        </div>
      </li>`;
  }).join("") : `<li class="muted">No steps logged yet.</li>`) + moreBtn;
}

function drawStepsChart(days, goal) {
  const svg = $("#stepsChart");
  const tip = $("#stepsTip");
  const W = svg.clientWidth || 600, H = 240;
  const m = { top: 14, right: 16, bottom: 26, left: 48 };
  const iw = W - m.left - m.right, ih = H - m.top - m.bottom;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);

  const data = days.map((d) => ({ date: d, v: state.steps[d] }));
  const maxV = Math.max(goal || 0, ...data.map((d) => d.v || 0), 1000);
  const yt = niceTicks(0, maxV * 1.08, 4).filter((v) => v >= 0);
  const y1 = yt[yt.length - 1];
  const y = (v) => m.top + ih - (v / y1) * ih;

  const slot = iw / data.length;
  const gap = Math.max(2, slot * 0.25);           // keep a visible gap between bars
  const bw = Math.max(2, Math.min(slot - gap, 36));
  const cx = (i) => m.left + slot * i + slot / 2;

  // Rounded top corners only (bars stay anchored square on the baseline)
  const barPath = (i, v) => {
    const x0 = cx(i) - bw / 2, top = y(v), base = y(0);
    const r = Math.min(4, bw / 2, base - top);
    return `M${x0},${base}V${top + r}Q${x0},${top} ${x0 + r},${top}H${x0 + bw - r}Q${x0 + bw},${top} ${x0 + bw},${top + r}V${base}Z`;
  };

  // X labels: about 6, always including the last day
  const every = data.length <= 7 ? 1 : Math.ceil(data.length / 6);
  const xLabels = data.map((d, i) => ({ d, i })).filter(({ i }) => (data.length - 1 - i) % every === 0);
  const fmtTick = (v) => (v >= 1000 ? `${fmt(v / 1000)}k` : String(v));

  svg.innerHTML = `
    <g class="grid">${yt.map((v) => `<line x1="${m.left}" x2="${W - m.right}" y1="${y(v)}" y2="${y(v)}"/>`).join("")}</g>
    <g class="axis">
      ${yt.map((v) => `<text x="${m.left - 8}" y="${y(v) + 4}" text-anchor="end">${fmtTick(v)}</text>`).join("")}
      ${xLabels.map(({ d, i }) => `<text x="${cx(i)}" y="${H - 6}" text-anchor="middle">${
        data.length <= 7 ? fromKey(d.date).toLocaleDateString(undefined, { weekday: "short" }) : shortDate(d.date)}</text>`).join("")}
    </g>
    <g>${data.map((d, i) => (d.v ? `<path class="step-bar" data-i="${i}" d="${barPath(i, d.v)}"/>` : "")).join("")}</g>
    ${goal ? `<line class="goal" x1="${m.left}" x2="${W - m.right}" y1="${y(goal)}" y2="${y(goal)}"/>
      <text class="goal-label" x="${W - m.right}" y="${y(goal) - 5}" text-anchor="end">Goal ${fmtInt(goal)}</text>` : ""}
    <rect id="stepsHit" x="${m.left}" y="0" width="${iw}" height="${H}" fill="transparent"/>
  `;

  const bars = svg.querySelectorAll(".step-bar");
  const hit = svg.querySelector("#stepsHit");
  const showAt = (clientX) => {
    const rect = svg.getBoundingClientRect();
    const px = ((clientX - rect.left) / rect.width) * W;
    const i = Math.min(data.length - 1, Math.max(0, Math.floor((px - m.left) / slot)));
    const d = data[i];
    bars.forEach((b) => b.classList.toggle("dim", Number(b.dataset.i) !== i));
    tip.innerHTML = `<b>${d.v != null ? `${fmtInt(d.v)} steps` : "Not logged"}</b><br>${
      fromKey(d.date).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })}${
      d.v != null && goal ? ` · ${Math.round((d.v / goal) * 100)}% of goal` : ""}`;
    tip.hidden = false;
    const scale = rect.width / W;
    tip.style.left = `${Math.min(Math.max(cx(i) * scale, 70), rect.width - 70)}px`;
    tip.style.top = `${y(Math.max(d.v || 0, 0)) * scale - 10}px`;
  };
  const hide = () => { bars.forEach((b) => b.classList.remove("dim")); tip.hidden = true; };
  hit.addEventListener("pointermove", (e) => showAt(e.clientX));
  hit.addEventListener("pointerdown", (e) => showAt(e.clientX));
  hit.addEventListener("pointerleave", hide);
}

window.addEventListener("resize", () => {
  if (currentPage === "weight") renderWeight();
  if (currentPage === "steps") renderSteps();
});

// ======================================================================
// SETTINGS
// ======================================================================
const settingsDialog = $("#settingsDialog");
const settingsForm = $("#settingsForm");

function updateMacroCalsHint() {
  const f = settingsForm.elements;
  const fromMacros = (Number(f.protein.value) || 0) * 4 + (Number(f.carbs.value) || 0) * 4 + (Number(f.fat.value) || 0) * 9;
  $("#macroCals").textContent = `Your macro targets add up to about ${fmt(fromMacros, 0)} kcal (4 kcal/g protein & carbs, 9 kcal/g fat).`;
}

let settingsWeightUnit = null; // unit the goal field is currently shown in
$("#openSettings").addEventListener("click", () => {
  const f = settingsForm.elements;
  for (const m of MACROS) f[m.key].value = state.targets[m.key];
  f.weightUnit.value = wUnit();
  f.distUnit.value = dUnit();
  settingsWeightUnit = wUnit();
  showGoalInSettings(state.prefs.goalWeightKg);
  f.stepGoal.value = state.prefs.stepGoal || "";
  updateMacroCalsHint();
  settingsDialog.showModal();
});
settingsForm.addEventListener("input", updateMacroCalsHint);

// The goal field shows a rounded value; remember the exact kg behind it so that
// switching units back and forth (without editing) doesn't drift the goal.
let goalShown = { text: "", kg: null };
function showGoalInSettings(kg) {
  const u = settingsForm.elements.weightUnit.value;
  const text = kg ? (Math.round((u === "lb" ? kg / KG_PER_LB : kg) * 10) / 10).toString() : "";
  settingsForm.elements.goalWeight.value = text;
  goalShown = { text, kg: kg || null };
}
function goalKgFromSettings() {
  const f = settingsForm.elements;
  if (f.goalWeight.value === goalShown.text) return goalShown.kg; // untouched
  const v = num(f.goalWeight.value);
  if (v == null || v <= 0) return null;
  return settingsWeightUnit === "lb" ? v * KG_PER_LB : v;
}

settingsForm.elements.weightUnit.addEventListener("change", () => {
  const kg = goalKgFromSettings();       // interpreted in the previous unit
  settingsWeightUnit = settingsForm.elements.weightUnit.value;
  showGoalInSettings(kg);                // redisplayed in the new unit
});

settingsForm.addEventListener("submit", () => {
  const f = settingsForm.elements;
  const targets = {};
  for (const m of MACROS) targets[m.key] = Number(f[m.key].value) || 0;
  commit({
    t: "settings",
    targets,
    prefs: {
      goalWeightKg: goalKgFromSettings(),
      stepGoal: Math.max(0, Math.round(Number(f.stepGoal.value) || 0)),
      weightUnit: f.weightUnit.value,
      distUnit: f.distUnit.value,
    },
  });
  render();
});

// ======================================================================
// Shared wiring
// ======================================================================
document.querySelectorAll("[data-close]").forEach((btn) =>
  btn.addEventListener("click", () => btn.closest("dialog").close()));

$("#prevDay").addEventListener("click", () => { currentDate = shiftDay(currentDate, -1); render(); });
$("#nextDay").addEventListener("click", () => { currentDate = shiftDay(currentDate, 1); render(); });
$("#goToday").addEventListener("click", () => { currentDate = todayKey(); render(); });

// ======================================================================
// Backup: export / import
// ======================================================================
function exportData() {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `fitness-tracker-backup-${todayKey()}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

$("#importFile").addEventListener("change", async (ev) => {
  const file = ev.target.files[0];
  ev.target.value = "";
  if (file) importText(await file.text());
});

function importText(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || !("targets" in parsed || "days" in parsed || "weights" in parsed || "steps" in parsed)) throw 0;
  } catch {
    alert("That file doesn't look like a Fitness Tracker backup.");
    return;
  }
  const n = (o) => Object.keys(o || {}).length;
  const msg = `Import this backup?\n\n${n(parsed.days)} days of meals, ${n(parsed.workouts)} days of workouts, ${n(parsed.weights)} weigh-ins, ${n(parsed.steps)} days of steps.\n\nThis REPLACES everything currently in the app, on all your devices.`;
  if (!confirm(msg)) return;
  commit({ t: "replace", data: normalizeState(parsed) });
  if (settingsDialog.open) settingsDialog.close();
  render();
}

$("#exportBtn").addEventListener("click", exportData);
$("#importBtn").addEventListener("click", () => $("#importFile").click());

// ======================================================================
// Sign-in
// ======================================================================
function showScreen(which) {
  $("#authScreen").hidden = which !== "auth";
  $("#setupScreen").hidden = which !== "setup";
  $("#appShell").hidden = which !== "app";
}

function startSession(user) {
  sync.userId = user.id;
  sync.email = user.email || "";
  localStorage.setItem(LAST_USER_KEY, JSON.stringify({ id: sync.userId, email: sync.email }));
  loadCache(sync.userId);
  replaceState(applyOps(sync.base, sync.pending));
  $("#accountEmail").textContent = sync.email;
  showScreen("app");
  showPage(location.hash.slice(1));
  updateSyncStatus();
  scheduleSync(0);
}

$("#authForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const f = ev.target.elements;
  const msg = $("#authMsg");
  const btn = f.submit;
  msg.textContent = "";
  btn.disabled = true;
  btn.textContent = "Signing in…";
  try {
    const { data, error } = await sb.auth.signInWithPassword({
      email: f.email.value.trim(),
      password: f.password.value,
    });
    if (error) throw error;
    f.password.value = "";
    startSession(data.user);
  } catch (err) {
    const m = err.message || "";
    msg.textContent = /invalid/i.test(m) ? "Wrong email or password."
      : !navigator.onLine ? "You're offline. Connect to the internet to sign in."
      : /fetch|network/i.test(m) ? "Couldn't reach the database. Check your internet connection (or the settings in config.js)."
      : m || "Couldn't sign in.";
  } finally {
    btn.disabled = false;
    btn.textContent = "Sign in";
  }
});

$("#signOutBtn").addEventListener("click", async () => {
  const n = sync.pending.length;
  if (n && !confirm(`${n} change${n === 1 ? " hasn't" : "s haven't"} synced yet and will be lost if you sign out now. Sign out anyway?`)) return;
  if (!n && !confirm("Sign out of Fitness Tracker on this device?")) return;
  localStorage.removeItem(cacheKey(sync.userId));
  localStorage.removeItem(LAST_USER_KEY);
  try { await sb?.auth.signOut(); } catch { /* offline: local sign-out still happens */ }
  location.reload();
});

// ======================================================================
// Startup
// ======================================================================
async function init() {
  window.addEventListener("hashchange", () => showPage(location.hash.slice(1)));

  // Test harness hook: run against an in-memory server without signing in.
  if (window.__testRemote && window.__testUser) { startSession(window.__testUser); return; }

  const cfg = window.APP_CONFIG || {};
  const configured = cfg.supabaseUrl && cfg.supabaseKey && !/YOUR_/.test(cfg.supabaseUrl + cfg.supabaseKey);
  if (!configured || !window.supabase) { showScreen("setup"); return; }

  sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
  });

  let session = null;
  try { session = (await sb.auth.getSession()).data.session; } catch { /* offline */ }

  if (session) {
    startSession(session.user);
  } else {
    // Offline with an expired login: keep working from this device's copy;
    // changes sync after the next sign-in.
    let last = null;
    try { last = JSON.parse(localStorage.getItem(LAST_USER_KEY)); } catch { /* none */ }
    if (last && !navigator.onLine) startSession(last);
    else showScreen("auth");
  }

  sb.auth.onAuthStateChange((event) => {
    if (event === "SIGNED_OUT" && sync.userId && navigator.onLine) location.reload();
  });
}

// ---- Updates ----
// When a new version is published, the new service worker takes over and the
// page reloads into it -- but never while someone is typing or has a form open.
if ("serviceWorker" in navigator && window.isSecureContext && location.protocol !== "file:") {
  const hadController = !!navigator.serviceWorker.controller;
  let reloading = false;
  const reloadWhenIdle = () => {
    if (reloading) return;
    const a = document.activeElement;
    const busy = document.querySelector("dialog[open]") || (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName));
    if (busy && !document.hidden) { setTimeout(reloadWhenIdle, 3000); return; }
    reloading = true;
    location.reload();
  };
  navigator.serviceWorker.addEventListener("controllerchange", () => { if (hadController) reloadWhenIdle(); });
  navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).then((reg) => {
    // Phones often resume the app instead of reopening it: check for updates then too.
    document.addEventListener("visibilitychange", () => { if (!document.hidden) reg.update().catch(() => {}); });
    setInterval(() => reg.update().catch(() => {}), 30 * 60 * 1000);
  }).catch((e) => console.warn("Service worker:", e));
}
$("#appVersion").textContent = `Version ${APP_VERSION}`;

init();
