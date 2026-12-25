// Shelf & Spine MCP server (Cloudflare Worker). Only touches Yoni's profile ("shared").
const PROJECT = "readingtracker-73e78";
const ROOT = `projects/${PROJECT}/databases/(default)/documents`;
const API = "https://firestore.googleapis.com/v1/";
const DOC = `${ROOT}/shelf-spine/shared`;
const LOG = `${ROOT}/mcp-log/shared/changes`;

/* ---------- Google auth ---------- */
let cached;
const b64url = (d) => btoa(typeof d === "string" ? d : String.fromCharCode(...new Uint8Array(d)))
  .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function token(env) {
  if (cached && cached.exp > Date.now() + 60000) return cached.t;
  const sa = JSON.parse(atob(env.FIREBASE_SERVICE_ACCOUNT_B64.replace(/\s/g, "")));
  const now = Math.floor(Date.now() / 1000);
  const body = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" })) + "." + b64url(JSON.stringify({
    iss: sa.client_email, scope: "https://www.googleapis.com/auth/datastore",
    aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 }));
  const der = Uint8Array.from(atob(sa.private_key.replace(/-----[^-]+-----|\s/g, "")), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(body));
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST",
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: body + "." + b64url(sig) }) });
  if (!r.ok) throw new Error("Google sign-in failed: " + r.status);
  const j = await r.json();
  cached = { t: j.access_token, exp: Date.now() + j.expires_in * 1000 };
  return cached.t;
}
async function fs(env, path, init = {}) {
  const r = await fetch(API + path, { ...init, headers: { Authorization: "Bearer " + await token(env), "Content-Type": "application/json" } });
  if (!r.ok) { const e = new Error(`Firestore ${r.status}: ${(await r.text()).slice(0, 200)}`); e.status = r.status; throw e; }
  return r.json();
}

/* ---------- Firestore values. Untouched entries are written back exactly as read. ---------- */
const enc = (v) => v === null ? { nullValue: null }
  : typeof v === "boolean" ? { booleanValue: v }
  : typeof v === "number" ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v })
  : typeof v === "string" ? { stringValue: v }
  : Array.isArray(v) ? { arrayValue: { values: v.map(enc) } }
  : { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, enc(x)])) } };
const dec = (v) => "stringValue" in v ? v.stringValue
  : "integerValue" in v ? Number(v.integerValue)
  : "doubleValue" in v ? v.doubleValue
  : "booleanValue" in v ? v.booleanValue
  : "arrayValue" in v ? (v.arrayValue.values || []).map(dec)
  : "mapValue" in v ? Object.fromEntries(Object.entries(v.mapValue.fields || {}).map(([k, x]) => [k, dec(x)]))
  : "timestampValue" in v ? v.timestampValue : null;
const list = (doc, name) => doc.fields?.[name]?.arrayValue?.values || [];
// Book ids are text, goal ids are numbers
const idOf = (e) => { const v = e.mapValue?.fields?.id; return v && String(v.stringValue ?? v.integerValue ?? v.doubleValue); };
const stable = (v) => JSON.stringify(v, (_, x) => x && typeof x === "object" && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x);

/* ---------- one transaction: change single entries and log them for undo ---------- */
async function transact(env, fn) {
  for (let attempt = 0; ; attempt++) {
    const { transaction } = await fs(env, `${ROOT}:beginTransaction`, { method: "POST", body: "{}" });
    try {
      const doc = await fs(env, `${DOC}?transaction=${encodeURIComponent(transaction)}`);
      const data = { books: [...list(doc, "books")], wishlist: [...list(doc, "wishlist")], goalsMode: [...list(doc, "goalsMode")] };
      const changes = [];
      const set = (name, id, entry) => {   // entry === null removes it
        const i = data[name].findIndex((e) => idOf(e) === String(id));
        changes.push({ name, id, before: i < 0 ? null : data[name][i], after: entry });
        if (entry === null) data[name].splice(i, 1);
        else if (i < 0) data[name].push(entry);
        else data[name][i] = entry;
      };
      const { result, extraWrites = [], label } = await fn(data, set);
      const names = [...new Set(changes.map((c) => c.name))];
      const writes = [{
        update: { name: DOC, fields: Object.fromEntries(names.map((n) => [n, { arrayValue: { values: data[n] } }])) },
        updateMask: { fieldPaths: names }, currentDocument: { exists: true },
      }, ...extraWrites];
      if (label) writes.push({ update: { name: `${LOG}/${String(1e15 - Date.now()).padStart(15, "0")}-${uid()}`, fields: {
        label: enc(label),
        // stored as a JSON string: Firestore does not allow arrays directly inside arrays
        changes: enc(JSON.stringify(changes)) } } });
      await fs(env, `${ROOT}:commit`, { method: "POST", body: JSON.stringify({ transaction, writes }) });
      return result;
    } catch (e) {
      await fs(env, `${ROOT}:rollback`, { method: "POST", body: JSON.stringify({ transaction }) }).catch(() => {});
      if (e.status !== 409 || attempt >= 2) throw e;
    }
  }
}

/* ---------- app rules (mirrors index.html) ---------- */
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem" }).format(new Date());
const plusDays = (d, n) => new Date(Date.parse(d + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
function find(data, name, id) {
  const e = data[name].find((x) => idOf(x) === id);
  if (!e) throw new Error(`No ${name} entry with id ${id}. List first to get ids.`);
  return { raw: e, obj: dec(e) };
}
const patched = (raw, p) => ({ mapValue: { fields: { ...raw.mapValue.fields, ...enc(p).mapValue.fields } } });
// Mirrors stampReading() in index.html
function readPosition(b, total) {
  const pct = Number(b?.progressPercent) || 0, page = Number(b?.progressPage) || 0;
  const exact = (!pct && !page) || (page > 0 && Math.round(page / total * 100) === pct);
  return { at: exact ? page : pct * total / 100, exact };
}
function stampReading(old, book) {
  const b = { ...book }, was = Number(old?.progressPercent) || 0, now = Number(b.progressPercent) || 0;
  if (b.status === "reading" && old?.status !== "reading" && !b.dateStarted) b.dateStarted = today();
  const total = Number(b.pagesHours) || 0;
  const from = total && readPosition(old, total), to = total && readPosition(b, total);
  const moved = total ? to.at - from.at : 0;
  if (was !== now || Math.abs(moved) > 0.001) {
    const before = b.readAmounts?.[today()] || { pct: 0, units: 0, approx: false };
    b.readAmounts = { ...b.readAmounts, [today()]: { pct: before.pct + now - was, units: before.units + moved,
      approx: before.approx || (!!total && !(from.exact && to.exact)) } };
    const days = new Set(b.readDates || []);
    if (old?.progressPercentUpdatedAt) days.add(new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem" }).format(new Date(old.progressPercentUpdatedAt)));
    days.add(today());
    b.readDates = [...days].sort();
    b.progressPercentUpdatedAt = Date.now();
    if (!b.dateStarted && was === 0) b.dateStarted = today();
  }
  return b;
}
function newBook(a) {
  const status = a.status || "reading", done = status === "done", over = done || status === "dnf";
  if (done && !a.rating) throw new Error("A rating is required for a completed book.");
  const source = a.source || "Purchased";
  return stampReading(null, { id: uid(), isExample: false, title: a.title, author: a.author || "", genre: a.genre || "", subGenre: a.subGenre || "",
    format: a.format || "Physical", source, status, priority: over ? "" : "Interested", rating: status === "dnf" ? 0 : a.rating || 0,
    dateFinished: done ? a.dateFinished || today() : "", language: a.language || "English", pagesHours: a.pagesHours || "",
    review: "", notes: a.notes || "", recommendedBy: "", coverUrl: a.coverUrl || "", seriesName: a.seriesName || "",
    seriesNumber: a.seriesNumber || "", rereads: [], progressPercent: 0, progressMode: "percent", progressPage: "",
    dateStarted: a.dateStarted || "", readDates: [],
    dueDate: status === "reading" && source === "Borrowed" ? plusDays(today(), 14) : "" });
}

/* ---------- goals (mirrors goals.html) ---------- */
function readingTitle(data, title) {
  const reading = data.books.map(dec).filter((b) => b.status === "reading");
  const b = reading.find((x) => x.title.toLowerCase() === title.trim().toLowerCase());
  if (!b) throw new Error(`Goals need a currently-reading book. Options: ${reading.map((x) => x.title).join(", ") || "none"}`);
  return b.title;
}
function steps(type, { from, to, chapterNames, pageStep = 5 }) {
  let labels = [];
  if (type === "chapter" && chapterNames) labels = chapterNames.split("\n").map((l) => l.trim()).filter(Boolean);
  else {
    if (![from, to].every(Number.isInteger)) throw new Error("Give whole numbers for from and to.");
    if (type === "chapter") {
      if (from < 1 || to < from || to - from > 999) throw new Error("Chapter range is not valid.");
      for (let c = from; c <= to; c++) labels.push(`Chapter ${c}`);
    } else {
      if (to <= from || to > (type === "percentage" ? 100 : 20000)) throw new Error("Range is not valid.");
      const size = type === "percentage" ? 5 : pageStep;
      for (let start = from + 1; start <= to; ) {
        const full = Math.floor(to / size) * size;
        const end = start <= full ? Math.min(start + size - 1, full) : to;
        labels.push(type === "percentage" ? `Percentage ${start}-${end}%` : `Page ${start}-${end}`);
        start = end + 1;
      }
    }
  }
  if (!labels.length) throw new Error("No steps to create.");
  return labels.map((label) => ({ label, completed: false }));
}
function spread(ms, fromDate, toDate) {
  if (toDate < fromDate) throw new Error("dateTo is before dateFrom.");
  const days = Math.round((Date.parse(toDate) - Date.parse(fromDate)) / 864e5) + 1;
  if (!(days <= 1000)) throw new Error("Date range is not valid.");
  const base = Math.floor(ms.length / days), extra = ms.length % days;
  let i = 0;
  for (let d = 0; d < days; d++)
    for (let c = 0; c < base + (d < extra ? 1 : 0); c++) ms[i++].date = plusDays(fromDate, d);
  return ms;
}

/* ---------- tools ---------- */
const S = { type: "string" };
const F = {
  title: S, author: S, genre: S, subGenre: S, seriesName: S, seriesNumber: S, pagesHours: S, coverUrl: S, notes: S, review: S,
  format: { enum: ["Physical", "Digital", "Audio"] }, source: { enum: ["Purchased", "Borrowed", "Gift", "Free"] },
  language: { enum: ["English", "Hebrew"] }, status: { enum: ["reading", "done", "dnf"] }, priority: { enum: ["Must-read", "Interested", "Maybe"] },
  rating: { type: "number", minimum: 0, maximum: 5 }, dateFinished: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
  progressPercent: { type: "number", minimum: 0, maximum: 100 }, progressPage: { type: "number", minimum: 0 }, id: S, query: S,
  description: S, wantFormat: { enum: ["", "book", "audio"] },
  dateStarted: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
  bookTitle: S, goalType: { enum: ["percentage", "page", "chapter"] }, from: { type: "number", minimum: 0 }, to: { type: "number", minimum: 1 },
  chapterNames: S, pageStep: { enum: [5, 10] }, step: S, newStep: S, completed: { type: "boolean" }, remove: { type: "boolean" },
  date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" }, newDate: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
  dateFrom: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" }, dateTo: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
};
const pick = (...k) => Object.fromEntries(k.map((x) => [x, F[x]]));
const BOOK = ["title", "author", "genre", "subGenre", "seriesName", "seriesNumber", "pagesHours", "coverUrl", "notes", "format", "source", "language", "status", "rating", "dateStarted", "dateFinished"];
const WISH = ["title", "author", "priority", "genre", "subGenre", "seriesName", "seriesNumber", "pagesHours", "coverUrl", "description", "wantFormat"];
const WISH_REQUIRED = ["title", "author", "pagesHours", "genre", "subGenre", "description", "coverUrl"];
const GOAL = ["bookTitle", "goalType", "from", "to", "chapterNames", "pageStep", "dateFrom", "dateTo"];
const matches = (b, q) => !q || `${b.title} ${b.author} ${b.seriesName || ""}`.toLowerCase().includes(q.toLowerCase());
async function read(env, name, a) {
  const doc = await fs(env, DOC);
  return list(doc, name).map(dec).filter((b) => matches(b, a.query) && (!a.status || b.status === a.status))
    .map(({ coverUrl, ...b }) => b);
}

const TOOLS = {
  list_books: { d: "List tracked books, optionally by status or search text.", p: pick("status", "query"), ro: true,
    run: (env, a) => read(env, "books", a) },
  list_wishlist: { d: "List wishlist books.", p: pick("query"), ro: true, run: (env, a) => read(env, "wishlist", a) },
  add_book: { d: "Add a book to the tracker.", p: pick(...BOOK), r: ["title"],
    run: (env, a) => transact(env, (data, set) => {
      const b = newBook(a); set("books", b.id, enc(b));
      return { result: b, label: `add book ${b.title}` }; }) },
  update_book: { d: "Update one tracked book: progress, status, rating, dates, notes, review or details.",
    p: pick("id", ...BOOK, "review", "progressPercent", "progressPage"), r: ["id"],
    run: (env, { id, ...a }) => transact(env, (data, set) => {
      const { raw, obj } = find(data, "books", id);
      const p = { ...a };
      if ("progressPage" in p) {
        const total = Number(p.pagesHours || obj.pagesHours);
        if (!(total > 0)) throw new Error("This book has no page count; use progressPercent.");
        p.progressPage = Math.min(p.progressPage, total);
        p.progressPercent = Math.round(p.progressPage / total * 100);
        p.progressMode = "page";
      } else if ("progressPercent" in p) p.progressMode = "percent";
            if (p.status === "done") {
        if (!(p.rating || obj.rating)) throw new Error("A rating is required to complete a book. Ask for one.");
        Object.assign(p, { priority: "", dueDate: "", dateFinished: p.dateFinished || obj.dateFinished || today() });
      }
      if (p.status === "dnf") Object.assign(p, { priority: "", dueDate: "", rating: 0 });
      if (p.status === "reading" && obj.status !== "reading")
        p.dueDate = (p.source || obj.source) === "Borrowed" ? plusDays(today(), 14) : "";
      const after = stampReading(obj, { ...obj, ...p });
      for (const k of ["dateStarted", "readDates", "readAmounts", "progressPercentUpdatedAt"]) if (after[k] !== obj[k]) p[k] = after[k];
      set("books", id, patched(raw, p));
      return { result: { ...obj, ...p }, label: `update ${obj.title}` }; }) },
  add_to_wishlist: { d: "Add a book to the wishlist. Title, author, pages (pagesHours), genre, sub-genre, description and cover image URL are all required: look them up or ask, never leave them out. wantFormat is 'Want to read as': 'book' = physical/digital, 'audio' = audiobook, '' = either.",
    p: pick(...WISH), r: WISH_REQUIRED,
    run: (env, a) => transact(env, (data, set) => {
      const w = { id: uid(), isExample: false, priority: "Interested", seriesName: "", seriesNumber: "", wantFormat: "", ...a };
      set("wishlist", w.id, enc(w));
      return { result: w, label: `wishlist ${w.title}` }; }) },
  update_wishlist: { d: "Edit one wishlist book. Send only the fields to change.", p: pick("id", ...WISH), r: ["id"],
    run: (env, { id, ...a }) => transact(env, (data, set) => {
      for (const k of WISH_REQUIRED) if (k in a && !a[k].trim()) throw new Error(`${k} can't be empty`);
      const { raw, obj } = find(data, "wishlist", id);
      set("wishlist", id, patched(raw, a));
      const { coverUrl, ...result } = { ...obj, ...a };
      return { result, label: `edit wishlist ${obj.title}` }; }) },
  start_from_wishlist: { d: "Move a wishlist book to Currently Reading.", p: pick("id", "format", "source", "language"), r: ["id"],
    run: (env, a) => transact(env, (data, set) => {
      const { obj: w } = find(data, "wishlist", a.id);
      const b = newBook({ ...w, ...a, status: "reading", rating: 0, notes: "" });
      set("books", b.id, enc(b)); set("wishlist", a.id, null);
      return { result: b, label: `start ${b.title}` }; }) },
  remove_from_wishlist: { d: "Remove one wishlist book.", p: pick("id"), r: ["id"], destructive: true,
    run: (env, a) => transact(env, (data, set) => {
      const { obj } = find(data, "wishlist", a.id); set("wishlist", a.id, null);
      return { result: { removed: obj.title }, label: `remove ${obj.title} from wishlist` }; }) },
  list_goals: { d: "List the reading goals from the Goals app, with each step, its date and whether it is done.", p: {}, ro: true,
    run: async (env) => ({ today: today(), goals: list(await fs(env, DOC), "goalsMode").map(dec).map((g) => ({ ...g, id: String(g.id) })) }) },
  add_goal: { d: "Add a reading goal for a book that is currently being read. The range is split into steps spread over dateFrom to dateTo (both default to today). percentage and page goals use from/to (from = where the reader is now). chapter goals use either from/to chapter numbers or chapterNames (one per line). pageStep is pages per step (5 or 10).",
    p: pick(...GOAL), r: ["bookTitle", "goalType"],
    run: (env, a) => transact(env, (data, set) => {
      const g = { id: Date.now(), bookTitle: readingTitle(data, a.bookTitle), type: a.goalType,
        milestones: spread(steps(a.goalType, a), a.dateFrom || today(), a.dateTo || a.dateFrom || today()) };
      set("goalsMode", String(g.id), enc(g));
      return { result: { ...g, id: String(g.id) }, label: `add goal for ${g.bookTitle}` }; }) },
  update_goal: { d: "Edit a whole goal: its book, type, range or dates. Send only what changes. Done steps stay done. Use update_goal_steps to check off or change single steps.",
    p: pick("id", ...GOAL), r: ["id"],
    run: (env, { id, ...a }) => transact(env, (data, set) => {
      const { raw, obj } = find(data, "goalsMode", id);
      const type = a.goalType || obj.type, p = {};
      if (a.bookTitle) p.bookTitle = readingTitle(data, a.bookTitle);
      const dates = obj.milestones.map((m) => m.date).filter(Boolean).sort();
      const dateFrom = a.dateFrom || dates[0] || today(), dateTo = a.dateTo || dates.at(-1) || dateFrom;
      let ms;
      if (["goalType", "from", "to", "chapterNames", "pageStep"].some((k) => k in a)) {
        let range = a;
        const first = obj.milestones[0]?.label.match(/^Page (\d+)-(\d+)$/);
        const pageStep = a.pageStep || (first && first[2] - first[1] === 9 ? 10 : 5);
        if (type === obj.type && !("chapterNames" in a)) {
          const nums = obj.milestones.map((m) => m.label.match(/^(?:Percentage|Page|Chapter) (\d+)(?:-(\d+))?%?$/)).filter(Boolean);
          if (nums.length) range = { from: Math.min(...nums.map((n) => +n[1])) - (type === "chapter" ? 0 : 1),
            to: Math.max(...nums.map((n) => +(n[2] || n[1]))), ...a };
          else if (type === "chapter" && !("from" in a)) range = { chapterNames: obj.milestones.map((m) => m.label).join("\n"), ...a };
        }
        const done = obj.milestones.filter((m) => m.completed).map((m) => m.label);
        ms = steps(type, { ...range, pageStep }).map((m) => {
          const i = done.indexOf(m.label);
          if (i >= 0) done.splice(i, 1);
          return { ...m, completed: i >= 0 };
        });
        p.type = type;
      } else if (a.dateFrom || a.dateTo) ms = obj.milestones.map((m) => ({ ...m }));
      if (ms) p.milestones = spread(ms, dateFrom, dateTo);
      set("goalsMode", id, patched(raw, p));
      return { result: { ...obj, ...p, id }, label: `edit goal for ${obj.bookTitle}` }; }) },
  update_goal_steps: { d: "Check off, uncheck, rename, move or remove steps in one goal. Pick steps by their exact label (step) or by their date (date). Set completed, newStep, newDate or remove.",
    p: pick("id", "step", "date", "completed", "newStep", "newDate", "remove"), r: ["id"], destructive: true,
    run: (env, { id, step, date, completed, newStep, newDate, remove }) => transact(env, (data, set) => {
      if (!step && !date) throw new Error("Give a step label or a date.");
      const { raw, obj } = find(data, "goalsMode", id);
      const hit = (m) => (!step || m.label === step) && (!date || m.date === date);
      if (!obj.milestones.some(hit)) throw new Error("No matching step. Use list_goals to see the steps.");
      const milestones = remove ? obj.milestones.filter((m) => !hit(m)) : obj.milestones.map((m) => !hit(m) ? m : { ...m,
        ...(completed !== undefined && { completed }), ...(newStep && { label: newStep }), ...(newDate && { date: newDate }) });
      set("goalsMode", id, milestones.length ? patched(raw, { milestones }) : null);
      return { result: { ...obj, id, milestones }, label: `change goal steps for ${obj.bookTitle}` }; }) },
  remove_goal: { d: "Delete a whole reading goal.", p: pick("id"), r: ["id"], destructive: true,
    run: (env, { id }) => transact(env, (data, set) => {
      const { obj } = find(data, "goalsMode", id); set("goalsMode", id, null);
      return { result: { removed: obj.bookTitle }, label: `remove goal for ${obj.bookTitle}` }; }) },
  undo_last_change: { d: "Undo the most recent change made through this connector.", p: {}, destructive: true,
    run: async (env) => {
      const q = await fs(env, `${LOG.replace(/\/changes$/, "")}/changes?pageSize=1`);
      const last = q.documents?.[0];
      if (!last) return { message: "Nothing to undo." };
      const label = dec(last.fields.label);
      return transact(env, (data, set) => {
        for (const c of JSON.parse(dec(last.fields.changes)).reverse()) {
          const now = data[c.name].find((e) => idOf(e) === c.id) || null;
          if (stable(now && dec(now)) !== stable(c.after && dec(c.after)))
            throw new Error(`Can't undo "${label}": that entry has changed since.`);
          set(c.name, c.id, c.before);
        }
        return { result: { undone: label }, extraWrites: [{ delete: last.name }] };
      });
    } },
};

/* ---------- MCP over HTTP ---------- */
async function rpc(env, m) {
  const ok = (result) => ({ jsonrpc: "2.0", id: m.id, result });
  const err = (code, message) => ({ jsonrpc: "2.0", id: m.id, error: { code, message } });
  if (m.method === "initialize") return ok({ protocolVersion: m.params?.protocolVersion || "2025-06-18",
    capabilities: { tools: {} }, serverInfo: { name: "shelf-and-spine", version: "1.0.0" } });
  if (m.method === "ping") return ok({});
  if (m.method === "tools/list") return ok({ tools: Object.entries(TOOLS).map(([name, t]) => ({ name, description: t.d,
    inputSchema: { type: "object", properties: t.p, required: t.r || [], additionalProperties: false },
    annotations: { readOnlyHint: !!t.ro, destructiveHint: !!t.destructive } })) });
  if (m.method === "tools/call") {
    const t = TOOLS[m.params?.name];
    if (!t || !Object.hasOwn(TOOLS, m.params.name)) return err(-32602, "Unknown tool");
    try {
      const a = m.params.arguments || {};
      for (const k of t.r || []) if (!a[k] || !String(a[k]).trim()) throw new Error(`Missing ${k}`);
      for (const [k, v] of Object.entries(a)) {
        const s = Object.hasOwn(t.p, k) && t.p[k];
        if (!s || (s.enum && !s.enum.includes(v)) || (s.type && typeof v !== s.type)
          || v < s.minimum || v > s.maximum || (s.pattern && !new RegExp(s.pattern).test(v))) throw new Error(`Invalid ${k}`);
      }
      return ok({ content: [{ type: "text", text: JSON.stringify(await t.run(env, a)) }] });
    } catch (e) { return ok({ isError: true, content: [{ type: "text", text: e.message }] }); }
  }
  return err(-32601, "Method not found");
}
export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    const key = env.MCP_KEY;
    const authed = key && key.length >= 24 && (req.headers.get("Authorization") === `Bearer ${key}` || path === `/mcp/${key}`);
    if (!authed) return new Response("Not found", { status: 404 });
    if (req.method !== "POST") return new Response(null, { status: 405 });
    let m;
    try { m = await req.json(); } catch { return new Response("Bad JSON", { status: 400 }); }
    if (!m || m.id === undefined) return new Response(null, { status: 202 });
    return Response.json(await rpc(env, m));
  },
};
