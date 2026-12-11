// Checks Galaxy Theatres showtimes for one location, finds DFX showings for tracked movies,
// publishes them for the app, and sends push alerts when DFX tickets go on sale,
// new DFX times are added, or an opening weekend DFX show is filling up.
//
// Tracked movies come from Firestore (private/tracked), written by the private app repo.
// Run with --dry to print results without Firestore or push.
import { getJson, setJson } from "./lib/fire.mjs";
import { getDevices, initPush, sendPush } from "./lib/push.mjs";

const DRY = process.argv.includes("--dry");
const SITE = "https://www.galaxytheatres.com";
const LOCATION = process.env.GALAXY_LOCATION || "MissionGrove";
const LOCATION_PATH = process.env.GALAXY_LOCATION_PATH || "missiongrove";
const APP_URL = "https://galaxy-theater-82fac.web.app/";
const UA = "Mozilla/5.0 (personal showtime checker; checks every 5 minutes)";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- fetching ----------
async function get(url) {
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "text/html" } });
      if (res.ok) return await res.text();
      console.error(`Galaxy ${res.status} ${url}`);
    } catch (e) {
      console.error(`Galaxy fetch error ${e.message}`);
    }
    await sleep(1500 * (i + 1));
  }
  return null;
}

const decode = (s) =>
  s.replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#39;|&#x27;/g, "'").replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim();

const norm = (s) => s.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, " ").trim();

// "12/17/2026" -> "2026-12-17"
const isoDate = (mdY) => {
  const [m, d, y] = mdY.split("/").map(Number);
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
};
const addDays = (iso, n) => {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return dt.toISOString().slice(0, 10);
};
const toMdY = (iso) => {
  const [y, m, d] = iso.split("-").map(Number);
  return `${m}/${d}/${y}`;
};
// Minutes after midnight, with after-midnight shows counted as late night of the business day.
const minutes = (t) => {
  const m = t.match(/(\d{1,2}):(\d{2})\s*([AP]M)/i);
  if (!m) return 0;
  let h = Number(m[1]) % 12;
  if (m[3].toUpperCase() === "PM") h += 12;
  let mins = h * 60 + Number(m[2]);
  if (mins < 5 * 60) mins += 24 * 60;
  return mins;
};

// Pacific time "today" as YYYY-MM-DD and minutes since midnight.
function pacificNow() {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(new Date()).map((p) => [p.type, p.value])
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, mins: Number(parts.hour) * 60 + Number(parts.minute) };
}

// ---------- parsing ----------
function parseDay(html, dateIso) {
  const movies = [];
  const items = html.split(/<div class="nowPlaying__item[ "]/).slice(1);
  for (const item of items) {
    const titleM = item.match(/class="nowPlaying__movieTitle"[^>]*title="([^"]+)"/);
    const linkM = item.match(/data-link="([^"]+)"/);
    if (!titleM) continue;
    const title = decode(titleM[1]);
    const shows = [];
    for (const block of item.split(/class="nowPlaying__amenityBlock"/).slice(1)) {
      const head = block.split(/nowPlaying__showtimes/)[0];
      const names = [...head.matchAll(/<span class="nowPlaying__amenityName">([^<]+)<\/span>/g)].map((m) => decode(m[1]));
      const iconAlt = [...head.matchAll(/class="nowPlaying__amenityIcon[^"]*"\s+alt="([^"]+)"/g)].map((m) => decode(m[1]).replace(/ icon$/i, ""));
      const format = [...new Set(names)].join(" · ") || "Standard";
      const late = /Late [A-Za-z]+ night/i.test(block);
      for (const perf of block.split(/class="performance__item"/).slice(1)) {
        const time = perf.match(/<span>\s*(\d{1,2}:\d{2}\s*[AP]M)\s*<\/span>/i)?.[1];
        if (!time) continue;
        const path = perf.match(/window\.location='([^']+)'/)?.[1] || null;
        const fill = Number(perf.match(/theaterFillGraphic__meter"\s+style="width:(\d+)%/)?.[1] ?? NaN);
        const soldOut = /sold out/i.test(perf) || /button--disabled/.test(perf);
        shows.push({
          date: dateIso,
          time: time.toUpperCase().replace(/\s+/, " "),
          mins: minutes(time),
          format,
          extras: iconAlt,
          dfx: /\bDFX\b/i.test(format),
          fill: Number.isFinite(fill) ? fill : null,
          soldOut,
          late: late && minutes(time) >= 24 * 60,
          url: path ? SITE + path : null,
          id: path ? path.split("/").pop() : `${dateIso}-${time}-${format}`,
        });
      }
    }
    movies.push({ title, link: linkM ? SITE + linkM[1] : null, shows });
  }
  return movies;
}

// Match a Galaxy listing title to a tracked TMDB title.
function matchTracked(galaxyTitle, tracked) {
  const g = norm(galaxyTitle);
  if (/\b(spanish|dubbed|subtitled|en espanol)\b/.test(g)) return null;
  const gTokens = new Set(g.split(" "));
  let best = null;
  for (const t of tracked) {
    const n = norm(t.title);
    if (g === n) return t;
    const tTokens = n.split(" ").filter((w) => !["the", "a", "an", "and", "of"].includes(w));
    const allIn = tTokens.every((w) => gTokens.has(w));
    const extra = [...gTokens].filter((w) => !n.split(" ").includes(w)).length;
    if (allIn && extra <= 4 && (!best || tTokens.length > best.score)) best = { t, score: tTokens.length };
  }
  return best?.t || null;
}

// ---------- main ----------
const now = pacificNow();
const tracked = DRY
  ? JSON.parse(process.env.TRACKED || "[]")
  : await getJson("private/tracked", []);
console.log(`Tracking ${tracked.length} movies at ${LOCATION}.`);

const home = await get(`${SITE}/movie-theater/${LOCATION_PATH}/movies`);
if (!home) {
  console.error("Could not load Galaxy. Will try again next run.");
  process.exit(0);
}
const available = [...new Set([...home.matchAll(/data-date="(\d{1,2}\/\d{1,2}\/\d{4})"/g)].map((m) => isoDate(m[1])))];

// Dates worth checking: the next 7 days, plus a week before each tracked opening through opening Sunday.
const wanted = new Set();
for (let i = 0; i < 7; i++) wanted.add(addDays(now.date, i));
for (const t of tracked) {
  if (!t.releaseDate) continue;
  for (let i = -7; i <= 3; i++) wanted.add(addDays(t.releaseDate, i));
}
const dates = available.filter((d) => wanted.has(d)).sort().slice(0, 30);
console.log(`Checking ${dates.length} dates: ${dates[0] || "none"} to ${dates[dates.length - 1] || "none"}.`);

const byMovie = {};
const unmatched = new Set();
for (const d of dates) {
  const html = await get(`${SITE}/theater/nowplaying?locationKey=${LOCATION}&amenityCode=&date=${encodeURIComponent(toMdY(d))}&isInApp=false&instanceName=`);
  if (!html) continue;
  for (const m of parseDay(html, d)) {
    const t = matchTracked(m.title, tracked);
    if (!t) { unmatched.add(m.title); continue; }
    const exact = norm(m.title) === norm(t.title);
    const entry = (byMovie[t.id] ||= { id: t.id, title: t.title, galaxyTitle: m.title, link: m.link, shows: [] });
    if (exact && m.link) { entry.link = m.link; entry.galaxyTitle = m.title; }
    // Special screenings (fan events, insider screenings) are listed under their own title.
    const event = exact ? null : m.title.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
    entry.shows.push(...m.shows.map((s) => (event ? { ...s, event } : s)));
  }
  await sleep(250);
}

// Drop shows that already started.
for (const e of Object.values(byMovie)) {
  e.shows = e.shows
    .filter((s) => s.date > now.date || (s.date === now.date && s.mins > now.mins))
    .sort((a, b) => (a.date === b.date ? a.mins - b.mins : a.date < b.date ? -1 : 1));
  e.dfxCount = e.shows.filter((s) => s.dfx).length;
}

const payload = { checked: new Date().toISOString(), location: LOCATION, movies: byMovie };
console.log(`${Object.keys(byMovie).length} tracked movies listed, ${Object.values(byMovie).reduce((n, e) => n + e.dfxCount, 0)} DFX showings.`);

if (DRY) {
  const { writeFileSync } = await import("node:fs");
  writeFileSync(process.env.DRY_OUT || "/tmp/showtimes-dry.json", JSON.stringify(payload));
  process.exit(0);
}

await setJson("public/showtimes", payload);
await initPush();

// ---------- alerts ----------
const state = await getJson("private/watchState", null);
const first = !state;
const st = state || { seen: {}, onsale: {}, warned: {} };
const events = [];
const fmtDay = (iso) => {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
};
const describe = (s) => `${fmtDay(s.date)} ${s.time}${s.soldOut ? " sold out" : s.fill != null ? ` (${s.fill}% full)` : ""}`;

for (const e of Object.values(byMovie)) {
  const t = tracked.find((x) => x.id === e.id) || {};
  const dfx = e.shows.filter((s) => s.dfx);
  if (!dfx.length) continue;
  const fresh = dfx.filter((s) => !st.seen[s.id]);
  dfx.forEach((s) => (st.seen[s.id] = 1));

  if (!st.onsale[e.id]) {
    st.onsale[e.id] = new Date().toISOString();
    // Best pick: first Thursday show at 6pm or later in the opening window, else the earliest.
    const thu = dfx.find((s) => new Date(s.date + "T12:00:00Z").getUTCDay() === 4 && s.mins >= 18 * 60 && !s.soldOut);
    const pick = thu || dfx.find((s) => !s.soldOut) || dfx[0];
    events.push({
      kind: "onsale", id: e.id,
      title: `🎟 ${e.title} DFX tickets are on sale`,
      body: `Galaxy Mission Grove just posted ${dfx.length} DFX showing${dfx.length > 1 ? "s" : ""}. ${thu ? "Thursday pick" : "Earliest"}: ${describe(pick)}.`,
    });
  } else if (fresh.length) {
    events.push({
      kind: "newtimes", id: e.id,
      title: `New DFX times for ${e.title}`,
      body: fresh.slice(0, 3).map(describe).join(", ") + (fresh.length > 3 ? ` and ${fresh.length - 3} more` : ""),
    });
  }

  // Filling up: opening weekend DFX shows crossing 75% and 90%.
  if (t.releaseDate) {
    for (const s of dfx) {
      if (s.date < addDays(t.releaseDate, -1) || s.date > addDays(t.releaseDate, 2) || s.fill == null) continue;
      const level = s.soldOut ? 100 : s.fill >= 90 ? 90 : s.fill >= 75 ? 75 : 0;
      if (level && (st.warned[s.id] || 0) < level) {
        st.warned[s.id] = level;
        events.push({
          kind: "filling", id: e.id,
          title: level === 100 ? `${e.title} DFX sold out` : `${e.title} DFX is ${s.fill}% full`,
          body: `${describe(s)}. ${level === 100 ? "Check the other times." : "Grab seats soon."}`,
        });
      }
    }
  }
}

// Keep state small: forget shows from past dates.
for (const k of Object.keys(st.seen)) if (!Object.values(byMovie).some((e) => e.shows.some((s) => s.id === k))) delete st.seen[k];
for (const k of Object.keys(st.warned)) if (!st.seen[k]) delete st.warned[k];
await setJson("private/watchState", st);

if (first) {
  console.log(`First run. Saved what's already on sale without alerting (${events.length} skipped).`);
  process.exit(0);
}

if (events.length) {
  const devices = await getDevices();
  console.log(`${events.length} alert(s) for ${devices.length} device(s).`);
  for (const ev of events) {
    for (const dev of devices) {
      if (dev.hidden.includes(ev.id)) continue;
      if (ev.kind !== "onsale" && dev.secured.includes(ev.id)) continue;
      if (ev.kind === "filling" && !dev.interested.includes(ev.id)) continue;
      await sendPush(dev, { title: ev.title, body: ev.body, url: `${APP_URL}#m-${ev.id}`, tag: `${ev.kind}-${ev.id}` });
    }
  }
}
console.log("Done.");
