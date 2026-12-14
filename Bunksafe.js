"use strict";

const STORAGE_KEY = "bunksafe-lpu-v1";
const DEFAULT_TARGET = 75;
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const state = loadState();
let undoSnapshot = null;
let toastTimer = null;

const $ = selector => document.querySelector(selector);
// Pages only contain some of the sections, so every lookup/listener must tolerate a missing element.
const on = (selector, type, handler) => { const el = $(selector); if (el) el.addEventListener(type, handler); };
const list = $("#subject-list");
const todayList = $("#today-list");
const dialog = $("#subject-dialog");
const form = $("#subject-form");

function clamp(value, min, max) { return Math.min(max, Math.max(min, value)); }
function makeId() { return globalThis.crypto?.randomUUID?.() || `subject-${Date.now()}-${Math.random().toString(16).slice(2)}`; }
function classCount(subject) { return subject.attended + subject.missed; }
function rawPercent(subject) { const delivered = classCount(subject); return delivered ? subject.attended / delivered * 100 : null; }
function projectedPercent(subject) { const delivered = classCount(subject); return delivered ? (subject.attended + subject.dl) / delivered * 100 : null; }
function escapeHTML(value) { return String(value).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]); }

function normalizeSubject(item) {
  const attended = Math.max(0, Math.floor(Number(item.attended) || 0));
  const missed = Math.max(0, Math.floor(Number(item.missed) || 0));
  const dl = clamp(Math.floor(Number(item.dl) || 0), 0, missed);
  const schedule = {};
  for (let day = 1; day <= 6; day++) {
    const count = item.schedule && typeof item.schedule === "object"
      ? Number(item.schedule[day] ?? item.schedule[String(day)] ?? 0)
      : (Array.isArray(item.days) && item.days.map(Number).includes(day) ? 1 : 0);
    schedule[day] = clamp(Math.floor(count) || 0, 0, 8);
  }
  return { id: String(item.id || makeId()), name: String(item.name || "Untitled subject").slice(0, 60), code: String(item.code || "").slice(0, 20), attended, missed, dl, schedule };
}
function defaultState() {
  return { subjects: [], target: DEFAULT_TARGET, theme: "light", dailyMarks: {}, remainingWeeks: "", plannedAbsences: {}, forecastDays: 4, holidays: [] };
}
function normalizeHolidays(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const clean = [];
  list.forEach(item => {
    const date = String(item && item.date || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(new Date(`${date}T12:00:00`).getTime()) || seen.has(date)) return;
    seen.add(date);
    clean.push({ date, label: String(item.label || "").trim().slice(0, 40) });
  });
  return clean.sort((a, b) => a.date.localeCompare(b.date)).slice(0, 400);
}
// Turns any saved or imported object into a complete, safe state object.
function sanitizeState(saved) {
  if (Array.isArray(saved)) return { ...defaultState(), subjects: saved.map(normalizeSubject) };
  if (!saved || typeof saved !== "object") return defaultState();
  return {
    subjects: Array.isArray(saved.subjects) ? saved.subjects.map(normalizeSubject) : [],
    target: clamp(Number(saved.target) || DEFAULT_TARGET, 1, 100),
    theme: saved.theme === "dark" ? "dark" : "light",
    dailyMarks: saved.dailyMarks && typeof saved.dailyMarks === "object" ? saved.dailyMarks : {},
    remainingWeeks: saved.remainingWeeks ?? "",
    plannedAbsences: saved.plannedAbsences && typeof saved.plannedAbsences === "object" ? saved.plannedAbsences : {},
    forecastDays: clamp(Math.floor(Number(saved.forecastDays) || 4), 1, 365),
    holidays: normalizeHolidays(saved.holidays)
  };
}
function loadState() {
  try { return sanitizeState(JSON.parse(localStorage.getItem(STORAGE_KEY) || "null")); }
  catch { return defaultState(); }
}
function dateKeyOf(date) { return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`; }
function holidayOn(key) { return state.holidays.find(holiday => holiday.date === key) || null; }
// Counts a subject's classes over the next `days` days (starting tomorrow), skipping holidays.
function futureClassSummary(subject, days) {
  const start = new Date();
  start.setHours(12, 0, 0, 0);
  let classes = 0;
  let skipped = 0;
  for (let offset = 1; offset <= days; offset++) {
    const date = new Date(start);
    date.setDate(start.getDate() + offset);
    const weekday = date.getDay();
    if (weekday < 1 || weekday > 6) continue;
    const count = subject.schedule[weekday] || 0;
    if (holidayOn(dateKeyOf(date))) skipped += count; else classes += count;
  }
  return { classes, skipped };
}
function persist() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); }
  catch { showToast("Browser storage is unavailable. Your latest changes may not persist."); }
}
function snapshot() { return JSON.parse(JSON.stringify(state)); }
function change(message, action) {
  undoSnapshot = snapshot();
  action();
  persist();
  render();
  showToast(message, true);
}

// Work out the maximum future absences using the projected attended count
// (regular attendance plus Duty Leave credits) and the current delivered total.
// Below target, solve (credited + n) / (delivered + n) >= target for n.
function predict(subject) {
  const delivered = classCount(subject);
  const target = state.target / 100;
  const credited = subject.attended + subject.dl;
  const current = projectedPercent(subject);
  if (delivered === 0) return "Log the first class to see your forecast.";
  if (current >= state.target) {
    if (target === 1) return "At a 100% target, every future class must be attended.";
    const canMiss = Math.max(0, Math.floor((credited / target - delivered) + 1e-9));
    return canMiss === 0
      ? "Attend the next class to keep your target safe."
      : `You can miss <strong>${canMiss}</strong> more ${canMiss === 1 ? "class" : "classes"} and stay at ${state.target}%.`;
  }
  if (target === 1) return "A 100% target cannot be recovered after an absence.";
  const needed = Math.ceil(((target * delivered - credited) / (1 - target)) - 1e-10);
  return `Attend the next <strong>${needed}</strong> ${needed === 1 ? "class" : "classes"} straight to reach ${state.target}%.`;
}
function attendanceStatus(subject) {
  const rate = projectedPercent(subject);
  if (rate === null) return { label: "No classes yet", key: "empty" };
  if (rate < state.target) return { label: "DL-adjusted shortage", key: "shortage" };
  if (rate < Math.min(100, state.target + 5)) return { label: "DL-adjusted borderline", key: "borderline" };
  return { label: "DL-adjusted safe", key: "safe" };
}
function subjectMark(index) { return `mark-${index % 4}`; }

function render() {
  document.documentElement.classList.toggle("dark-theme", state.theme === "dark");
  document.body.classList.toggle("dark-theme", state.theme === "dark");
  const themeToggle = $("#theme-toggle");
  if (themeToggle) {
    themeToggle.innerHTML = state.theme === "dark" ? "<span aria-hidden='true'>☀</span>" : "<span aria-hidden='true'>☾</span>";
    themeToggle.setAttribute("aria-label", state.theme === "dark" ? "Switch to light theme" : "Switch to dark theme");
  }
  const globalTarget = $("#global-target");
  if (globalTarget) {
    const preset = [65, 75, 80].includes(state.target) ? String(state.target) : "custom";
    globalTarget.value = preset;
    $("#custom-target").hidden = preset !== "custom";
    $("#custom-percent").hidden = preset !== "custom";
    $("#custom-target").value = state.target;
  }
  const targetLegend = $("#target-legend");
  if (targetLegend) targetLegend.textContent = `Target: ${state.target}%`;
  const targetMarker = $("#target-marker");
  if (targetMarker) targetMarker.style.left = `${state.target}%`;
  renderSummary();
  renderPlanner();
  renderSubjectForecast();
  renderHolidays();
  renderSubjects();
  renderToday();
}
function renderSummary() {
  if (!$("#overall-rate")) return;
  const attended = state.subjects.reduce((sum, subject) => sum + subject.attended, 0);
  const delivered = state.subjects.reduce((sum, subject) => sum + classCount(subject), 0);
  const dl = state.subjects.reduce((sum, subject) => sum + subject.dl, 0);
  const rate = delivered ? attended / delivered * 100 : null;
  $("#overall-rate").textContent = rate === null ? "—" : `${rate.toFixed(1)}%`;
  $("#overall-caption").textContent = rate === null ? "Add a class to see your average" : `Weighted across ${state.subjects.length} ${state.subjects.length === 1 ? "subject" : "subjects"}`;
  $("#attended-total").textContent = attended;
  $("#delivered-total").textContent = delivered;
  $("#dl-total").textContent = dl;
  $("#overall-fill").style.width = `${rate === null ? 0 : clamp(rate, 0, 100)}%`;
  $("#overall-track").setAttribute("aria-valuenow", String(rate === null ? 0 : Math.round(rate)));
}
function renderPlanner() {
  const weeksInput = $("#weeks-left");
  if (!weeksInput) return;
  if (document.activeElement !== weeksInput) weeksInput.value = state.remainingWeeks;
  const output = $("#planner-output");
  const subjectList = $("#planner-subjects");
  subjectList.innerHTML = "";
  const weeks = Number(state.remainingWeeks);
  if (!state.remainingWeeks || !Number.isFinite(weeks) || weeks <= 0 || weeks > 52) {
    output.innerHTML = '<span class="planner-spark" aria-hidden="true">✦</span><span>Enter your remaining weeks to see an estimate.</span>';
    subjectList.innerHTML = '<div class="planner-empty">Subject estimates will appear here after you enter weeks remaining.</div>';
    return;
  }
  if (!state.subjects.length) {
    output.innerHTML = '<span class="planner-spark" aria-hidden="true">✦</span><span>Add subjects and weekly schedules to plan the end of your semester.</span>';
    subjectList.innerHTML = '<div class="planner-empty">Add a subject and schedule its weekly classes to begin planning.</div>';
    return;
  }
  const plans = state.subjects.map(subject => {
    const weeklyClasses = Object.values(subject.schedule).reduce((weekly, count) => weekly + count, 0);
    const holidaySkipped = futureClassSummary(subject, Math.round(weeks * 7)).skipped;
    const futureClasses = Math.max(0, Math.round(weeklyClasses * weeks) - holidaySkipped);
    const planned = Math.max(0, Math.floor(Number(state.plannedAbsences[subject.id]) || 0));
    const missed = Math.min(planned, futureClasses);
    return { subject, futureClasses, missed };
  });
  const futureClasses = plans.reduce((sum, plan) => sum + plan.futureClasses, 0);
  const missed = plans.reduce((sum, plan) => sum + plan.missed, 0);
  const delivered = state.subjects.reduce((sum, subject) => sum + classCount(subject), 0);
  const attended = state.subjects.reduce((sum, subject) => sum + subject.attended, 0);
  const dl = state.subjects.reduce((sum, subject) => sum + subject.dl, 0);
  const finalTotal = delivered + futureClasses;
  const rawFinish = finalTotal ? (attended + futureClasses - missed) / finalTotal * 100 : null;
  const dlFinish = finalTotal ? (attended + dl + futureClasses - missed) / finalTotal * 100 : null;
  output.innerHTML = rawFinish === null
    ? '<span class="planner-spark" aria-hidden="true">✦</span><span>Enter a weekly schedule for at least one subject to estimate remaining classes.</span>'
    : `<span class="planner-spark" aria-hidden="true">✦</span><span><strong>${futureClasses}</strong> scheduled classes remain across your subjects, with <strong>${missed}</strong> planned absences. Estimated combined finish: <strong>${rawFinish.toFixed(1)}% raw</strong> and <strong>${dlFinish.toFixed(1)}% with current DL credit</strong>. Target: ${state.target}%.</span>`;

  plans.forEach(({ subject, futureClasses: future, missed: planned }) => {
    const totalAtEnd = classCount(subject) + future;
    const raw = totalAtEnd ? (subject.attended + future - planned) / totalAtEnd * 100 : null;
    const adjusted = totalAtEnd ? (subject.attended + subject.dl + future - planned) / totalAtEnd * 100 : null;
    const card = document.createElement("article");
    card.className = "planner-subject-card";
    const heading = document.createElement("div");
    heading.className = "planner-subject-heading";
    const name = document.createElement("strong");
    name.textContent = subject.name;
    const code = document.createElement("span");
    code.textContent = subject.code || "Subject";
    heading.append(name, code);
    const metrics = document.createElement("div");
    metrics.className = "planner-subject-metrics";
    const metric = (label, value, color = "") => {
      const box = document.createElement("div");
      box.className = "planner-metric";
      const number = document.createElement("strong");
      if (color) number.classList.add(color);
      number.textContent = value;
      const caption = document.createElement("span");
      caption.textContent = label;
      box.append(number, caption);
      return box;
    };
    metrics.append(
      metric("Classes left", String(future)),
      metric("Finish · raw", raw === null ? "—" : `${raw.toFixed(1)}%`, "metric-raw"),
      metric("Finish · with DL", adjusted === null ? "—" : `${adjusted.toFixed(1)}%`, "metric-dl")
    );
    const absenceLabel = document.createElement("label");
    absenceLabel.className = "planner-absence-label";
    absenceLabel.textContent = "Classes you plan to miss in this subject";
    const input = document.createElement("input");
    input.className = "planner-miss-input";
    input.type = "number";
    input.min = "0";
    input.max = String(future);
    input.step = "1";
    input.value = String(planned);
    input.dataset.subjectId = subject.id;
    input.setAttribute("aria-label", `Planned absences for ${subject.name}, up to ${future} classes`);
    input.disabled = future === 0;
    absenceLabel.append(input);
    card.append(heading, metrics, absenceLabel);
    subjectList.append(card);
  });
}
function renderSubjectForecast() {
  const container = $("#subject-forecasts");
  if (!container) return;
  const daysInput = $("#forecast-days");
  const horizon = Number(state.forecastDays);
  if (document.activeElement !== daysInput) daysInput.value = state.forecastDays;
  container.innerHTML = "";
  if (!Number.isInteger(horizon) || horizon < 1 || horizon > 365) {
    container.innerHTML = '<div class="forecast-empty">Enter a number of days from 1 to 365.</div>';
    return;
  }
  if (!state.subjects.length) {
    container.innerHTML = '<div class="forecast-empty">Add subjects and weekly class days on the <a href="subjects.html">My subjects</a> page to see their forecasts.</div>';
    return;
  }
  state.subjects.forEach(subject => {
    const { classes: futureClasses, skipped } = futureClassSummary(subject, horizon);
    const delivered = classCount(subject);
    const totalAtEnd = delivered + futureClasses;
    // Headline uses Duty Leave credit so it matches the subject cards; raw is shown beside it.
    const predicted = totalAtEnd ? (subject.attended + subject.dl) / totalAtEnd * 100 : null;
    const predictedRaw = totalAtEnd ? subject.attended / totalAtEnd * 100 : null;
    const current = projectedPercent(subject);
    const statusKey = predicted === null ? "empty" : predicted < state.target ? "shortage" : predicted < Math.min(100, state.target + 5) ? "borderline" : "safe";
    const skipNote = skipped ? ` · ${skipped} holiday ${skipped === 1 ? "class" : "classes"} skipped` : "";
    const card = document.createElement("article");
    card.className = "short-forecast-card";
    const header = document.createElement("div");
    header.className = "short-forecast-title";
    const name = document.createElement("span");
    name.textContent = subject.name;
    const code = document.createElement("small");
    code.textContent = subject.code || "Subject";
    header.append(name, code);
    const result = document.createElement("div");
    result.className = "short-forecast-result";
    result.textContent = predicted === null ? "—" : `${predicted.toFixed(1)}%`;
    if (predicted !== null) {
      const tag = document.createElement("small");
      tag.className = "forecast-dl";
      tag.textContent = " with DL";
      result.append(tag);
    }
    const description = document.createElement("div");
    description.className = "short-forecast-detail";
    if (futureClasses) description.textContent = `After being absent from ${futureClasses} scheduled ${futureClasses === 1 ? "class" : "classes"} · raw ${predictedRaw.toFixed(1)}% · now ${current.toFixed(1)}% with DL${skipNote}`;
    else description.textContent = predicted === null ? "No classes recorded or scheduled." : `No classes scheduled over these ${horizon} days · stays at ${current.toFixed(1)}% with DL${skipNote}.`;
    const badge = document.createElement("span");
    badge.className = `status-badge status-${statusKey}`;
    badge.textContent = predicted === null ? "No data" : statusKey === "safe" ? "Safe" : statusKey === "borderline" ? "Borderline" : "Shortage";
    card.append(header, result, description, badge);
    container.append(card);
  });
}
function renderSubjects() {
  if (!list) return;
  list.innerHTML = "";
  $("#empty-state").hidden = state.subjects.length > 0;
  $("#subject-count").textContent = state.subjects.length;
  state.subjects.forEach((subject, index) => {
    const delivered = classCount(subject);
    const raw = rawPercent(subject);
    const projected = projectedPercent(subject);
    const status = attendanceStatus(subject);
    const card = document.createElement("article");
    card.className = "subject-card";

    const header = document.createElement("div");
    header.className = "subject-header";
    const identity = document.createElement("div");
    identity.className = "subject-name-wrap";
    const mark = document.createElement("div");
    mark.className = `subject-mark ${subjectMark(index)}`;
    mark.setAttribute("aria-hidden", "true");
    mark.textContent = subject.name.trim().charAt(0).toUpperCase() || "?";
    const nameBox = document.createElement("div");
    nameBox.style.minWidth = "0";
    const name = document.createElement("div");
    name.className = "subject-name";
    name.textContent = subject.name;
    const meta = document.createElement("div");
    meta.className = "subject-meta";
    const weekly = DAYS.map((day, dayIndex) => subject.schedule[dayIndex + 1] ? `${day}${subject.schedule[dayIndex + 1] > 1 ? ` ×${subject.schedule[dayIndex + 1]}` : ""}` : "").filter(Boolean).join(", ") || "No schedule set";
    meta.textContent = [subject.code || "No course code", `${delivered} ${delivered === 1 ? "class" : "classes"}`, weekly].join(" · ");
    nameBox.append(name, meta);
    identity.append(mark, nameBox);

    const menu = document.createElement("div");
    menu.className = "subject-menu";
    const more = document.createElement("button");
    more.className = "more-button";
    more.type = "button";
    more.textContent = "⋯";
    more.setAttribute("aria-label", `Options for ${subject.name}`);
    more.setAttribute("aria-expanded", "false");
    const popover = document.createElement("div");
    popover.className = "menu-popover";
    popover.hidden = true;
    const edit = document.createElement("button");
    edit.type = "button";
    edit.textContent = "Edit subject";
    edit.addEventListener("click", () => openDialog(subject));
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "delete-option";
    remove.textContent = "Delete subject";
    remove.addEventListener("click", () => deleteSubject(subject.id));
    popover.append(edit, remove);
    more.addEventListener("click", event => {
      event.stopPropagation();
      document.querySelectorAll(".menu-popover").forEach(other => { if (other !== popover) other.hidden = true; });
      popover.hidden = !popover.hidden;
      more.setAttribute("aria-expanded", String(!popover.hidden));
    });
    menu.append(more, popover);
    header.append(identity, menu);

    const attendance = document.createElement("div");
    attendance.className = "attendance-row";
    const rate = document.createElement("div");
    rate.className = "rate-summary";
    rate.innerHTML = `<span class="percentage">${projected === null ? "—" : projected.toFixed(1)}</span><span class="percentage-label">% with DL</span><span class="raw-rate-inline">Raw: ${raw === null ? "—" : `${raw.toFixed(1)}%`}</span>`;
    const badge = document.createElement("span");
    badge.className = `status-badge status-${status.key}`;
    badge.textContent = status.label;
    attendance.append(rate, badge);

    const track = document.createElement("div");
    track.className = "attendance-track";
    track.setAttribute("role", "progressbar");
    track.setAttribute("aria-label", `${subject.name} raw attendance without Duty Leave credit`);
    track.setAttribute("aria-valuemin", "0");
    track.setAttribute("aria-valuemax", "100");
    track.setAttribute("aria-valuenow", String(raw === null ? 0 : Math.round(raw)));
    const fill = document.createElement("div");
    fill.className = `attendance-fill fill-${status.key}`;
    fill.style.width = `${raw === null ? 0 : clamp(raw, 0, 100)}%`;
    track.append(fill);

    const foot = document.createElement("div");
    foot.className = "subject-foot";
    foot.innerHTML = `<span>${subject.attended} attended · ${subject.missed} missed · ${subject.dl} DL</span><span>Target ${state.target}%</span>`;
    const projection = document.createElement("div");
    projection.className = "projection-row";
    projection.innerHTML = `<span class="projection-label">Progress line · raw, no DL</span><strong>${raw === null ? "—" : `${raw.toFixed(1)}%`}</strong>`;
    const predictor = document.createElement("div");
    predictor.className = "predictor";
    predictor.setAttribute("aria-label", "What-if attendance forecast");
    predictor.innerHTML = `✦ &nbsp;${predict(subject)}`;

    const actions = document.createElement("div");
    actions.className = "class-actions";
    const attendedButton = makeAction("✓", "Attended", `Log an attended class for ${subject.name}`, "log-attended", () => logClass(subject.id, true));
    const missedButton = makeAction("×", "Missed", `Log a missed class for ${subject.name}`, "log-missed", () => logClass(subject.id, false));
    actions.append(attendedButton, missedButton);

    const dlControls = document.createElement("div");
    dlControls.className = "dl-controls";
    const dlLabel = document.createElement("span");
    dlLabel.className = "dl-label";
    dlLabel.textContent = `Duty Leave simulator · ${subject.dl}`;
    const dlButtons = document.createElement("div");
    dlButtons.className = "dl-buttons";
    const removeDL = makeAction("−", "", `Remove a Duty Leave credit for ${subject.name}`, "dl-button", () => adjustDL(subject.id, -1));
    removeDL.disabled = subject.dl === 0;
    const addDL = makeAction("＋", "", `Add a Duty Leave credit for ${subject.name}`, "dl-button", () => adjustDL(subject.id, 1));
    addDL.disabled = subject.dl >= subject.missed;
    dlButtons.append(removeDL, addDL);
    dlControls.append(dlLabel, dlButtons);

    card.append(header, attendance, track, foot, projection, predictor, actions, dlControls);
    list.append(card);
  });
}
function makeAction(icon, text, label, className, handler) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.setAttribute("aria-label", label);
  button.innerHTML = `<span aria-hidden="true">${icon}</span>${text ? ` ${text}` : ""}`;
  button.addEventListener("click", handler);
  return button;
}
function renderToday() {
  const now = new Date();
  const weekday = now.getDay();
  const dayName = DAY_NAMES[weekday];
  const dayShort = DAYS[weekday - 1];
  const dateKey = dateKeyOf(now);
  const todayName = $("#today-name");
  if (todayName) todayName.textContent = dayName;
  const todayDate = $("#today-date");
  if (todayDate) todayDate.textContent = new Intl.DateTimeFormat(undefined, { month: "long", day: "numeric", year: "numeric" }).format(now);
  if (!todayList) return;
  todayList.innerHTML = "";
  const holiday = holidayOn(dateKey);
  const holidayBox = $("#today-holiday");
  if (holidayBox) {
    holidayBox.hidden = !holiday;
    if (holiday) holidayBox.textContent = `Today is a holiday${holiday.label ? ` — ${holiday.label}` : ""}. No classes to mark.`;
  }
  const scheduled = holiday ? [] : dayShort ? state.subjects.flatMap(subject => Array.from({ length: subject.schedule[weekday] || 0 }, (_, index) => ({ subject, session: index + 1 }))) : [];
  $("#today-empty").hidden = scheduled.length > 0 || Boolean(holiday);
  scheduled.forEach(({ subject, session }, index) => {
    const sessionKey = `${dateKey}|${subject.id}|${session}`;
    const markValue = state.dailyMarks[sessionKey];
    const card = document.createElement("article");
    card.className = "today-card";
    const identity = document.createElement("div");
    identity.className = "today-identity";
    const mark = document.createElement("div");
    mark.className = `today-mark ${subjectMark(index)}`;
    mark.setAttribute("aria-hidden", "true");
    mark.textContent = subject.name.trim().charAt(0).toUpperCase() || "?";
    const details = document.createElement("div");
    details.style.minWidth = "0";
    const name = document.createElement("div");
    name.className = "today-subject-name";
    name.textContent = subject.name;
    const code = document.createElement("div");
    code.className = "today-code";
    const sessionTotal = subject.schedule[weekday];
    const sessionStatus = markValue ? ` · Marked ${markValue}` : " · Not marked yet";
    code.textContent = `${subject.code || "Scheduled subject"} · Class ${session} of ${sessionTotal}${sessionStatus}`;
    details.append(name, code);
    identity.append(mark, details);
    const actions = document.createElement("div");
    actions.className = "today-actions";
    const attend = makeAction("+", "Attended", `Mark class ${session} of ${sessionTotal} for ${subject.name} attended`, "tiny-action attend", () => logClass(subject.id, true, sessionKey));
    const miss = makeAction("+", "Missed", `Mark class ${session} of ${sessionTotal} for ${subject.name} missed`, "tiny-action miss", () => logClass(subject.id, false, sessionKey));
    if (markValue) {
      attend.disabled = true;
      miss.disabled = true;
      attend.setAttribute("aria-label", `Class ${session} of ${sessionTotal} for ${subject.name} already marked ${markValue}`);
      miss.setAttribute("aria-label", `Class ${session} of ${sessionTotal} for ${subject.name} already marked ${markValue}`);
    }
    actions.append(attend, miss);
    card.append(identity, actions);
    todayList.append(card);
  });
}

function renderHolidays() {
  const listEl = $("#holiday-list");
  if (!listEl) return;
  const todayKey = dateKeyOf(new Date());
  const dateInput = $("#holiday-date");
  if (dateInput) dateInput.min = todayKey;
  const upcoming = state.holidays.filter(holiday => holiday.date >= todayKey);
  listEl.innerHTML = "";
  $("#holiday-empty").hidden = upcoming.length > 0;
  upcoming.forEach(holiday => {
    const pretty = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short" }).format(new Date(`${holiday.date}T12:00:00`));
    const chip = document.createElement("li");
    chip.className = "holiday-chip";
    const text = document.createElement("span");
    text.textContent = holiday.label ? `${pretty} · ${holiday.label}` : pretty;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "×";
    remove.setAttribute("aria-label", `Remove holiday on ${pretty}`);
    remove.addEventListener("click", () => removeHoliday(holiday.date));
    chip.append(text, remove);
    listEl.append(chip);
  });
}
function addHoliday(event) {
  event.preventDefault();
  const date = $("#holiday-date").value;
  const label = $("#holiday-label").value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { showToast("Pick a valid date."); return; }
  if (date < dateKeyOf(new Date())) { showToast("Pick today or a future date."); return; }
  if (holidayOn(date)) { showToast("That date is already on your holiday list."); return; }
  change("Holiday added", () => { state.holidays = normalizeHolidays([...state.holidays, { date, label }]); });
  $("#holiday-form").reset();
}
function removeHoliday(date) {
  change("Holiday removed", () => { state.holidays = state.holidays.filter(holiday => holiday.date !== date); });
}
function exportData() {
  const payload = { app: "bunksafe", version: 1, exportedAt: new Date().toISOString(), data: state };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `bunksafe-backup-${dateKeyOf(new Date())}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast("Backup downloaded.");
}
function importData(file) {
  if (!file) return;
  if (file.size > 2000000) { showToast("That file is too large to be a BunkSafe backup."); return; }
  const reader = new FileReader();
  reader.onerror = () => showToast("Could not read that file.");
  reader.onload = () => {
    let next;
    try {
      const parsed = JSON.parse(String(reader.result));
      const data = parsed && parsed.app === "bunksafe" && parsed.data ? parsed.data : parsed;
      const valid = Array.isArray(data) || (data && typeof data === "object" && Array.isArray(data.subjects));
      if (!valid) throw new Error("Not a BunkSafe backup");
      next = sanitizeState(data);
    } catch { showToast("That file isn't a valid BunkSafe backup."); return; }
    if (state.subjects.length && !window.confirm("Importing a backup replaces everything currently saved in this browser. Continue?")) return;
    change(`Imported ${next.subjects.length} ${next.subjects.length === 1 ? "subject" : "subjects"} from backup`, () => { Object.assign(state, next); });
  };
  reader.readAsText(file);
}

function openDialog(subject = null) {
  form.reset();
  $("#form-error").textContent = "";
  $("#subject-id").value = subject?.id || "";
  $("#subject-name").value = subject?.name || "";
  $("#course-code").value = subject?.code || "";
  $("#subject-attended").value = subject?.attended ?? 0;
  $("#subject-total").value = subject ? classCount(subject) : 0;
  $("#subject-dl").value = subject?.dl ?? 0;
  $("#dialog-title").textContent = subject ? "Edit subject" : "Add a subject";
  const weekSchedule = $("#week-schedule");
  weekSchedule.innerHTML = "";
  DAYS.forEach((day, index) => {
    const row = document.createElement("label");
    row.className = "schedule-day-row";
    row.htmlFor = `schedule-day-${index + 1}`;
    const text = document.createElement("span");
    text.textContent = day;
    const input = document.createElement("input");
    input.type = "number";
    input.id = `schedule-day-${index + 1}`;
    input.className = "schedule-count";
    input.dataset.day = String(index + 1);
    input.min = "0";
    input.max = "8";
    input.step = "1";
    input.value = subject?.schedule[index + 1] || 0;
    input.setAttribute("aria-label", `Number of ${subject ? subject.name + " " : ""}classes on ${day}`);
    row.append(text, input);
    weekSchedule.append(row);
  });
  dialog.showModal();
  $("#subject-name").focus();
}
function saveSubject(event) {
  event.preventDefault();
  const id = $("#subject-id").value;
  const name = $("#subject-name").value.trim();
  const code = $("#course-code").value.trim().toUpperCase();
  const attended = Number($("#subject-attended").value);
  const totalClasses = Number($("#subject-total").value);
  const dl = Number($("#subject-dl").value);
  const scheduleInputs = [...form.querySelectorAll(".schedule-count")];
  const scheduleValues = scheduleInputs.map(input => ({ day: Number(input.dataset.day), count: Number(input.value) }));
  const error = $("#form-error");
  if (!name) { error.textContent = "Enter a subject name."; return; }
  if (![attended, totalClasses, dl].every(value => Number.isInteger(value) && value >= 0)) { error.textContent = "Class and Duty Leave counts must be whole numbers at least zero."; return; }
  if (attended > totalClasses) { error.textContent = "Classes attended cannot be greater than total classes delivered."; return; }
  const missed = totalClasses - attended;
  if (attended + dl > attended + missed) { error.textContent = "Attended classes plus Duty Leave credits cannot exceed classes delivered."; return; }
  if (dl > missed) { error.textContent = "Duty Leave credits cannot be greater than missed classes."; return; }
  if (scheduleValues.some(item => !Number.isInteger(item.count) || item.count < 0 || item.count > 8)) { error.textContent = "Enter a whole number from 0 to 8 for each weekday."; return; }
  const schedule = Object.fromEntries(scheduleValues.map(item => [item.day, item.count]));
  const subject = { id: id || makeId(), name, code, attended, missed, dl, schedule };
  change(id ? `${name} updated` : `${name} added`, () => {
    const index = state.subjects.findIndex(item => item.id === id);
    if (index >= 0) state.subjects[index] = normalizeSubject(subject);
    else state.subjects.push(normalizeSubject(subject));
  });
  dialog.close();
}
function logClass(id, wasAttended, sessionKey = null) {
  const subject = state.subjects.find(item => item.id === id);
  if (!subject) return;
  if (sessionKey && state.dailyMarks[sessionKey]) return;
  change(wasAttended ? `Attended class logged for ${subject.name}` : `Missed class logged for ${subject.name}`, () => {
    if (wasAttended) {
      subject.attended++;
      // A new attended class reduces the remaining missed-class slots for DL credit.
      subject.dl = Math.min(subject.dl, subject.missed);
    } else subject.missed++;
    if (sessionKey) state.dailyMarks[sessionKey] = wasAttended ? "attended" : "missed";
  });
}
function adjustDL(id, amount) {
  const subject = state.subjects.find(item => item.id === id);
  if (!subject) return;
  const next = subject.dl + amount;
  if (next < 0 || next > subject.missed) return;
  change(next > subject.dl ? `Duty Leave credit added to ${subject.name}` : `Duty Leave credit removed from ${subject.name}`, () => { subject.dl = next; });
}
function deleteSubject(id) {
  const subject = state.subjects.find(item => item.id === id);
  if (!subject) return;
  change(`${subject.name} deleted`, () => {
    state.subjects = state.subjects.filter(item => item.id !== id);
    delete state.plannedAbsences[id];
  });
}
function showToast(message, canUndo = false) {
  $("#toast-message").textContent = message;
  $("#undo-button").hidden = !canUndo;
  const toast = $("#toast");
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), 5000);
}
function undo() {
  if (!undoSnapshot) return;
  Object.assign(state, undoSnapshot);
  undoSnapshot = null;
  persist();
  render();
  $("#undo-button").hidden = true;
  showToast("Last change undone");
}
function loadDemoData() {
  if (state.subjects.length) {
    showToast("Demo data is available on an empty dashboard. Remove your subjects first if you want to try it.");
    return;
  }
  const demo = [
    { id: "demo-cse310", name: "Data Structures", code: "CSE310", attended: 22, missed: 4, dl: 1, schedule: { 1: 2, 3: 1, 5: 1 } },
    { id: "demo-int306", name: "Internet Programming", code: "INT306", attended: 19, missed: 5, dl: 2, schedule: { 2: 2, 4: 1 } },
    { id: "demo-mth174", name: "Engineering Mathematics", code: "MTH174", attended: 18, missed: 7, dl: 0, schedule: { 1: 1, 4: 2, 6: 1 } },
    { id: "demo-pel130", name: "Soft Skills", code: "PEL130", attended: 21, missed: 3, dl: 1, schedule: { 2: 1, 5: 1 } }
  ];
  change("LPU demo data loaded", () => { state.subjects = demo.map(normalizeSubject); });
}

on("#add-subject", "click", () => openDialog());
on("#empty-add", "click", () => openDialog());
on("#empty-demo", "click", loadDemoData);
on("#demo-button", "click", loadDemoData);
on("#close-dialog", "click", () => dialog.close());
on("#cancel-dialog", "click", () => dialog.close());
if (form) form.addEventListener("submit", saveSubject);
on("#holiday-form", "submit", addHoliday);
on("#export-data", "click", exportData);
on("#import-data", "click", () => $("#import-file").click());
on("#import-file", "change", event => { importData(event.target.files[0]); event.target.value = ""; });
on("#undo-button", "click", undo);
on("#dismiss-toast", "click", () => $("#toast").classList.remove("show"));
on("#planner-toggle", "click", () => {
  const button = $("#planner-toggle");
  const breakdown = $("#planner-subjects");
  const isOpen = button.getAttribute("aria-expanded") === "true";
  button.setAttribute("aria-expanded", String(!isOpen));
  breakdown.hidden = isOpen;
  $("#planner-toggle-label").textContent = isOpen ? "Show subjects" : "Hide subjects";
});
on("#weeks-left", "input", event => {
  state.remainingWeeks = event.target.value;
  persist();
  renderPlanner();
});
on("#forecast-days", "input", event => {
  const value = event.target.value;
  const days = Number(value);
  state.forecastDays = value === "" ? "" : Number.isInteger(days) && days >= 1 && days <= 365 ? days : value;
  persist();
  renderSubjectForecast();
});
on("#planner-subjects", "change", event => {
  const input = event.target.closest(".planner-miss-input");
  if (!input) return;
  const subject = state.subjects.find(item => item.id === input.dataset.subjectId);
  if (!subject) return;
  const weeks = Number(state.remainingWeeks) || 0;
  const weekly = Object.values(subject.schedule).reduce((sum, count) => sum + count, 0);
  const maxMisses = Math.max(0, Math.round(weekly * weeks) - futureClassSummary(subject, Math.round(weeks * 7)).skipped);
  const planned = clamp(Math.floor(Number(input.value) || 0), 0, maxMisses);
  state.plannedAbsences[subject.id] = planned;
  persist();
  renderPlanner();
});
on("#global-target", "change", event => {
  if (event.target.value === "custom") {
    $("#custom-target").hidden = false;
    $("#custom-percent").hidden = false;
    $("#custom-target").focus();
    return;
  }
  const target = Number(event.target.value);
  if (target !== state.target) change(`Attendance target set to ${target}%`, () => { state.target = target; });
});
on("#custom-target", "change", event => {
  const target = Number(event.target.value);
  if (!Number.isInteger(target) || target < 1 || target > 100) {
    event.target.value = state.target;
    showToast("Choose a custom target from 1% to 100%.");
    return;
  }
  if (target !== state.target) change(`Custom target set to ${target}%`, () => { state.target = target; });
});
on("#theme-toggle", "click", () => change(`Switched to ${state.theme === "dark" ? "light" : "dark"} theme`, () => { state.theme = state.theme === "dark" ? "light" : "dark"; }));
document.addEventListener("click", event => {
  if (!event.target.closest(".subject-menu")) document.querySelectorAll(".menu-popover").forEach(menu => { menu.hidden = true; });
});
document.addEventListener("keydown", event => {
  const inEditor = event.target instanceof HTMLElement && (event.target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(event.target.tagName));
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z" && !inEditor) {
    event.preventDefault();
    undo();
  }
});

render();
