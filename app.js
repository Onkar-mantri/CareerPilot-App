"use strict";
/* CareerPilot web app. It has no server: it reads and writes your private repository
   through GitHub's API, using a token that stays in this browser. */

// ---------- small helpers ----------

const $ = (selector, root = document) => root.querySelector(selector);

/** Build an element. Text is always added as text, never as HTML. */
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(props || {})) {
    if (value == null || value === false) continue;
    if (name.startsWith("on")) el.addEventListener(name.slice(2), value);
    else if (name === "class") el.className = value;
    else if (name === "value") el.value = value;
    else if (name === "style") for (const [k, v] of Object.entries(value)) el.style.setProperty(k, v);
    else el.setAttribute(name, value === true ? "" : value);
  }
  el.append(...children.flat(3).filter((c) => c != null && c !== false));
  return el;
}

function svg(tag, props, ...children) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(props || {})) {
    if (name.startsWith("on")) el.addEventListener(name.slice(2), value);
    else el.setAttribute(name, value);
  }
  el.append(...children.flat());
  return el;
}

/** A link that opens in a new tab. Anything but a web address is dropped. */
function link(url, text, cls, onclick) {
  return /^https?:\/\//i.test(url || "") ? h("a", { href: url, target: "_blank", rel: "noopener noreferrer", class: cls, onclick }, text) : null;
}

const plural = (n, word) => `${n.toLocaleString("en-IN")} ${word}${n === 1 ? "" : word.endsWith("ch") ? "es" : "s"}`;
const IST = { timeZone: "Asia/Kolkata" };
const today = () => new Date().toLocaleDateString("en-CA", IST);
const when = (d) => new Date(d).toLocaleString("en-IN", { ...IST, day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
const day = (d) => new Date(d).toLocaleDateString("en-IN", { ...IST, day: "numeric", month: "short" });
const daysSince = (date) => Math.floor((Date.parse(today()) - Date.parse(date)) / 864e5);
const skillId = (s) => s.toLowerCase().replace(/[^a-z0-9+#]/g, "");

function toast(text, kind, ...extra) {
  const el = h("div", { class: "toast " + (kind || "") }, text, " ", extra);
  $("#toasts").append(el);
  setTimeout(() => el.remove(), kind === "err" ? 12000 : 6000);
}

/** Run an action from a button: block double clicks and show what went wrong. */
const act = (fn) => async (event) => {
  const button = event?.currentTarget;
  if (button) button.disabled = true;
  try {
    await fn(event);
  } catch (e) {
    toast(e.message, "err");
  } finally {
    if (button) button.disabled = false;
  }
};

// ---------- CSV ----------

function parseCsv(text) {
  const rows = [];
  let row = [], cell = "", quoted = false;
  text = text.replace(/^\ufeff/, "");
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n") { row.push(cell.replace(/\r$/, "")); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const columns = rows.shift() || [];
  return { columns, rows: rows.filter((r) => r.some(Boolean)).map((r) => Object.fromEntries(columns.map((c, i) => [c, (r[i] || "").trim()]))) };
}

function writeCsv({ columns, rows }) {
  const cell = (v) => (/[",\r\n]/.test(v = String(v ?? "")) ? `"${v.replace(/"/g, '""')}"` : v);
  return [columns, ...rows.map((r) => columns.map((c) => r[c]))].map((r) => r.map(cell).join(",")).join("\n") + "\n";
}

// ---------- GitHub ----------

const store = {
  get(key) { try { return localStorage.getItem(key) || sessionStorage.getItem(key) || ""; } catch { return ""; } },
  set(key, value, keep) { try { (keep ? localStorage : sessionStorage).setItem(key, value); } catch { /* private window */ } },
  clear() { for (const s of ["localStorage", "sessionStorage"]) try { window[s].removeItem("cp-token"); } catch { /* same */ } },
};
let token = store.get("cp-token"), repo = store.get("cp-repo");
const WORKFLOW = "job-finder.yml";

async function api(path, { method = "GET", body, raw, missingOk } = {}) {
  let r;
  try {
    r = await fetch(`https://api.github.com/repos/${repo}${path}`, {
      method, cache: "no-store", body: body && JSON.stringify(body),
      headers: { Authorization: `Bearer ${token}`, Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json" },
    });
  } catch {
    throw new Error("Can't reach GitHub. Check your internet connection.");
  }
  if (r.ok) return r.status === 204 ? null : raw ? r.text() : r.text().then((t) => (t ? JSON.parse(t) : null));
  if (r.status === 404 && missingOk) return null;
  const detail = (await r.json().catch(() => ({}))).message || "";
  const error = new Error({
    401: "GitHub rejected the token. It may have expired. Sign out and add a new one.",
    403: /rate limit/i.test(detail) ? "GitHub's hourly limit is used up. Try again in a while." : "The token isn't allowed to do this. It needs Contents and Actions set to Read and write.",
    404: "GitHub can't find that. Check the repository name, and that the token has access to it.",
  }[r.status] || `GitHub error ${r.status}. ${detail}`);
  error.status = r.status;
  throw error;
}

const toBase64 = (bytes) => { let s = ""; for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192)); return btoa(s); };
const fromBase64 = (s) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/\s/g, "")), (c) => c.charCodeAt(0)));
const filePath = (path) => "/contents/" + path.split("/").map(encodeURIComponent).join("/");

/** Change a file by applying `change` to its newest text, so edits made elsewhere are kept. */
async function editFile(path, change, message) {
  for (let attempt = 0; ; attempt++) {
    const file = await api(filePath(path), { missingOk: true });
    const before = file ? fromBase64(file.content) : "";
    const after = change(before);
    if (file && after === before) return after;
    try {
      await api(filePath(path), { method: "PUT", body: { message, content: toBase64(new TextEncoder().encode(after)), sha: file?.sha } });
      return after;
    } catch (e) {
      if (attempt >= 3 || ![409, 422].includes(e.status)) throw e;
    }
  }
}

async function deleteFile(path, message) {
  const file = await api(filePath(path), { missingOk: true });
  if (file) await api(filePath(path), { method: "DELETE", body: { message, sha: file.sha } });
}

// ---------- data ----------

const APPLICATION_COLUMNS = ["key", "title", "company", "location", "url", "status", "applied_on", "updated_on", "notes"];
const STATUSES = { saved: "Saved", applied: "Applied", interview: "Interview", offer: "Offer", rejected: "Rejected", hidden: "Not interested" };
const data = {};
const ui = { clicked: new Set(JSON.parse(store.get("cp-clicked") || "[]")), tab: "new", find: "", open: new Set(), sort: {} };

async function load() {
  const text = (path) => api(filePath(path), { raw: true, missingOk: true });
  const [dash, applications, companies, skills, preferences, config, primary, dir, resumes] = await Promise.all([
    text("data/dashboard.json"), text("applications.csv"), text("companies.csv"), text("my_skills.txt"),
    text("preferences.txt"), text("config.json"), text("primary_resume.txt"),
    api(filePath("data"), { missingOk: true }), api(filePath("resumes"), { missingOk: true })]);
  if (!config) throw new Error("This repository doesn't have the job finder files. Check the repository name.");
  data.dash = dash ? JSON.parse(dash) : null;
  data.applications = parseCsv(applications || APPLICATION_COLUMNS.join(",") + "\n");
  data.companies = parseCsv(companies || "company,watch\n");
  data.skillsText = skills || "";
  data.preferences = preferences || "";
  data.config = JSON.parse(config);
  data.primary = (primary || "").trim();
  data.paused = (dir || []).some((f) => f.name === "paused.txt");
  data.resumes = (resumes || []).filter((f) => /\.(pdf|docx|txt)$/i.test(f.name));
}

const mySkills = () => data.skillsText.split("\n").map((l) => l.trim().replace(/^[-•* ]+/, "")).filter((l) => l && !l.startsWith("#"));
const applicationOf = (key) => data.applications.rows.find((r) => r.key === key);

/** Same rule as the script: what may be used now without starving the daily searches. */
function budget(name) {
  const cfg = data.config[name], use = data.dash?.usage?.[name] || {}, now = Date.now();
  const reported = use.reset * 1000 > now;
  const sameMonth = data.dash && data.dash.updated.slice(0, 7) === new Date().toISOString().slice(0, 7);
  const d = new Date(), monthEnd = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  const ends = reported ? use.reset * 1000 : monthEnd;
  const total = (reported && use.limit) || cfg.monthly_limit;
  const left = Math.max(0, reported ? use.remaining : cfg.monthly_limit - (sameMonth ? use.this_month || 0 : 0));
  const daily = Math.ceil((ends - now) / 432e5) * cfg.calls_per_run;
  const kept = data.paused ? 0 : Math.min(left, daily);
  return { total, left, kept, spare: left - kept, short: data.paused ? 0 : Math.max(0, daily - left), ends, reported, seen: use.seen, perRun: cfg.calls_per_run };
}

/** The time of the last daily search, if GitHub is over 3 hours late with it. */
function missedSearch() {
  if (data.paused || !data.dash || job) return "";
  const now = Date.now(), midnight = new Date().setUTCHours(0, 7, 0, 0);
  const due = Math.max(...[-21, -11, 3, 13].map((h) => midnight + h * 36e5).filter((t) => t <= now));
  return (data.dash.daily_at || 0) * 1000 < due && now - due > 108e5 ? when(due) : "";
}

function nextSearch() {
  const now = new Date();
  for (let i = 0; i < 3; i++) for (const hour of [3, 13]) {
    const t = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + i, hour, 7);
    if (t > now) return t;
  }
}

// ---------- running things on GitHub ----------

let job = null;            // the run being watched: {id, mode, since}
const waiting = [];        // requests sent one at a time, so none gets cancelled

const MODES = { run: "Searching", "daily search": "Daily search", check: "Testing connections", listen: "Reading Telegram", do: "Working on your request" };

function request(what, value, done) {
  waiting.push({ id: crypto.randomUUID(), do: what, value, done });
  toast(job ? "Added. It starts when the current task finishes." : "Started. This usually takes about a minute.");
  pump();
}

async function pump() {
  if (job || !waiting.length) return;
  const batch = waiting.splice(0, 3);
  try {
    await dispatch("do", JSON.stringify(batch.map(({ id, do: d, value }) => ({ id, do: d, value }))), batch);
  } catch (e) {
    toast(e.message, "err");
  }
}

async function dispatch(mode, command = "", batch = []) {
  if (job) throw new Error("Something is already running. Wait for it to finish.");
  job = { mode, since: Date.now(), batch };
  drawRail();
  try {
    const latest = (await api(`/actions/workflows/${WORKFLOW}/runs?per_page=1`)).workflow_runs[0]?.id || 0;
    await api(`/actions/workflows/${WORKFLOW}/dispatches`, { method: "POST", body: { ref: "main", inputs: { mode, command } } });
    job.after = latest;
  } catch (e) {
    job = null;
    refreshView();
    throw e;
  }
  refreshView();
  watch(job);
}

async function watch(current) {
  let errors = 0;
  while (job === current) {
    await new Promise((r) => setTimeout(r, current.id ? 5000 : 2500));
    let run;
    try {
      run = current.id ? await api(`/actions/runs/${current.id}`)
        : (await api(`/actions/workflows/${WORKFLOW}/runs?event=workflow_dispatch&per_page=5`)).workflow_runs.filter((r) => r.id > current.after).pop();
      errors = 0;
    } catch (e) {
      if (++errors > 5) { job = null; toast(`Lost track of the run. ${e.message}`, "err"); break; }
      continue;
    }
    if (!run) {
      if (Date.now() - current.since > 120000) { job = null; toast("GitHub hasn't started the run. Check the Actions page.", "err"); break; }
      continue;
    }
    current.id = run.id;
    current.waiting = run.status !== "in_progress" && run.status !== "completed";
    if (run.status === "completed") { job = null; await finished(current, run); break; }
    drawStatus();
  }
  refreshView();
  pump();
}

async function finished(current, run) {
  await load().catch((e) => toast(e.message, "err"));
  const page = link(run.html_url, "See details");
  if (current.batch?.length) {
    for (const item of current.batch) {
      const result = data.dash?.results?.find((r) => r.id === item.id);
      if (!result) toast(run.conclusion === "cancelled" ? "GitHub cancelled the request. Try again." : "The request failed.", "err", page.cloneNode(true));
      else { toast(result.text, result.ok ? "" : "err"); if (result.ok) item.done?.(); }
    }
  } else if (run.conclusion !== "success") {
    toast(`${MODES[current.mode] || "The run"} ended with a problem.`, "err", page);
  } else if (current.mode === "run" || current.mode === "daily search") {
    const last = data.dash?.runs?.[0];
    toast(last ? `Search finished. ${plural(last.checked, "new job")} checked, ${last.sent} sent.` : "Search finished.");
  } else toast("Finished.");
}

async function resumeWatching() {
  const run = (await api(`/actions/workflows/${WORKFLOW}/runs?per_page=1`)).workflow_runs[0];
  if (run && run.status !== "completed" && !job) {
    job = { id: run.id, mode: run.display_title, since: Date.parse(run.run_started_at || run.created_at) };
    refreshView();
    watch(job);
  }
}

// ---------- saving ----------

async function setStatus(item, status) {
  const text = await editFile("applications.csv", (before) => {
    const table = parseCsv(before || APPLICATION_COLUMNS.join(",") + "\n");
    let row = table.rows.find((r) => r.key === item.key);
    if (!status) table.rows = table.rows.filter((r) => r !== row);
    else {
      if (!row) table.rows.push(row = Object.fromEntries(table.columns.map((c) => [c, item[c] || ""])));
      row.status = status;
      row.updated_on = today();
      if (!["saved", "hidden"].includes(status) && !row.applied_on) row.applied_on = today();
    }
    return writeCsv(table);
  }, `${item.title}: ${status || "cleared"}`);
  data.applications = parseCsv(text);
  toast(status ? `${STATUSES[status]}: ${item.title}` : `Cleared: ${item.title}`);
  refreshView();
}

async function trackCompany(item) {
  let result = "";
  const text = await editFile("companies.csv", (before) => {
    const table = parseCsv(before);
    let row = table.rows.find((r) => r.company.toLowerCase() === item.company.toLowerCase());
    result = row ? "Already tracking" : "Now tracking";
    if (!row) table.rows.push(row = { company: item.company, watch: "yes", status: "added from web app" });
    if (item.emails?.[0] && !row.contact_email) Object.assign(row, { contact_email: item.emails[0], contact_source: "job posting" });
    return writeCsv(table);
  }, `Track ${item.company}`);
  data.companies = parseCsv(text);
  toast(`${result} ${item.company}.`);
  refreshView();
}

async function changeSkills(add, remove) {
  data.skillsText = await editFile("my_skills.txt", (before) => {
    let lines = before.replace(/\n+$/, "").split("\n");
    if (remove) lines = lines.filter((l) => l.startsWith("#") || skillId(l) !== skillId(remove));
    if (add && !lines.some((l) => !l.startsWith("#") && skillId(l) === skillId(add))) lines.push(add);
    return lines.join("\n") + "\n";
  }, add ? `Add skill: ${add}` : `Remove skill: ${remove}`);
  toast(add ? `Added ${add} to your skills.` : `Removed ${remove}.`);
  refreshView();
}

async function setPaused(paused) {
  if (paused) await editFile("data/paused.txt", () => "Daily searches are off.\n", "Pause daily searches");
  else await deleteFile("data/paused.txt", "Resume daily searches");
  data.paused = paused;
  toast(paused ? "Daily searches are off." : "Daily searches are on.");
  refreshView();
}

// ---------- charts ----------

/** Column chart for one series. bars: [{label, name, value, dim}], cut: {at, text}. */
function columns(bars, { title, unit, cut }) {
  const W = innerWidth < 800 ? 340 : 760, H = 190, left = 34, bottom = 24, top = 22, max = Math.max(...bars.map((b) => b.value), 1);
  const step = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000].find((s) => max / s <= 4) || 2000, ceil = Math.ceil(max / step) * step;
  const slot = (W - left) / bars.length, y = (v) => top + (H - top - bottom) * (1 - v / ceil), wide = Math.min(24, slot - 2);
  const tip = h("div", { class: "tip", hidden: true });
  const root = svg("svg", { viewBox: `0 0 ${W} ${H}`, role: "group", "aria-label": title });
  for (let v = 0; v <= ceil; v += step) root.append(svg("line", { class: "grid", x1: left, x2: W, y1: y(v), y2: y(v) }), svg("text", { x: left - 8, y: y(v) + 4, "text-anchor": "end" }, String(v)));
  bars.forEach((b, i) => {
    const x = left + slot * i + (slot - wide) / 2, t = y(b.value), base = y(0), r = Math.min(4, base - t);
    if (b.value) root.append(svg("path", { class: b.dim ? "dim" : "bar", d: `M${x} ${base}V${t + r}Q${x} ${t} ${x + r} ${t}H${x + wide - r}Q${x + wide} ${t} ${x + wide} ${t + r}V${base}Z` }));
    if (b.label) root.append(svg("text", { x: x + wide / 2, y: H - 6, "text-anchor": "middle" }, b.label));
    const show = () => { tip.textContent = `${b.name}: ${plural(b.value, unit)}`; tip.hidden = false; tip.style.left = `${Math.min(85, Math.max(15, (100 * (x + wide / 2)) / W))}%`; tip.style.top = `${(100 * t) / H - 3}%`; };
    const hide = () => { tip.hidden = true; };
    root.append(svg("rect", { class: "hit", x: left + slot * i, y: top, width: slot, height: H - top - bottom, tabindex: 0, role: "img", "aria-label": `${b.name}: ${plural(b.value, unit)}`, onmouseenter: show, onmouseleave: hide, onfocus: show, onblur: hide }));
  });
  if (cut) {
    const x = left + slot * cut.at, end = cut.at > bars.length / 2;
    root.append(svg("line", { class: "cut", x1: x, x2: x, y1: 6, y2: H - bottom }), svg("text", { x: x + (end ? -6 : 6), y: 14, "text-anchor": end ? "end" : "start" }, cut.text));
  }
  return h("figure", { class: "stack" }, h("h2", {}, title), h("div", { class: "chart" }, root, tip),
    h("details", { class: "small" }, h("summary", {}, "Show as a table"),
      h("table", {}, bars.map((b) => h("tr", {}, h("td", {}, b.name), h("td", { class: "num" }, String(b.value)))))));
}

// ---------- pages ----------

const PAGES = {
  jobs: ["Jobs", jobsPage], applications: ["Applications", applicationsPage], drafts: ["Email drafts", draftsPage], companies: ["Companies", companiesPage],
  skills: ["Skills", skillsPage], resumes: ["Resumes", resumesPage], limits: ["Limits and stats", limitsPage], settings: ["Settings", settingsPage],
};
const pageName = () => { const p = location.hash.slice(1); return PAGES[p] ? p : "jobs"; };

function board() {
  const b = budget("jsearch"), extra = Math.floor(b.spare / (b.perRun || 1));
  const el = h("section", { class: "board" + (job ? " running" : "") });
  const next = nextSearch(), isToday = new Date(next).toLocaleDateString("en-CA", IST) === today();
  const time = new Date(next).toLocaleTimeString("en-IN", { ...IST, hour: "numeric", minute: "2-digit" }).replace(/\s/g, "\u00a0");
  const status = data.paused ? "Daily searches are off" : `Next search ${isToday ? "today" : "tomorrow"} at ${time}`;
  el.append(
    h("div", {}, h("h1", { id: "status" }, job ? runText() : status),
      h("p", {}, job ? "You can close this page. Results also go to Telegram." : data.dash?.runs?.[0]
        ? `Last search ${when(data.dash.runs[0].at)}: ${plural(data.dash.runs[0].checked, "new job")} checked, ${data.dash.runs[0].sent} sent.` : "No searches recorded yet."),
      !job && data.dash?.runs?.[0]?.note ? h("p", { class: "small" }, data.dash.runs[0].note) : null,
      missedSearch() ? h("p", {}, h("span", { class: "flag" }, `The ${missedSearch()} search hasn't run.`), " ", link(`https://github.com/${repo}/actions`, "Check GitHub", "on-board")) : null,
      h("div", { class: "row" },
        h("button", { class: "go", disabled: !!job, onclick: act(async () => {
          if (extra < 1 && !confirm("JSearch has no spare calls, so this search will use the other sources. Search anyway?")) return;
          await dispatch("run");
        }) }, "Search now"),
        h("button", { class: "ghost", onclick: act(() => setPaused(!data.paused)) }, data.paused ? "Turn daily searches on" : "Turn daily searches off"))),
    h("div", {}, pads(b),
      h("p", { class: "small" }, b.short ? `About ${plural(b.short, "call")} short for the daily searches until ${day(b.ends)}. They will use other sources when JSearch runs out.`
        : `Enough for ${plural(extra, "extra search")} before ${day(b.ends)}.`)));
  return el;
}

function pads(b) {
  const used = Math.max(0, b.total - b.left), box = h("div", { class: "pads", role: "img", "aria-label": `JSearch calls: ${b.spare} free to use, ${b.kept} kept for daily searches, ${used} used, ${b.total} in total` });
  if (b.total > 400) box.hidden = true; // a paid plan: the figures below say enough
  else for (let i = 0; i < b.total; i++) box.append(h("i", { class: i < b.spare ? "" : i < b.left ? "kept" : "used", style: { "--n": i } }));
  const key = (cls, n, text) => h("span", { class: cls }, h("i"), `${n} ${text}`);
  return [box, h("div", { class: "key" }, h("strong", {}, "JSearch calls"), key("", b.spare, "free to use"), key("kept", b.kept, "kept for daily searches"), key("used", used, "used"))];
}

const runText = () => {
  if (!job) return "";
  const s = Math.max(0, Math.round((Date.now() - job.since) / 1000));
  return job.id && !job.waiting ? `${MODES[job.mode] || "Running"}, ${Math.floor(s / 60)} min ${s % 60} s` : "Starting on GitHub";
};
const drawStatus = () => { const el = $("#status"); if (el && job) el.textContent = runText(); };

function jobsPage() {
  const jobs = [...(data.dash?.jobs || [])], cutoff = data.config.min_score;
  const statusOf = (j) => applicationOf(j.key)?.status || "";
  // Applications added by hand, or too old for the job list, still belong in these lists.
  const known = new Set(jobs.map((j) => j.key));
  jobs.push(...data.applications.rows.filter((r) => !known.has(r.key)).map((r) => ({ ...r, status: "", outside: true })));
  const lists = {
    new: ["New", (j) => j.status !== "low score" && !statusOf(j)], saved: ["Saved", (j) => statusOf(j) === "saved"],
    applied: ["Applied", (j) => ["applied", "interview", "offer", "rejected"].includes(statusOf(j))],
    low: [`Below ${cutoff}`, (j) => j.status === "low score" && !statusOf(j)], hidden: ["Not interested", (j) => statusOf(j) === "hidden"],
  };
  const applied = data.applications.rows, count = (...s) => applied.filter((r) => s.includes(r.status)).length;
  const figure = (n, label) => h("div", {}, h("dt", {}, label), h("dd", {}, (n || 0).toLocaleString("en-IN")));
  const list = h("div");
  const drawList = () => {
    const find = ui.find.toLowerCase();
    const shown = jobs.filter(lists[ui.tab][1]).filter((j) => !find || [j.title, j.company, j.location, ...(j.matching || []), ...(j.missing || [])].join(" ").toLowerCase().includes(find));
    if (ui.sort.jobs === "score") shown.sort((a, b) => (b.score || 0) - (a.score || 0));
    list.replaceChildren(shown.length ? h("ul", { class: "jobs" }, shown.slice(0, ui.max || 40).map(jobRow)) : emptyJobs(find),
      shown.length > (ui.max || 40) ? h("button", { onclick: () => { ui.max = (ui.max || 40) + 40; drawList(); } }, "Show more") : "");
  };
  ui.redrawJobs = drawList;
  drawList();
  return [board(),
    h("dl", { class: "figures" }, figure(data.dash?.totals.companies_found, "companies found"), figure(data.dash?.totals.jobs_checked, "jobs checked"),
      figure(data.dash?.totals.alerts_sent, "alerts sent"), figure(count("applied", "interview", "offer", "rejected"), "applied"),
      figure(count("interview", "offer"), "interviews"), figure(count("offer"), "offers")),
    h("section", { class: "stack" },
      h("div", { class: "spread" },
        h("div", { class: "tabs" }, Object.entries(lists).map(([id, [name, test]]) => h("button", { "aria-pressed": String(ui.tab === id), onclick: () => { ui.tab = id; ui.max = 40; refreshView(); } }, `${name} (${jobs.filter(test).length})`))),
        h("div", { class: "row" },
          h("input", { class: "search", type: "search", placeholder: "Find a job or skill", "aria-label": "Find a job or skill", value: ui.find, oninput: (e) => { ui.find = e.target.value; drawList(); } }),
          h("button", { onclick: (e) => { ui.sort.jobs = ui.sort.jobs === "score" ? "date" : "score"; e.target.textContent = ui.sort.jobs === "score" ? "Best first" : "Newest first"; drawList(); } }, ui.sort.jobs === "score" ? "Best first" : "Newest first"))),
      list)];
}

function emptyJobs(find) {
  const text = find ? ["Nothing matches that.", "Try a shorter word, or look in another list."]
    : !data.dash ? ["No results to show yet.", "Press Search now. Jobs appear here when the search finishes."]
    : { new: ["You're through all the new jobs.", "The next search will add more, or press Search now."], saved: ["No saved jobs.", "Press Save on a job to keep it here."],
        applied: ["No applications yet.", "When you apply for a job, press I applied to track it."], low: ["Nothing below your cutoff.", "Jobs that score too low for an alert are listed here."],
        hidden: ["Nothing hidden.", "Jobs you mark as Not interested move here."] }[ui.tab];
  return h("div", { class: "empty" }, h("h2", {}, text[0]), h("p", { class: "soft" }, text[1]));
}

function jobRow(j) {
  const status = applicationOf(j.key)?.status || "", open = ui.open.has(j.key);
  const pair = (name, ...value) => (value.some(Boolean) ? [h("dt", {}, name), h("dd", {}, value)] : null);
  return h("li", {},
    h("div", { class: "score", title: "Score out of 100" }, j.outside ? "" : String(j.score)),
    h("div", { class: "body" }, h("h3", {}, j.title),
      h("p", { class: "soft" }, [j.company, j.location].filter(Boolean).join(", ")),
      j.reason ? h("p", {}, j.reason) : null,
      ui.clicked.has(j.key) && (!status || status === "saved") ? h("div", { class: "row" }, h("span", { class: "flag" }, "Did you apply?"),
        h("button", { onclick: act(async () => { await setStatus(j, "applied"); askApplied(j.key, false); }) }, "Yes"), h("button", { onclick: () => askApplied(j.key, false) }, "Not yet")) : null,
      h("button", { class: "plain small", style: { "margin-left": "-.5rem" }, "aria-expanded": String(open), onclick: () => { open ? ui.open.delete(j.key) : ui.open.add(j.key); ui.redrawJobs(); } }, open ? "Hide details" : "Show details"),
      open ? h("div", { class: "more stack" },
        h("dl", {}, pair("You have", j.matching?.join(", ")), pair("Missing", j.missing?.join(", ")),
          pair("Company", j.about ? j.about + (j.about_from === "ai" ? " (from the AI's general knowledge, not the posting)" : "") : ""),
          pair("Email", j.emails?.join(", ")), pair("Found", j.outside ? "" : `${day(j.found)} on ${j.source}`), pair("Notes", j.notes)),
        h("div", { class: "row" }, link(j.company_url || "https://www.google.com/search?q=" + encodeURIComponent(j.company + " company"), j.company_url_known ? "Company site" : "Find company", "button"),
          h("button", { onclick: act(() => trackCompany(j)) }, "Track company"),
          j.has_posting ? h("button", { onclick: () => request("draft", j.key, () => { location.hash = "drafts"; }) }, "Draft email") : null)) : null),
    h("div", { class: "acts" }, link(j.url, "Apply", "button main", () => { if (!status || status === "saved") askApplied(j.key, true); }),
      ["applied", "interview", "offer", "rejected"].includes(status) ? statusPicker(j, status) : [
        h("button", { onclick: act(() => setStatus(j, "applied")) }, "I applied"),
        h("button", { onclick: act(() => setStatus(j, status === "saved" ? "" : "saved")) }, status === "saved" ? "Unsave" : "Save"),
        h("button", { class: "plain", onclick: act(() => setStatus(j, status === "hidden" ? "" : "hidden")) }, status === "hidden" ? "Bring back" : "Not interested")]));
}

/** After Apply opens the posting, the job keeps asking until it's answered. */
function askApplied(key, ask) {
  ui.clicked[ask ? "add" : "delete"](key);
  store.set("cp-clicked", JSON.stringify([...ui.clicked].slice(-50)), true);
  ui.redrawJobs?.();
}

function statusPicker(item, status) {
  const el = h("select", { "aria-label": `Status of ${item.title}`, onchange: act(() => setStatus(item, el.value)) }, Object.entries(STATUSES).map(([id, name]) => h("option", { value: id }, name)));
  el.value = status;
  return el;
}

/** Editable table for a CSV file. Only your changes are saved, on top of the newest version. */
function grid({ path, table, id, columns: shape, blank, addText, onSaved }) {
  const edits = new Map(), added = [], removed = new Set(), box = h("div", { class: "stack" });
  const dirty = () => edits.size + added.length + removed.size;
  const bar = h("div", { class: "savebar", hidden: true });
  const showBar = () => { ui.unsaved = dirty() > 0; bar.hidden = !dirty(); bar.firstChild.textContent = plural(dirty(), "unsaved change"); };
  bar.append(h("span"), h("div", { class: "row" }, h("button", { onclick: () => { ui.unsaved = false; refreshView(); } }, "Discard"), h("button", { class: "main", onclick: act(save) }, "Save changes")));
  async function save() {
    if (added.some((r) => !r[blank.must])) throw new Error(`Every new row needs a ${blank.must}.`);
    const text = await editFile(path, (before) => {
      const t = parseCsv(before || table.columns.join(",") + "\n");
      t.rows = t.rows.filter((r) => !removed.has(r[id]));
      for (const r of t.rows) Object.assign(r, edits.get(r[id]));
      t.rows.push(...added.map((r) => ({ ...r })));
      return writeCsv(t);
    }, `Edit ${path}`);
    ui.unsaved = false;
    onSaved(parseCsv(text));
    toast("Changes saved.");
    refreshView();
  }
  const input = (row, col, isNew) => {
    const s = shape[col] || {}, change = (e) => {
      if (isNew) row[col] = e.target.value.trim();
      else edits.set(row[id], { ...edits.get(row[id]), [col]: e.target.value.trim() });
      showBar();
    };
    const el = s.options ? h("select", { onchange: change }, Object.entries(s.options).map(([v, n]) => h("option", { value: v }, n))) : h("input", { type: s.type || "text", oninput: change });
    if (s.options && row[col] && !(row[col] in s.options)) el.append(h("option", { value: row[col] }, row[col]));
    el.value = row[col] || "";
    el.setAttribute("aria-label", `${label(col)}, ${row[blank.must] || "new row"}`);
    return h("td", { class: s.size }, el);
  };
  const shown = table.columns.filter((c) => !shape[c]?.hide);
  const body = h("tbody");
  const addRow = (row, isNew) => {
    const tr = h("tr", {}, shown.map((c) => input(row, c, isNew)), h("td", {}, h("button", { class: "plain", onclick: () => {
      if (isNew) added.splice(added.indexOf(row), 1); else { removed.add(row[id]); edits.delete(row[id]); }
      tr.remove(); showBar();
    } }, "Remove")));
    body.append(tr);
    return tr;
  };
  table.rows.forEach((r) => addRow(r));
  box.append(h("div", { class: "scroll edit" }, h("table", {}, h("thead", {}, h("tr", {}, shown.map((c) => h("th", {}, label(c))), h("th", {}, ""))), body)),
    h("button", { onclick: () => { const r = blank.row(); added.push(r); $("input", addRow(r, true)).focus(); showBar(); } }, addText), bar);
  return box;
}
const label = (c) => ({ url: "Link", careers_url: "Careers page", watch: "Search for it" }[c] || (c[0].toUpperCase() + c.slice(1)).replace(/_/g, " "));

function applicationsPage() {
  const everything = data.applications.rows, saved = everything.filter((r) => r.status === "saved");
  const rows = everything.filter((r) => !["saved", "hidden"].includes(r.status)), active = rows.filter((r) => r.status === "applied" && r.applied_on);
  const due = active.filter((r) => daysSince(r.updated_on || r.applied_on) >= 7);
  return [h("div", { class: "stack" }, h("h1", {}, "Applications"), h("p", { class: "soft" }, "Change the status as you hear back. You can also add jobs you found elsewhere.")),
    due.length ? h("section", { class: "sheet stack" }, h("h2", {}, "Time to follow up"),
      h("ul", { class: "jobs" }, due.map((r) => h("li", {}, h("span", { class: "flag" }, `${daysSince(r.updated_on || r.applied_on)} days`), h("div", {}, h("h3", {}, r.title), h("p", { class: "soft" }, r.company)),
        h("div", { class: "acts" }, link(r.url, "Open posting", "button"), h("button", { onclick: act(() => setStatus(r, "applied")) }, "I followed up")))))) : null,
    rows.length ? null : h("p", {}, "No applications yet. Press I applied on a job, or add one below."),
    saved.length ? h("section", { class: "sheet stack" }, h("h2", {}, "Saved, not applied yet"),
      h("ul", { class: "jobs" }, saved.map((r) => h("li", {}, h("span"), h("div", {}, h("h3", {}, r.title), h("p", { class: "soft" }, r.company)),
        h("div", { class: "acts" }, link(r.url, "Open posting", "button"), h("button", { onclick: act(() => setStatus(r, "applied")) }, "I applied")))))) : null,
    grid({ path: "applications.csv", table: { columns: data.applications.columns, rows }, id: "key", addText: "Add an application", onSaved: (t) => { data.applications = t; },
      blank: { must: "title", row: () => ({ key: "own-" + crypto.randomUUID().slice(0, 13), status: "applied", applied_on: today(), updated_on: today() }) },
      columns: { key: { hide: true }, status: { options: STATUSES, size: "short" }, applied_on: { type: "date", size: "short" }, updated_on: { type: "date", size: "short" }, title: { size: "long" }, url: { size: "long" }, notes: { size: "long" } } })];
}

function companiesPage() {
  return [h("div", { class: "stack" }, h("h1", {}, "Companies"),
      h("p", { class: "soft" }, "Each run searches for one of these by name. Careers pages on SmartRecruiters, Greenhouse or Lever are read directly.")),
    grid({ path: "companies.csv", table: data.companies, id: "company", addText: "Add a company", onSaved: (t) => { data.companies = t; },
      blank: { must: "company", row: () => ({ watch: "yes" }) },
      columns: { watch: { options: { yes: "Yes", no: "No" }, size: "short" }, careers_url: { size: "long" }, contact_email: { size: "long" }, notes: { size: "long" }, last_contacted: { type: "date", size: "short" } } })];
}

function draftsPage() {
  const drafts = data.dash?.drafts || [];
  const box = h("textarea", { rows: 6, placeholder: "Paste the full job posting here" });
  return [h("h1", {}, "Email drafts"),
    h("section", { class: "sheet stack" }, h("label", {}, "Draft an email from a job posting", box),
      h("button", { class: "main", onclick: () => {
        const text = box.value.trim();
        if (text.length < 100) return toast("Paste the whole posting, not only the title.", "err");
        request("draft_text", text.slice(0, 20000));
        box.value = "";
      } }, "Draft email")),
    drafts.length ? h("ul", { class: "jobs" }, drafts.map((d) => h("li", {}, h("span", { class: "soft small" }, day(d.created)),
      h("div", {}, h("h3", {}, d.title), h("p", { class: "soft" }, d.to ? `To ${d.to}` : "No address in the posting")),
      h("div", { class: "acts" }, h("button", { onclick: () => showDraft(d) }, "Open draft")))))
      : h("div", { class: "empty" }, h("h2", {}, "No drafts yet."), h("p", { class: "soft" }, "Press Draft email in a job's details, or paste a posting above."))];
}

function showDraft(d) {
  const to = h("input", { type: "email", value: d.to }), subject = h("input", { value: d.subject }), body = h("textarea", { rows: 14, value: d.body });
  const list = (title, items) => (items?.length ? h("div", {}, h("h3", {}, title), h("ul", {}, items.map((i) => h("li", {}, i)))) : null);
  const box = h("dialog", { class: "stack", "aria-label": "Email draft", onclose: () => box.remove() }, h("h2", {}, d.title), h("label", {}, "To", to), h("label", {}, "Subject", subject), h("label", {}, "Email", body),
    h("div", { class: "row" }, h("button", { class: "main", onclick: () => {
      const make = (withBody) => "https://mail.google.com/mail/?" + new URLSearchParams({ view: "cm", fs: "1", to: to.value, su: subject.value, ...(withBody ? { body: body.value } : {}) });
      const full = make(true);
      if (full.length > 7000) toast("The email is too long to fill in. Copy the text and paste it into Gmail.");
      window.open(full.length > 7000 ? make(false) : full, "_blank", "noopener");
    } }, "Open in Gmail"), h("button", { onclick: act(async () => { await navigator.clipboard.writeText(body.value); toast("Email copied."); }) }, "Copy email"), h("button", { onclick: () => box.close() }, "Close")),
    list("Attach before sending", d.send_with_it?.length ? d.send_with_it : ["Your resume"]), list(`Suggestions for ${d.resume}`, d.resume_tips));
  document.body.append(box);
  box.showModal();
}

function skillsPage() {
  const have = new Set(mySkills().map(skillId)), all = data.dash?.skills || [], top = Math.max(...all.map((s) => s.demand), 1);
  const wanted = all.filter((s) => !have.has(skillId(s.skill)) && s.company_count >= 2).slice(0, 10);
  const field = h("input", { "aria-label": "New skill", placeholder: "New skill" });
  const demand = (s) => h("div", { class: "demand" }, h("span", { class: "meter" }, h("i", { style: { width: `${(100 * s.demand) / top}%` } })), `${Math.round(s.demand)}%`);
  const trend = { rising: "Rising", falling: "Falling", steady: "Steady", new: "New" };
  const table = (rows, full) => h("div", { class: "scroll" }, h("table", {},
    h("thead", {}, h("tr", {}, ["Skill", "Jobs asking", "Trend", ...(full ? ["Last 30 days", "All time", "First seen", "Last seen"] : []), ""].map((t) => h("th", {}, t)))),
    h("tbody", {}, rows.map((s) => h("tr", {}, h("td", {}, s.skill), h("td", {}, demand(s)), h("td", {}, trend[s.trend]),
      full ? [h("td", { class: "num" }, String(s.last_30)), h("td", { class: "num" }, String(s.total)), h("td", {}, day(s.first_seen)), h("td", {}, day(s.last_seen))] : null,
      h("td", {}, have.has(skillId(s.skill)) ? h("span", { class: "soft" }, "On your list") : h("button", { onclick: act(() => changeSkills(s.skill)) }, "Add")))))));
  return [h("h1", {}, "Skills"),
    h("section", { class: "stack" }, h("h2", {}, "Top skills to learn"),
      h("p", { class: "soft" }, `Share of jobs asking for each skill. A job counts half as much after ${data.config.skill_half_life_days} days, so old demand fades. Add a skill once you have learned it.`),
      wanted.length ? table(wanted) : h("div", { class: "empty" }, h("h2", {}, "Not enough history yet."), h("p", { class: "soft" }, "A skill appears here once at least 2 companies ask for it."))),
    h("section", { class: "sheet stack" }, h("h2", {}, `Your skills (${have.size})`),
      h("ul", { class: "chips" }, mySkills().map((s) => h("li", {}, s, h("button", { "aria-label": `Remove ${s}`, onclick: act(() => changeSkills("", s)) }, "×")))),
      h("div", { class: "row" }, h("div", {}, field), h("button", { onclick: act(async () => { const s = field.value.trim(); if (!s) throw new Error("Type a skill first."); await changeSkills(s); }) }, "Add skill"))),
    all.length ? h("details", { class: "stack" }, h("summary", {}, `All ${all.length} skills employers asked for`), table(all, true)) : null];
}

function resumesPage() {
  const names = [...new Set(data.resumes.map((f) => f.name.replace(/\.[^.]+$/, "")))].sort((a, b) => a.localeCompare(b));
  const file = h("input", { type: "file", accept: ".pdf,.docx", "aria-label": "Resume file" }), primary = h("input", { type: "checkbox", checked: true });
  const upload = async () => {
    const f = file.files[0];
    if (!f) throw new Error("Choose a PDF or Word file first.");
    const type = f.name.match(/\.(pdf|docx)$/i)?.[1].toLowerCase();
    if (!type) throw new Error("Resumes need to be PDF or Word (.docx) files.");
    if (f.size > 5e6) throw new Error("That file is over 5 MB. Choose a smaller one.");
    const name = f.name.replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "resume";
    const old = data.resumes.filter((r) => /\.(pdf|docx)$/i.test(r.name) && r.name.replace(/\.[^.]+$/, "") === name);
    if (old.length && !confirm(`Replace ${name}?`)) return;
    const path = `resumes/${name}.${type}`, content = toBase64(new Uint8Array(await f.arrayBuffer()));
    await api(filePath(path), { method: "PUT", body: { message: `Add resume ${name}`, content, sha: old.find((r) => r.name === `${name}.${type}`)?.sha } });
    for (const r of old) if (r.name !== `${name}.${type}`) await deleteFile("resumes/" + r.name, `Replace resume ${name}`);
    await load();
    if (primary.checked || name === data.primary) request("primary", name); else toast(`Uploaded ${name}.`);
    refreshView();
  };
  const remove = async (name) => {
    if (!confirm(`Delete ${name}? It will still exist in the repository's history.`)) return;
    for (const f of data.resumes.filter((r) => r.name.replace(/\.[^.]+$/, "") === name)) await deleteFile("resumes/" + f.name, `Delete resume ${name}`);
    await load();
    toast(`Deleted ${name}.`);
    refreshView();
  };
  return [h("div", { class: "stack" }, h("h1", {}, "Resumes"), h("p", { class: "soft" }, "Jobs are matched against your primary resume. When you change it, the AI rewrites it as text, without your contact details, and adds its new skills to your list.")),
    h("ul", { class: "jobs" }, names.map((n) => h("li", {}, h("span", {}, n === data.primary ? h("span", { class: "flag" }, "In use") : ""), h("div", {}, h("h3", {}, n), n === data.primary ? h("p", { class: "soft" }, "Primary resume") : null),
      h("div", { class: "acts" }, n === data.primary ? h("button", { onclick: () => request("primary", n) }, "Convert again") : [h("button", { onclick: () => request("primary", n) }, "Make primary"), h("button", { class: "plain", onclick: act(() => remove(n)) }, "Delete")])))),
    h("section", { class: "sheet stack" }, h("h2", {}, "Add a resume"), file, h("label", { class: "check" }, primary, "Make it my primary resume"), h("button", { class: "main", onclick: act(upload) }, "Upload resume"))];
}

function limitsPage() {
  const use = data.dash?.usage || {}, j = budget("jsearch"), o = budget("jooble"), g = use.groq || {};
  const minutes = h("td", {}, "Counting…"), minutesLeft = h("td", {}, "");
  actionMinutes().then((m) => { minutes.textContent = `About ${m.toLocaleString("en-IN")} minutes`; minutesLeft.textContent = `About ${Math.max(0, 2000 - m).toLocaleString("en-IN")} of 2,000`; }).catch(() => { minutes.textContent = "Couldn't count"; });
  const row = (name, used, left, note) => h("tr", {}, h("td", {}, name), used, left, h("td", { class: "wrap soft" }, note));
  const cell = (t) => h("td", {}, t), seen = (s) => (s ? `Reported by the service ${when(s * 1000)}.` : "");
  const perDay = new Map();
  for (let i = 13; i >= 0; i--) perDay.set(new Date(Date.now() - i * 864e5).toLocaleDateString("en-CA", IST), 0);
  for (const r of data.dash?.runs || []) { const d = new Date(r.at).toLocaleDateString("en-CA", IST); if (perDay.has(d)) perDay.set(d, perDay.get(d) + r.sent); }
  return [h("h1", {}, "Limits and stats"),
    h("section", { class: "board" }, h("div", {}, h("h1", {}, `${j.left} of ${j.total} left`), h("p", {}, "The script always keeps enough JSearch calls for the daily searches. Only the free ones are used when you search yourself.")), h("div", {}, pads(j))),
    h("section", { class: "stack" }, h("h2", {}, "Every limit"),
      h("div", { class: "scroll" }, h("table", {}, h("thead", {}, h("tr", {}, ["Service", "Used", "Left", "Note"].map((t) => h("th", {}, t)))), h("tbody", {},
        row("JSearch", cell(plural(Math.max(0, j.total - j.left), "call")), cell(`${j.left} until ${day(j.ends)}`), j.reported ? seen(j.seen) : "Counted by the script. JSearch hasn't reported its own figure yet."),
        row("Jooble", cell(`${plural(use.jooble?.this_month || 0, "call")} this month`), cell(`${o.left} of the script's own monthly cap`), `${plural(use.jooble?.all_time || 0, "call")} since you started. Jooble doesn't report a limit, so check the email with your key for a total cap.`),
        row("Groq AI", cell(g.limit ? `${plural(g.limit - g.remaining, "request")}` : "Not reported yet"), cell(g.limit ? `${g.remaining.toLocaleString("en-IN")} of ${g.limit.toLocaleString("en-IN")} a day` : ""), g.seen ? seen(g.seen) : "Shown after the next search."),
        row("GitHub Actions", minutes, minutesLeft, "Estimated from this month's runs in this repository. Free accounts get 2,000 minutes a month for private repositories.")))),
      j.short ? h("p", { class: "flag" }, `JSearch is about ${plural(j.short, "call")} short until ${day(j.ends)}. Lower "JSearch calls per search" in Settings to spread them out.`) : null),
    h("section", { class: "sheet" }, columns([...perDay].map(([d, v], i) => ({ name: day(d), label: i % 3 === 1 ? day(d) : "", value: v })), { title: "Alerts sent in the last 14 days", unit: "alert" })),
    data.dash?.runs?.length ? h("section", { class: "stack" }, h("h2", {}, "Recent searches"), h("div", { class: "scroll" }, h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "When"), h("th", { class: "num" }, "New jobs checked"), h("th", { class: "num" }, "Alerts sent"), h("th", {}, "Couldn't reach"), h("th", {}, "What happened"))),
      h("tbody", {}, data.dash.runs.slice(0, 15).map((r) => h("tr", {}, h("td", {}, when(r.at)), h("td", { class: "num" }, String(r.checked)), h("td", { class: "num" }, String(r.sent)), h("td", {}, r.failed || ""), h("td", { class: "wrap soft" }, r.note || "")))))) ) : null];
}

async function actionMinutes() {
  let total = 0;
  const from = new Date().toISOString().slice(0, 8) + "01";
  for (let page = 1; page <= 10; page++) {
    const { workflow_runs: runs } = await api(`/actions/runs?per_page=100&page=${page}&created=%3E%3D${from}`);
    for (const r of runs) total += Math.max(1, Math.ceil((Date.parse(r.updated_at) - Date.parse(r.run_started_at)) / 60000));
    if (runs.length < 100) break;
  }
  return total;
}

function settingsPage() {
  const c = data.config, lines = (list) => list.join("\n"), split = (t) => t.split("\n").map((l) => l.trim()).filter(Boolean);
  const number = (value, min, max) => h("input", { type: "number", min, max, value });
  const f = {
    cutoff: number(c.min_score, 0, 100), alerts: number(c.max_alerts_per_run, 1, 50), years: number(c.reject_if_min_years_at_least, 1, 20), half: number(c.skill_half_life_days, 1, 365),
    calls: number(c.jsearch.calls_per_run, 0, 10), posted: h("select", {}, Object.entries({ today: "Today", "3days": "Last 3 days", week: "Last week", month: "Last month" }).map(([v, n]) => h("option", { value: v }, n))),
    jsearch: h("textarea", { rows: 9, value: lines(c.jsearch.queries) }), jooble: h("textarea", { rows: 9, value: lines(c.jooble.queries) }), wants: h("textarea", { rows: 5, value: data.preferences }),
  };
  f.posted.value = c.jsearch.date_posted;
  const scores = data.dash?.scores || [], preview = h("p", {}), chart = h("div");
  const draw = () => {
    const cut = Math.min(100, Math.max(0, +f.cutoff.value || 0)), jobs = data.dash?.jobs || [];
    preview.textContent = `A cutoff of ${cut} would have sent ${jobs.filter((x) => x.score >= cut).length} of the last ${plural(jobs.length, "job")}.`;
    chart.replaceChildren(columns(scores.map((v, i) => ({ value: v, name: `Score ${i * 5} to ${i === 19 ? 100 : i * 5 + 4}`, label: i % 4 === 0 ? String(i * 5) : "", dim: i * 5 + 4 < cut })), { title: "Scores of every job checked", unit: "job", cut: { at: cut / 5, text: `Cutoff ${cut}` } }));
  };
  f.cutoff.addEventListener("input", draw);
  const save = async () => {
    for (const el of [f.cutoff, f.alerts, f.years, f.half, f.calls]) if (el.value === "" || !el.checkValidity()) { el.focus(); throw new Error(`Enter a number from ${el.min} to ${el.max}.`); }
    if (!split(f.jsearch.value).length || !split(f.jooble.value).length) throw new Error("Keep at least one search in each list.");
    const text = await editFile("config.json", (before) => {
      const n = JSON.parse(before);
      Object.assign(n, { min_score: +f.cutoff.value, max_alerts_per_run: +f.alerts.value, reject_if_min_years_at_least: +f.years.value, skill_half_life_days: +f.half.value });
      Object.assign(n.jsearch, { calls_per_run: +f.calls.value, date_posted: f.posted.value, queries: split(f.jsearch.value) });
      n.jooble.queries = split(f.jooble.value);
      return JSON.stringify(n, null, 2) + "\n";
    }, "Change settings");
    data.config = JSON.parse(text);
    data.preferences = await editFile("preferences.txt", () => f.wants.value.trim() + "\n", "Change preferences");
    toast("Settings saved. The next search uses them.");
    refreshView();
  };
  if (scores.some(Boolean)) draw();
  return [h("h1", {}, "Settings"),
    h("section", { class: "sheet stack" }, h("h2", {}, "What you want"), h("label", {}, "Tell the AI which jobs and locations suit you. Leave out your name and contact details.", f.wants)),
    h("section", { class: "sheet stack" }, h("h2", {}, "Alerts"), h("div", { class: "fields" }, h("label", {}, "Lowest score for an alert", f.cutoff), h("label", {}, "Most alerts per search", f.alerts), h("label", {}, "Skip jobs asking for this many years", f.years), h("label", {}, "Days until skill demand halves", f.half)), preview, chart),
    h("section", { class: "sheet stack" }, h("h2", {}, "Searches"), h("div", { class: "fields" }, h("label", {}, "JSearch calls per search", f.calls), h("label", {}, "Only jobs posted within", f.posted)),
      h("div", { class: "two" }, h("label", {}, "JSearch searches, one per line", f.jsearch), h("label", {}, "Jooble searches, one per line", f.jooble))),
    h("div", { class: "row" }, h("button", { class: "main", onclick: act(save) }, "Save settings"), h("button", { disabled: !!job, onclick: act(() => dispatch("check")) }, "Test all connections"))];
}

// ---------- frame ----------

function drawRail() {
  const rail = $(".rail");
  if (!rail) return;
  const fresh = (data.dash?.jobs || []).filter((j) => j.status !== "low score" && !applicationOf(j.key)).length;
  const counts = { jobs: fresh, applications: data.applications.rows.filter((r) => !["saved", "hidden"].includes(r.status)).length, drafts: data.dash?.drafts?.length || 0, companies: data.companies.rows.length };
  rail.replaceChildren(h("div", { class: "brand" }, "CareerPilot"),
    ...Object.entries(PAGES).map(([id, [name]]) => h("a", { href: "#" + id, "aria-current": pageName() === id ? "page" : null }, name, counts[id] ? h("span", { class: "count" }, String(counts[id])) : null)),
    h("div", { class: "foot" }, job ? h("p", { class: "small soft", style: { padding: ".5rem" } }, `${MODES[job.mode] || "Running"} now`) : null,
      h("button", { class: "plain", onclick: act(async () => { await load(); refreshView(); toast("Up to date."); }) }, "Refresh"),
      h("button", { class: "plain", onclick: () => { store.clear(); token = ""; location.reload(); } }, "Sign out")));
  if (rail.scrollWidth > rail.clientWidth) rail.scrollLeft = $("[aria-current]", rail).offsetLeft - 16;
}

/** Redraw the page, unless that would throw away something you're typing. */
function refreshView(force) {
  if (!$("main")) return;
  drawRail();
  if (!force && (ui.unsaved || (ui.page === pageName() && ["settings", "drafts"].includes(ui.page) && $("main").contains(document.activeElement) && /TEXTAREA|INPUT/.test(document.activeElement.tagName)))) return;
  ui.page = pageName();
  document.title = `${PAGES[ui.page][0]} | CareerPilot`;
  $("main").replaceChildren(...PAGES[ui.page][1]().flat().filter(Boolean));
}

window.addEventListener("hashchange", () => {
  if (!$("main") || pageName() === ui.page) return;
  if (ui.unsaved && !confirm("Leave without saving your changes?")) { history.replaceState(null, "", "#" + ui.page); return; }
  ui.unsaved = false;
  refreshView(true);
  scrollTo(0, 0);
});
window.addEventListener("beforeunload", (e) => { if (ui.unsaved) e.preventDefault(); });
setInterval(drawStatus, 1000);

async function open() {
  await load();
  $("#toasts").replaceChildren();
  $("#app").replaceChildren(h("div", { class: "frame" }, h("nav", { class: "rail", "aria-label": "Pages" }), h("main")));
  refreshView(true);
  resumeWatching().catch(() => {});
}

function gate(problem) {
  const owner = location.hostname.endsWith(".github.io") ? location.hostname.replace(".github.io", "") : "";
  const name = h("input", { value: repo || (owner && `${owner}/CareerPilot`), placeholder: "yourname/CareerPilot", autocapitalize: "off", spellcheck: "false" });
  const key = h("input", { type: "password", autocomplete: "off", placeholder: "github_pat_…" }), keep = h("input", { type: "checkbox", checked: true });
  const submit = async () => {
    repo = name.value.trim().replace(/^https:\/\/github\.com\//, "").replace(/\/+$/, "");
    token = key.value.trim();
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("Write the repository as yourname/repository.");
    if (!token) throw new Error("Paste your GitHub token.");
    await open();
    store.set("cp-repo", repo, true);
    store.set("cp-token", token, keep.checked);
  };
  $("#app").replaceChildren(h("div", { class: "gate" }, h("h1", {}, "CareerPilot"), problem ? h("p", { class: "bad" }, problem) : h("p", { class: "soft" }, "Connect it to the private repository where your job finder runs."),
    h("div", { class: "sheet stack" }, h("label", {}, "Repository", name), h("label", {}, "GitHub token", key), h("label", { class: "check" }, keep, "Remember me on this device"),
      h("button", { class: "main", onclick: act(submit) }, "Connect"),
      h("details", {}, h("summary", {}, "How to get a token"), h("ol", {}, ["On GitHub, open Settings, Developer settings, Personal access tokens, Fine-grained tokens.", "Press Generate new token and choose an expiry date.", "Under Only select repositories, pick the job finder repository and nothing else.", "Under Repository permissions, set Actions and Contents to Read and write.", "Create it, copy it and paste it above."].map((t) => h("li", {}, t)))),
      h("p", { class: "small soft" }, "The token is kept in this browser and sent only to GitHub. Don't choose Remember me on a shared computer."))));
}

if (token && repo) open().catch((e) => gate(e.message)); else gate();
