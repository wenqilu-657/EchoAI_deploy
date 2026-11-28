// EchoAI: Find -> Verify -> Shortlist. State lives in one object; every render reads from it.
import { getOptions, getShortlist, getArtist, getTrend, getFans, getTracks, getSummary, searchSeeds, getInsights } from "./api.js";
import { sparkline, trendChart, heat } from "./charts.js";

const SEED_HINT = "We match on who listens to both, since genre tags are missing for many artists.";
const DEFAULTS = { size: 90, growth: 90, year: 2023, base: 5 };
const STORE = "echoai_shortlist_v4";
const TUNE = "echoai_tuning_v1"; // written by explore.html (the "Tune & chart" tab)
const loadTuning = () => { try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(TUNE) || "{}") }; } catch { return { ...DEFAULTS }; } };
const state = {
  kind: "rising", seed: null, country: "", genre: "", checks: new Set(), ins: null, view: "list", s: loadTuning(), cmp: new Set(),
  rows: [], total: 0, countries: [], near: [], th: null, summary: null, popularSeeds: [],
  shown: 12, selected: null, seq: 0, tray: [], detail: null,
};

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const n0 = (x) => Math.round(Number(x) || 0).toLocaleString("en-US");
const pct = (g) => `+${n0(g * 100)}%`;
let regionNames = null;
try { regionNames = new Intl.DisplayNames(["en"], { type: "region" }); } catch { /* old browser: show codes */ }
const country = (c) => { if (!c || c === "Unknown" || c === "None") return "Country unknown"; try { return regionNames?.of(c) || c; } catch { return c; } };
const genres = (g) => (g ? g.split("; ").slice(0, 2).join(", ") : "no genre tags");
const year = (d) => (d ? String(d).slice(0, 4) : "unknown");
const meta = (a) => `${country(a.country)} · ${genres(a.top_genres)} · debuted ${year(a.first_release_date)}`;
const enc = encodeURIComponent;
const spotify = (a) => `/api/go/spotify/${a.artist_id}`; // server sends you to their profile when known, else a search
const youtube = (a) => `/api/go/youtube/${a.artist_id}`;
const CONF = {
  strong: ["✓", "Strong signal"], promising: ["◆", "Promising"], early: ["!", "Early signal"],
};
const sig = (a) => (CONF[a.confidence] || CONF.early)[1];
const sigTxt = (a) => `${(CONF[a.confidence] || CONF.early)[0]} ${sig(a)}`; // symbol + words, so the signal never relies on colour alone
const confPill = (c) => `<span class="pill ${c || "early"}"><span aria-hidden="true">${(CONF[c] || CONF.early)[0]}</span>${(CONF[c] || CONF.early)[1]}</span>`;

// ---------- storage ----------
try { state.tray = JSON.parse(localStorage.getItem(STORE) || "[]"); } catch { state.tray = []; }
const saveTray = () => { try { localStorage.setItem(STORE, JSON.stringify(state.tray)); } catch { /* private mode */ } };
const inTray = (id) => state.tray.some((t) => t.artist_id === id);
function toggleTray(a) {
  if (inTray(a.artist_id)) state.tray = state.tray.filter((t) => t.artist_id !== a.artist_id);
  else {
    const keep = ["artist_id", "name", "country", "top_genres", "baseline", "recent", "growth", "confidence", "soundalike_name"];
    state.tray.push(Object.fromEntries(keep.map((k) => [k, a[k] ?? null])));
    toast(`${a.name} added to your shortlist`);
  }
  saveTray(); renderTrayCount(); refreshAddButtons(); if (!$("tray").hidden) renderTray();
}

// ---------- query ----------
function params(extra = {}) {
  const s = state.s;
  return {
    min_release: `${s.year}-01-01`, min_baseline: s.base, size_pct: s.size / 100, growth_pct: s.growth / 100,
    country: state.country, genre: state.genre, checks: [...state.checks].join(","), seed_id: state.seed?.artist_id,
    preset: state.kind === "steady" ? "steady" : state.kind === "new" ? "debut" : "",
    sort_by: "growth_desc", ...extra,
  };
}

async function load() {
  const my = ++state.seq;
  $("result-line").textContent = "Finding artists…";
  try {
    const wantNear = state.kind === "rising";
    const insP = getInsights(params()).catch(() => null);
    const [em, nr] = await Promise.all([
      getShortlist(params({ scope: "emerging", limit: state.seed ? 60 : 300 })),
      wantNear ? getShortlist(params({ scope: "all", status: "near", limit: 60, preset: "" })) : Promise.resolve({ artists: [], total: 0 }),
    ]);
    if (my !== state.seq) return; // a newer request replaced this one
    state.countries = em.countries; state.rows = em.artists; state.total = em.total; state.near = nr.artists; state.th = em.thresholds; state.ins = await insP;
    state.shown = 12;
    render();
  } catch (e) {
    console.error(e);
    $("result-line").innerHTML = `We couldn’t load artists. Is the server running? <button class="link-btn" id="retry">Try again</button>`;
  }
}

// ---------- render: find ----------
function why(a) {
  if (state.seed && a.seed_share != null) return `${n0(a.seed_share * 100)}% of their listeners also play ${esc(state.seed.name)}.`;
  return a.soundalike_name ? `Their fans also play ${esc(a.soundalike_name)}.` : "Their fans don’t cluster around one well-known artist yet.";
}
function nearReason(a) {
  const gap = state.th.growth_cutoff - a.growth;
  return `Growth of ${pct(a.growth)} is ${n0(gap * 100)} points short of the +${n0(state.th.growth_cutoff * 100)}% bar.`;
}
// ---------- artist pictures: a coloured tile with initials now, the Spotify picture once it arrives ----------
const HUES = [329, 357, 220, 55, 300, 20];
function art(a, cls = "") {
  let h = 0; for (const ch of a.name || "") h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const hue = HUES[h % HUES.length], init = (a.name || "?").replace(/[^\p{L}\p{N} ]/gu, "").split(" ").filter(Boolean).slice(0, 2).map((w) => [...w][0]).join("").toUpperCase();
  return `<div class="art ${cls}" data-mbid="${esc(a.artist_mbid || "")}" data-name="${esc(a.name || "")}" style="--h:${hue}" aria-hidden="true"><span>${esc(init)}</span></div>`;
}
const imgCache = new Map(); let imgBusy = 0; const imgQueue = [];
function hydrateArt(root = document) {
  root.querySelectorAll(".art[data-mbid]:not([data-done])").forEach((el) => {
    const id = el.dataset.mbid; el.dataset.done = "1";
    if (!id) return;
    if (imgCache.has(id)) return paintArt(el, imgCache.get(id));
    imgQueue.push([el, id]); pumpImg();
  });
}
function paintArt(el, url) {
  if (!url) return;
  const im = new Image(); im.alt = ""; im.referrerPolicy = "no-referrer";
  im.onload = () => { el.append(im); el.classList.add("has-img"); }; im.src = url;
}
function pumpImg() { // 3 at a time, so the server can keep to MusicBrainz's one-request-a-second limit
  while (imgBusy < 3 && imgQueue.length) {
    const [el, id] = imgQueue.shift(); imgBusy++;
    (imgCache.has(id) ? Promise.resolve(imgCache.get(id)) : fetch(`/api/img/${id}?name=${encodeURIComponent(el.dataset.name || "")}`).then((r) => (r.ok ? r.json() : { url: null })).then((d) => d.url).catch(() => null))
      .then((url) => { imgCache.set(id, url); paintArt(el, url); }).finally(() => { imgBusy--; pumpImg(); });
  }
}

function card(a, i, near) {
  const v = [3, 4, 5, 6, 7, 8].map((m) => a[`listeners_2026_0${m}`] ?? 0);
  const added = inTray(a.artist_id);
  return `<article class="card ${near ? "is-near" : ""}" data-conf="${near ? "near" : a.confidence || "early"}" data-id="${a.artist_id}">
    ${art(a, "card-art")}
    <div class="card-top">
      <div class="card-id">${near ? "" : `<span class="rank">#${i + 1}</span>`}<h3>${esc(a.name)}</h3><p class="meta">${esc(meta(a))}</p></div>
      ${near ? "" : confPill(a.confidence)}
    </div>
    <div class="rise">
      <div class="rise-nums"><b>${n0(a.baseline)}</b><span class="arrow" aria-hidden="true">→</span><span class="sr">to</span><b>${n0(a.recent)}</b>
        <small>listeners a month · <span class="up">${pct(a.growth)}</span></small></div>
      ${sparkline(v)}
    </div>
    <p class="${near ? "near-why" : "why"}">${near ? nearReason(a) : why(a)}</p>
    <div class="card-actions">
      <button type="button" class="btn btn-ghost" data-act="open">See the evidence</button>
      <a class="btn btn-ghost btn-listen" href="${spotify(a)}" target="_blank" rel="noopener noreferrer" aria-label="Listen to ${esc(a.name)} on Spotify (opens a new tab)">▶ Listen</a>
      <button type="button" class="btn btn-ghost btn-add" data-act="add" aria-pressed="${added}">${added ? "✓ Added" : "+ Add"}</button>
    </div>
  </article>`;
}

function render() {
  const { rows, total, th } = state;
  const shown = rows.slice(0, state.shown);
  $("cards").innerHTML = shown.map((a, i) => card(a, i, false)).join("");
  $("more").hidden = state.shown >= rows.length;
  $("more").textContent = `Show ${Math.max(0, Math.min(12, rows.length - state.shown))} more`;
  $("empty").hidden = rows.length > 0;
  if (!rows.length) renderEmpty();
  $("result-line").textContent = rows.length
    ? `${n0(total)} ${total === 1 ? "artist matches" : "artists match"}${total > rows.length ? ` · showing the top ${rows.length}` : ""} · ${state.seed ? `closest to ${state.seed.name} first` : "fastest growth first"}`
    : "No artists match all of this together";
  renderCountries(); renderChips(); renderNear(); renderHow(); renderInsights(); renderBars(); renderMore(); renderView();
  renderCover(); hydrateArt();
}

// the playlist-cover collage at the top: the four fastest-rising artists in the current list
function renderCover() {
  const top = state.rows.slice(0, 4);
  $("mix-cover").hidden = top.length < 4;
  if (top.length < 4) return;
  $("mix-tiles").innerHTML = top.map((a) => art(a)).join("");
  $("mix-names").textContent = top.map((a) => a.name).join(" · ");
}
$("mix-open").addEventListener("click", () => $("open-pl").click());

function renderCountries() {
  const list = [...state.countries];
  if (state.country && !list.some((c) => c.country === state.country)) list.push({ country: state.country, n: 0 });
  $("country").innerHTML = `<option value="">Any country</option>` + list.map((c) => `<option value="${esc(c.country)}">${esc(country(c.country))} (${c.n})</option>`).join("");
  $("country").value = state.country;
}

function renderEmpty() {
  const btns = [];
  if (state.seed) btns.push(`<button class="btn btn-ghost" data-fix="seed">Remove “fans also play ${esc(state.seed.name)}”</button>`);
  if (state.country) btns.push(`<button class="btn btn-ghost" data-fix="country">Show every country</button>`);
  if (state.genre) btns.push(`<button class="btn btn-ghost" data-fix="genre">Show every genre</button>`);
  if (state.checks.size) btns.push(`<button class="btn btn-ghost" data-fix="checks">Drop the evidence checks</button>`);
  if (state.kind !== "rising") btns.push(`<button class="btn btn-ghost" data-fix="kind">Switch to all emerging</button>`);
  if (JSON.stringify(state.s) !== JSON.stringify(DEFAULTS)) btns.push(`<button class="btn btn-ghost" data-fix="sliders">Reset the “emerging” settings</button>`);
  const head = state.seed ? `No emerging artist shares listeners with ${esc(state.seed.name)}`
    : state.kind === "new" ? "No brand-new artist clears the bar right now" : "Nothing fits every choice at once";
  $("empty").innerHTML = `<h3>${head}</h3>
    <p>The bar for “emerging” is strict on purpose, so some combinations come up empty. Loosen one choice:</p>${btns.join("")}`;
}

function renderChips() {
  const chips = [];
  if (state.seed) chips.push(["seed", `Fans also play ${state.seed.name}`]);
  if (state.country) chips.push(["country", `From ${country(state.country)}`]);
  if (state.genre) chips.push(["genre", `Plays ${state.genre}`]);
  if (state.checks.size) chips.push(["checks", `Passes ${state.checks.size} evidence ${state.checks.size === 1 ? "check" : "checks"}`]);
  if (JSON.stringify(state.s) !== JSON.stringify(DEFAULTS)) chips.push(["sliders", "Custom “emerging” settings"]);
  $("active-chips").innerHTML = chips.map(([k, t]) => `<span class="chip">${esc(t)}<button type="button" data-fix="${k}" aria-label="Remove: ${esc(t)}">×</button></span>`).join("");
}

function renderNear() {
  const near = state.near.slice(0, 6);
  $("near-wrap").hidden = !near.length;
  if (!near.length) return;
  $("near-sub").textContent = `Small enough and new enough, but growth fell just short. These are the closest misses, useful for judging whether the bar is in the right place.`;
  $("near").innerHTML = near.map((a, i) => card(a, i, true)).join("");
}

function renderHow() {
  const th = state.th, s = state.s, sm = state.summary;
  if (!th || !sm) return;
  $("how-def").textContent = `An artist counts as emerging when they debuted in ${s.year} or later, had at least ${s.base} listeners a month in March to May, now have fewer than ${n0(th.recent_cutoff)} listeners a month, and grew by at least +${n0(th.growth_cutoff * 100)}% since spring. The two cutoffs come from ranking the ${n0(th.n_scored)} artists we scored.`;
}

// ---------- insights, bars, map ----------
function renderInsights() {
  const ins = state.ins, box = $("insights");
  box.hidden = !ins || !ins.cards.length;
  if (box.hidden) return;
  $("ins-cards").innerHTML = ins.cards.map((c, i) => {
    const big = c.action?.type === "country" ? country(c.big) : c.big;
    const label = c.action?.type === "kind" ? "Show only brand new" : "Show them";
    return `<article class="ins"><p class="kicker">${esc(c.kicker)}</p><p class="big">${esc(big)}</p><p>${esc(c.text)}</p>${c.items ? `<ul class="ins-list">${c.items.map((x) => `<li><span>${esc(x.label)}</span><b>${x.pct == null ? "–" : x.pct + "%"}</b></li>`).join("")}</ul>` : ""}${c.action ? `<button type="button" class="link-btn" data-ins="${i}">${label}</button>` : ""}</article>`;
  }).join("");
}
function barList(items, key, selected, label) {
  const list = [...items];
  if (selected && !list.some((x) => x[key] === selected)) list.push({ [key]: selected, n: 0 });
  const max = Math.max(...list.map((x) => x.n), 1);
  return list.map((x) => `<button type="button" class="bar" data-bar="${key}" data-v="${esc(x[key])}" aria-pressed="${x[key] === selected}" style="--w:${(x.n / max) * 100}%"><b>${esc(label(x[key]))}</b><span>${n0(x.n)}</span></button>`).join("");
}
function renderBars() {
  const ins = state.ins, box = $("bars-wrap");
  box.hidden = !ins;
  if (!ins) return;
  $("bars-country").innerHTML = barList(ins.countries, "country", state.country, (c) => (c === "Unknown" ? "Not listed" : country(c)));
  $("bars-genre").innerHTML = barList(ins.genres, "genre", state.genre, (g) => g);
  const t = ins.untagged_genre, n = ins.n_scope;
  $("genre-note").textContent = n ? `${n0(t)} of ${n0(n)} artists (${Math.round((t / n) * 100)}%) have no genre tag, so these bars undercount.` : "";
  $("country-note").textContent = "“Not listed” means MusicBrainz has no country for the artist.";
}
const phone = matchMedia("(max-width: 640px)");
phone.addEventListener("change", () => renderView());
function renderView() {
  // "Fans also play" is the orbit map on wide screens and rows of tiles on phones, where the map gets too small
  const fans = state.view === "orbit" && state.rows.length > 0, narrow = phone.matches, map = fans && narrow, orb = fans && !narrow;
  $("map-view").hidden = !map; $("orbit-view").hidden = !orb; $("cards").hidden = map || orb; $("more").hidden = map || orb || state.shown >= state.rows.length;
  document.querySelectorAll(".vt").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.view === state.view)));
  if (orb) return renderOrbit();
  if (!map) return;
  $("sound-map").innerHTML = shelves(state.rows);
  hydrateArt($("sound-map"));
  $("map2-cap").textContent = `Each row is a well-known artist. The artists in it are emerging acts whose fans also play that artist, fastest growth first. Swipe a row sideways, tap an artist for the evidence, or tap “All” to open the whole group.`;
}

// hub-and-spoke: one well-known artist in the middle, emerging artists orbit it.
// Distance from the centre = share of their listeners who also play the hub artist (closer = more overlap).
function renderOrbit() {
  const groups = new Map();
  state.rows.forEach((r) => { if (r.soundalike_name) (groups.get(r.soundalike_name) || groups.set(r.soundalike_name, []).get(r.soundalike_name)).push(r); });
  const names = [...groups.keys()].sort((x, y) => groups.get(y).length - groups.get(x).length);
  if (!names.length) { $("orbit").innerHTML = '<p class="sub">None of the loaded artists has a close match to a well-known act.</p>'; return; }
  if (!groups.has(state.hub)) state.hub = names[0];
  $("orbit-pick").innerHTML = names.map((n) => `<option value="${esc(n)}" ${n === state.hub ? "selected" : ""}>${esc(n)} (${groups.get(n).length})</option>`).join("");
  const g = [...groups.get(state.hub)].sort((x, y) => y.growth - x.growth).slice(0, 40);
  const sh = g.map((r) => r.soundalike_share || 0), lo = Math.min(...sh), hi = Math.max(...sh);
  const dist = (r) => 24 + (hi > lo ? 1 - ((r.soundalike_share || 0) - lo) / (hi - lo) : 0.5) * 20; // % of box: 24 (most overlap) .. 44
  const pos = (rad, ang) => `left:${50 + rad * Math.cos(ang)}%;top:${50 + rad * Math.sin(ang)}%`;
  const big = g.slice(0, 6), dots = g.slice(6);
  $("orbit").innerHTML = `<svg class="orbit-rings" viewBox="0 0 100 100" aria-hidden="true">${[24, 34, 44].map((r) => `<circle cx="50" cy="50" r="${r}"/>`).join("")}</svg>
    <button type="button" class="hub smh" data-cluster="${esc(state.hub)}" aria-label="Open the whole ${esc(state.hub)} group"><span>${esc(state.hub)}</span></button>
    ${dots.map((r, i) => `<button type="button" class="od sm" data-id="${r.artist_id}" data-conf="${esc(r.confidence || "early")}" style="${pos(dist(r), i * 2.39996)}" aria-label="${esc(r.name)}, ${pct(r.growth)}, ${sig(r)}" title="${esc(r.name)} · ${pct(r.growth)} · ${sig(r)}"><span class="od-name ${Math.cos(i * 2.39996) < 0 ? "l" : ""}">${esc(r.name)}</span></button>`).join("")}
    ${big.map((r, i) => `<button type="button" class="op sm" data-id="${r.artist_id}" data-conf="${esc(r.confidence || "early")}" style="${pos(dist(r), -Math.PI / 2 + i * Math.PI / 3)}" aria-label="${esc(r.name)}, ${pct(r.growth)}, ${sig(r)}">${art(r, "op-art")}<span class="op-name">${esc(r.name)}</span><span class="op-gain">${pct(r.growth)}</span><span class="op-badge" aria-hidden="true">${(CONF[r.confidence] || CONF.early)[0]}</span></button>`).join("")}`;
  hydrateArt($("orbit"));
  $("orbit-cap").textContent = `${n0(g.length)} emerging artists whose fans also play ${state.hub}. The closer to the middle, the bigger the share of their fans who also play ${state.hub}. The six fastest growers have pictures (the badge shows the signal: ✓ strong, ◆ promising, ! early); the small dots are the rest. Click any one for the evidence.`;
}

// one shelf per sound-alike group, like a streaming home page
function shelves(rows) {
  const groups = new Map();
  rows.forEach((r) => { const k = r.soundalike_name || "No close match"; (groups.get(k) || groups.set(k, []).get(k)).push(r); });
  const list = [...groups.entries()].sort((x, y) => (x[0] === "No close match") - (y[0] === "No close match") || y[1].length - x[1].length);
  return list.map(([name, g]) => {
    g = [...g].sort((x, y) => y.growth - x.growth);
    const title = name === "No close match" ? "Fans don’t cluster around one well-known artist" : `Their fans also play ${esc(name)}`;
    return `<section class="shelf" aria-label="${esc(title.replace(/&[a-z#0-9]+;/g, ""))}">
      <div class="shelf-head"><h3>${title}</h3><button type="button" class="link-btn smh" data-cluster="${esc(name)}">All ${n0(g.length)} ›</button></div>
      <div class="shelf-row" tabindex="0">${g.map((a) => `<button type="button" class="tile sm" data-id="${a.artist_id}" data-conf="${esc(a.confidence || "early")}" aria-label="${esc(a.name)}, ${pct(a.growth)}, ${esc((CONF[a.confidence] || CONF.early)[1])}">
        ${art(a, "tile-art")}<span class="tile-name">${esc(a.name)}</span><span class="tile-gain">${pct(a.growth)}</span><span class="tile-sub">${n0(a.baseline)} → ${n0(a.recent)} a month</span><span class="tile-sig">${sigTxt(a)}</span></button>`).join("")}</div>
    </section>`;
  }).join("");
}
document.querySelectorAll(".vt").forEach((b) => b.addEventListener("click", () => { state.view = b.dataset.view; renderView(); }));
$("orbit-pick").addEventListener("change", (e) => { state.hub = e.target.value; renderOrbit(); });
$("orbit").addEventListener("click", (e) => {
  const h = e.target.closest(".smh"); if (h) return openCluster(h.dataset.cluster);
  const g = e.target.closest(".sm"); if (g) openArtist(+g.dataset.id, g);
});
$("sound-map").addEventListener("click", (e) => {
  const h = e.target.closest(".smh"); if (h) return openCluster(h.dataset.cluster);
  const g = e.target.closest(".sm"); if (g) openArtist(+g.dataset.id, g);
});
$("sound-map").addEventListener("keydown", (e) => {
  if (e.key !== "Enter" && e.key !== " ") return;
  const h = e.target.closest(".smh"), g = e.target.closest(".sm");
  if (h) { e.preventDefault(); openCluster(h.dataset.cluster); } else if (g) { e.preventDefault(); openArtist(+g.dataset.id, g); }
});

// ---------- one sound-alike group, in a pop-up ----------
let clRows = [];
function openCluster(name) {
  // every loaded artist whose listeners overlap with this established act, fastest growth first
  clRows = state.rows.filter((r) => (r.soundalike_name || "No close match") === name).sort((a, b) => b.growth - a.growth);
  if (!clRows.length) return;
  const g = clRows.map((r) => r.growth).sort((x, y) => x - y), med = g[Math.floor(g.length / 2)];
  const by = (c) => clRows.filter((r) => (r.confidence || "early") === c).length;
  const cc = {}; clRows.forEach((r) => { if (r.country) cc[r.country] = (cc[r.country] || 0) + 1; });
  const top = Object.entries(cc).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([k, v]) => `${country(k)} (${v})`).join(", ");
  $("cl-title").textContent = name === "No close match" ? "Artists with no close match" : `Artists whose fans also play ${name}`;
  $("cl-body").innerHTML = `<p class="pl-sum">${n0(clRows.length)} emerging ${clRows.length === 1 ? "artist" : "artists"} in this group · median growth ${pct(med)} · ${by("strong")} strong, ${by("promising")} promising, ${by("early")} early${top ? ` · mostly from ${esc(top)}` : ""}. Click <i>See evidence</i> to open an artist, or add the whole group to your shortlist.</p>` +
    clRows.map((a, i) => `<div class="pl-row cl-row"><span class="n">${i + 1}</span><div><p><b>${esc(a.name)}</b> ${confPill(a.confidence)}</p><p class="meta">${esc(meta(a))} · ${n0(a.baseline)} → ${n0(a.recent)} listeners a month · ${pct(a.growth)}</p></div><div class="cl-act"><button type="button" class="link-btn" data-clopen="${a.artist_id}">See evidence</button><a class="btn btn-ghost" href="${spotify(a)}" target="_blank" rel="noopener noreferrer" aria-label="Listen to ${esc(a.name)} on Spotify (opens a new tab)">▶ Listen</a></div></div>`).join("");
  $("cl").showModal();
}
$("cl-close").addEventListener("click", () => $("cl").close());
$("cl").addEventListener("click", (e) => {
  if (e.target === $("cl")) return $("cl").close();
  const o = e.target.closest("[data-clopen]");
  if (o) { $("cl").close(); openArtist(+o.dataset.clopen, null); } // close first: the evidence drawer would sit behind a modal
});
$("cl-add").addEventListener("click", () => { clRows.filter((a) => !inTray(a.artist_id)).forEach(toggleTray); $("cl").close(); toast(`${clRows.length} artists are in your shortlist`); });
$("bars-wrap").addEventListener("click", (e) => {
  const b = e.target.closest(".bar"); if (!b) return;
  const on = b.getAttribute("aria-pressed") === "true", k = b.dataset.bar;
  if (k === "country") { state.country = on ? "" : b.dataset.v; $("country").value = state.country; } else state.genre = on ? "" : b.dataset.v;
  load(); showView("find"); toast(on ? "Filter cleared." : "Filter applied. Showing the matching artists.");
});
$("ins-cards").addEventListener("click", (e) => {
  const i = e.target.dataset.ins; if (i === undefined) return;
  const a = state.ins.cards[+i].action;
  if (a.type === "country") { state.country = a.value; $("country").value = a.value; }
  if (a.type === "genre") state.genre = a.value;
  if (a.type === "kind") { state.kind = "new"; document.querySelector('input[name="kind"][value="new"]').checked = true; $("kind-hint").textContent = KIND_HINT.new; }
  load(); showView("find"); toast("Filter applied. Showing the matching artists.");
});

// ---------- more ways to look (superfans, breakouts, debut years) ----------
let moreTab = "superfans";
function renderMore() {
  const ins = state.ins, box = $("more-wrap");
  box.hidden = !ins || !ins.superfans;
  if (box.hidden) return;
  document.querySelectorAll(".tabs button").forEach((b) => { const on = b.dataset.tab === moreTab; b.setAttribute("aria-selected", String(on)); b.tabIndex = on ? 0 : -1; });
  const pane = $("more-pane");
  pane.setAttribute("aria-labelledby", `tab-${moreTab}`);
  if (moreTab === "superfans") {
    pane.innerHTML = `<p class="sub">Small audiences that replay an artist far more than average. A devoted core is how cult followings start.</p><div class="rowlist">${ins.superfans.map((a) =>
      `<div class="rowitem"><span><b>${esc(a.name)}</b><br><small>${n0(a.recent)} listeners a month</small></span><b>${a.plays.toFixed(1)} plays each</b><button type="button" class="link-btn" data-open="${a.artist_id}">See the evidence</button></div>`).join("")}</div>`;
  } else if (moreTab === "breakouts") {
    const max = Math.max(...ins.breakouts.map((b) => b.n), 1);
    pane.innerHTML = `<p class="sub">The month each artist had its biggest one-month jump. A tall bar means many artists took off then.</p><div class="cols">${ins.breakouts.map((b) =>
      `<div class="col"><b>${n0(b.n)}</b><div class="colbar" style="--h:${(b.n / max) * 100}"></div><span class="m">${b.month}</span><span class="nm">${b.top.map((a) => `<button type="button" data-open="${a.artist_id}">${esc(a.name)}</button>`).join("")}</span></div>`).join("")}</div>`;
  } else {
    // bar height = listeners a typical artist adds (growth % runs high for new artists, so it is only a small label)
    const val = (c) => (c.gain == null ? c.growth : c.gain), max = Math.max(...ins.cohorts.map(val), 0.01);
    pane.innerHTML = `<p class="sub">How many listeners a month a typical artist adds, by the year they debuted. Growth percentages run higher for newer artists because they start from almost nothing, so the bars use listeners added instead. Click a name to see one of that year's fastest growers.</p><div class="cols">${ins.cohorts.map((c) =>
      `<div class="col">${c.gain == null ? `<b>${pct(c.growth)}</b>` : `<b>+${n0(c.gain)}</b><small class="meta">listeners a month</small>`}<div class="colbar t" style="--h:${(val(c) / max) * 100}"></div><span class="m">Debuted ${c.year}</span><small class="meta">${n0(c.n)} artists${c.gain == null ? "" : ` · growth ${pct(c.growth)}`}</small>${(c.top || []).length ? `<span class="nm">${c.top.map((a) => `<button type="button" data-open="${a.artist_id}">${esc(a.name)}</button>`).join("")}</span>` : ""}</div>`).join("")}</div>`;
  }
}
document.querySelector(".tabs").addEventListener("click", (e) => { const t = e.target.closest("[data-tab]"); if (t) { moreTab = t.dataset.tab; renderMore(); } });
document.querySelector(".tabs").addEventListener("keydown", (e) => {
  if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
  const tabs = [...document.querySelectorAll(".tabs button")], i = tabs.findIndex((b) => b.dataset.tab === moreTab);
  moreTab = tabs[(i + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length].dataset.tab; renderMore(); $(`tab-${moreTab}`).focus();
});
$("more-pane").addEventListener("click", (e) => {
  const gw = e.target.closest("[data-gw]"), op = e.target.closest("[data-open]");
  if (gw) { pickSeed({ artist_id: +gw.dataset.gw, name: gw.dataset.name }); showView("find", false); $("seed").scrollIntoView({ behavior: "smooth", block: "center" }); }
  if (op) openArtist(+op.dataset.open, op);
});

// ---------- balanced 10-artist mix ----------
function buildMix(rows) {
  const rank = { strong: 3, promising: 2, early: 1 };
  const passed = (a) => ["chk_every_month", "chk_many_tracks", "chk_real_gain", "chk_fans_return"].filter((k) => a[k] === true).length;
  const sorted = [...rows].sort((a, b) => (rank[b.confidence] - rank[a.confidence]) || (passed(b) - passed(a)) || (b.growth - a.growth));
  const caps = (relax) => (relax === null ? { anchor: 99, country: 99, genre: 99 } : { anchor: relax ? 4 : 2, country: relax ? 6 : 3, genre: relax ? 6 : 3 }); // tight caps first, then looser, then fill
  const pick = [], used = new Set();
  for (const relax of [false, true, null]) {
    const cap = caps(relax), cnt = { anchor: {}, country: {}, genre: {} };
    pick.forEach((a) => { const k = [a.soundalike_name || "none", a.country || "?", (a.top_genres || "").split("; ")[0] || "?"]; cnt.anchor[k[0]] = (cnt.anchor[k[0]] || 0) + 1; cnt.country[k[1]] = (cnt.country[k[1]] || 0) + 1; cnt.genre[k[2]] = (cnt.genre[k[2]] || 0) + 1; });
    for (const a of sorted) {
      if (pick.length >= 10) break;
      if (used.has(a.artist_id)) continue;
      const an = a.soundalike_name || "none", co = a.country || "?", ge = (a.top_genres || "").split("; ")[0] || "?";
      if ((cnt.anchor[an] || 0) >= cap.anchor) continue;
      if (co !== "?" && (cnt.country[co] || 0) >= cap.country) continue;
      if (ge !== "?" && (cnt.genre[ge] || 0) >= cap.genre) continue;
      pick.push(a); used.add(a.artist_id);
      cnt.anchor[an] = (cnt.anchor[an] || 0) + 1; cnt.country[co] = (cnt.country[co] || 0) + 1; cnt.genre[ge] = (cnt.genre[ge] || 0) + 1;
    }
  }
  return pick;
}
let mix = [];
$("open-pl").addEventListener("click", () => {
  mix = buildMix(state.rows);
  if (!mix.length) { toast("No artists to build a mix from. Loosen a filter first."); return; }
  const anchors = new Set(mix.map((a) => a.soundalike_name).filter(Boolean)).size, countries = new Set(mix.map((a) => a.country).filter(Boolean)).size;
  $("pl-body").innerHTML = `<p class="pl-sum">Picks the strongest evidence first, then spreads the list across different well-known artists their fans play, countries and genres where it can. This mix covers ${anchors} of those well-known ${anchors === 1 ? "artist" : "artists"} and ${countries} ${countries === 1 ? "country" : "countries"}, from your current filters.</p>` +
    mix.map((a, i) => `<div class="pl-row"><span class="n">${i + 1}</span><div><p><b>${esc(a.name)}</b> ${confPill(a.confidence)}</p><p class="meta">${esc(meta(a))} · ${n0(a.baseline)} → ${n0(a.recent)} listeners a month${a.soundalike_name ? ` · like ${esc(a.soundalike_name)}` : ""}</p></div><a class="btn btn-ghost" href="${spotify(a)}" target="_blank" rel="noopener noreferrer" aria-label="Listen to ${esc(a.name)} on Spotify (opens a new tab)">▶ Listen</a></div>`).join("");
  $("pl").showModal();
});
$("pl-close").addEventListener("click", () => $("pl").close());
$("pl").addEventListener("click", (e) => { if (e.target === $("pl")) $("pl").close(); });
$("pl-add").addEventListener("click", () => { mix.filter((a) => !inTray(a.artist_id)).forEach(toggleTray); $("pl").close(); toast(`${mix.length} artists are in your shortlist`); });

// ---------- seed combobox ----------
let seedItems = [], seedIdx = -1, seedTimer = 0;
const seedBox = $("seed"), seedList = $("seed-list");
function showSeeds(items) {
  seedItems = items; seedIdx = -1;
  seedList.innerHTML = items.length
    ? items.map((a, i) => `<li role="option" id="seed-o${i}" data-i="${i}" aria-selected="false"><span>${esc(a.name)}</span><small>${esc(country(a.country))}</small></li>`).join("")
    : `<li class="none" role="option" aria-disabled="true">No match. Try an established artist, like BTS.</li>`;
  seedList.hidden = false; seedBox.setAttribute("aria-expanded", "true");
}
function hideSeeds() { seedList.hidden = true; seedBox.setAttribute("aria-expanded", "false"); seedBox.removeAttribute("aria-activedescendant"); }
function pickSeed(a) {
  state.seed = a; seedBox.value = a.name; $("seed-clear").hidden = false; hideSeeds();
  $("seed-hint").textContent = `Ranked by how much more than chance their listeners also play ${a.name}.`;
  load();
}
function clearSeed(reload = true) {
  state.seed = null; seedBox.value = ""; $("seed-clear").hidden = true;
  $("seed-hint").textContent = SEED_HINT;
  if (reload) load();
}
seedBox.addEventListener("focus", () => { if (!state.seed && !seedBox.value) showSeeds(state.popularSeeds); });
seedBox.addEventListener("input", () => {
  if (state.seed && seedBox.value !== state.seed.name) { // user edited the text: drop the seed, keep what they typed
    state.seed = null; $("seed-clear").hidden = true; $("seed-hint").textContent = SEED_HINT; load();
  }
  clearTimeout(seedTimer);
  seedTimer = setTimeout(async () => {
    try { showSeeds(await searchSeeds(seedBox.value.trim(), 8)); } catch { hideSeeds(); }
  }, 150);
});
seedBox.addEventListener("keydown", (e) => {
  if (seedList.hidden && e.key === "ArrowDown") { showSeeds(state.popularSeeds); return; }
  if (seedList.hidden) return;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    if (!seedItems.length) return;
    seedIdx = (seedIdx + (e.key === "ArrowDown" ? 1 : -1) + seedItems.length) % seedItems.length;
    [...seedList.children].forEach((li, i) => li.setAttribute("aria-selected", String(i === seedIdx)));
    seedBox.setAttribute("aria-activedescendant", `seed-o${seedIdx}`);
  } else if (e.key === "Enter" && seedIdx >= 0) { e.preventDefault(); pickSeed(seedItems[seedIdx]); }
  else if (e.key === "Escape") hideSeeds();
});
seedList.addEventListener("mousedown", (e) => { // mousedown so it fires before the input blurs
  const li = e.target.closest("li[data-i]"); if (li) { e.preventDefault(); pickSeed(seedItems[+li.dataset.i]); }
});
seedBox.addEventListener("blur", () => setTimeout(hideSeeds, 120));
$("seed-clear").addEventListener("click", () => { clearSeed(true); seedBox.focus(); });

// ---------- finder controls ----------
const KIND_HINT = {
  rising: "Every artist that clears the bar, fastest growth first.",
  new: "Little or no audience in spring, then appeared.",
};
document.querySelectorAll('input[name="kind"]').forEach((r) => r.addEventListener("change", () => {
  state.kind = r.value; $("kind-hint").textContent = KIND_HINT[r.value]; load();
}));
document.querySelectorAll('input[name="chk"]').forEach((i) => i.addEventListener("change", () => { i.checked ? state.checks.add(i.value) : state.checks.delete(i.value); load(); }));
$("country").addEventListener("change", (e) => { state.country = e.target.value; load(); });
function resetSliders() { state.s = { ...DEFAULTS }; try { localStorage.removeItem(TUNE); } catch { /* private mode */ } }
// the "Tune & chart" tab saves its sliders; pick them up when they change
window.addEventListener("storage", (e) => { if (e.key === TUNE) { state.s = loadTuning(); load(); } });

// delegated clicks: chips, empty-state fixes, retry, show more
document.addEventListener("click", (e) => {
  const fix = e.target.closest("[data-fix]");
  if (fix) {
    const k = fix.dataset.fix;
    if (k === "seed") clearSeed(false);
    if (k === "country") { state.country = ""; $("country").value = ""; }
    if (k === "genre") state.genre = "";
    if (k === "checks") { state.checks.clear(); document.querySelectorAll('input[name="chk"]').forEach((i) => (i.checked = false)); }
    if (k === "kind") { state.kind = "rising"; document.querySelector('input[name="kind"][value="rising"]').checked = true; $("kind-hint").textContent = KIND_HINT.rising; }
    if (k === "sliders") resetSliders();
    load(); return;
  }
  if (e.target.id === "retry") { load(); return; }
});
$("more").addEventListener("click", () => { state.shown += 12; render(); });

// cards (results + near misses)
function onCardClick(e) {
  const art = e.target.closest(".card"); if (!art) return;
  const id = +art.dataset.id, a = [...state.rows, ...state.near].find((r) => r.artist_id === id);
  if (!a) return;
  const act = e.target.closest("[data-act]")?.dataset.act;
  if (act === "add") toggleTray(a);
  else openArtist(id, art.querySelector('[data-act="open"]'));
}
$("cards").addEventListener("click", onCardClick);
$("near").addEventListener("click", onCardClick);

function refreshAddButtons() {
  document.querySelectorAll(".card").forEach((c) => {
    const b = c.querySelector('[data-act="add"]'), on = inTray(+c.dataset.id);
    if (b) { b.setAttribute("aria-pressed", String(on)); b.textContent = on ? "✓ Added" : "+ Add"; }
  });
  if (state.detail) setDetailAdd();
}

// ---------- verify: artist drawer ----------
let lastFocus = null;
function openLayer(el, from) {
  lastFocus = from || document.activeElement;
  $("scrim").hidden = false; el.hidden = false; document.body.style.overflow = "hidden"; el.focus();
}
function closeLayers() {
  ["drawer", "tray"].forEach((id) => ($(id).hidden = true));
  $("scrim").hidden = true; document.body.style.overflow = "";
  state.selected = null; state.detail = null;
  lastFocus?.focus?.();
}
$("scrim").addEventListener("click", closeLayers);
$("d-close").addEventListener("click", closeLayers);
$("t-close").addEventListener("click", closeLayers);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if ($("how").open) $("how").close(); else if (!$("drawer").hidden || !$("tray").hidden) closeLayers();
  }
  if (e.key === "Tab") { // keep focus inside the open drawer
    const el = !$("drawer").hidden ? $("drawer") : !$("tray").hidden ? $("tray") : null; if (!el) return;
    const f = [...el.querySelectorAll("button, a[href], input")].filter((x) => !x.disabled && x.offsetParent !== null);
    if (!f.length) return;
    const first = f[0], last = f[f.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }
});

const CHECKS = [
  ["chk_every_month", "Growth is sustained"],
  ["chk_many_tracks", "Not a one-song wonder"],
  ["chk_real_gain", "A meaningful gain"],
  ["chk_fans_return", "Fans keep coming back"],
];
function checkText(key, ok, a, trend) {
  const v = trend.slice(3).map((t) => n0(t.listeners)).join(", ");
  const t = {
    chk_every_month: [`Up in June, July and August (${v}) against ${n0(a.baseline)} a month before.`, `Not every recent month beat the earlier average, so the rise may come from one burst.`],
    chk_many_tracks: [`Their biggest song is ${n0(a.track_dependency * 100)}% of recent listeners, so interest spreads across their music.`, `One song drives ${n0(a.track_dependency * 100)}% of recent listeners. That points to a single hit, not a catalog.`],
    chk_real_gain: [`${a.recent - a.baseline >= 0 ? "+" : ""}${n0(a.recent - a.baseline)} listeners a month.`, `Only ${a.recent - a.baseline >= 0 ? "+" : ""}${n0(a.recent - a.baseline)} listeners a month. Small numbers can swing by chance.`],
    chk_fans_return: [`Listeners play them about ${Number(a.stickiness).toFixed(1)} times each.`, `Listeners average ${Number(a.stickiness).toFixed(1)} plays each, so interest may be casual.`],
  }[key];
  return ok === null || ok === undefined ? "We have no song-level data for this artist." : ok ? t[0] : t[1];
}
const VERDICT = {
  strong: ["Looks like genuine momentum.", "Every check we can run passes."],
  promising: ["Promising, with one thing to check.", "Look at the flagged item below before you commit."],
  early: ["Early signal. Verify before you commit.", "More than one check failed, so treat this as a lead, not a pick."],
};
async function openArtist(id, from) {
  state.selected = id;
  $("d-name").textContent = "Loading…"; $("d-meta").textContent = "";
  $("d-body").innerHTML = `<div class="skeleton"></div><div class="skeleton"></div>`;
  $("d-add").hidden = true;
  openLayer($("drawer"), from);
  try {
    const [a, trend, fans, tracks] = await Promise.all([getArtist(id), getTrend(id), getFans(id, 5), getTracks(id, 3)]);
    if (state.selected !== id) return;
    state.detail = a;
    $("d-name").textContent = a.name; $("d-meta").textContent = meta(a);
    const [vh, vs] = VERDICT[a.confidence] || VERDICT.early;
    const checks = CHECKS.map(([k, label]) => {
      const ok = a[k], cls = ok === true ? "yes" : ok === false ? "no" : "na", mark = ok === true ? "✓" : ok === false ? "!" : "–";
      return `<li class="check ${cls}"><i aria-hidden="true">${mark}</i><div><b>${label}<span class="sr">: ${ok === true ? "passed" : ok === false ? "check this" : "no data"}</span></b><span>${esc(checkText(k, ok, a, trend))}</span></div></li>`;
    }).join("");
    const fansHtml = fans.length
      ? `<ul class="fans">${fans.map((f) => `<li class="fan"><span>${esc(f.name)}</span><span>${n0(f.share_of_fans * 100)}%</span><span class="bar"><i style="width:${Math.min(100, f.share_of_fans * 100)}%"></i></span></li>`).join("")}</ul>`
      : `<p class="note">Not enough overlapping listeners to say yet.</p>`;
    const t0 = tracks[0];
    const trackHtml = t0
      ? `<div class="track">Their most-played recording went from ${n0(t0.baseline)} to ${n0(t0.recent)} listeners a month. <a href="${esc(t0.url)}" target="_blank" rel="noopener">Open it on MusicBrainz ↗</a></div>`
      : `<p class="note">No song-level data for this artist.</p>`;
    $("d-body").innerHTML = `
      <div class="verdict ${a.confidence}">${vh}<small>${vs}</small></div>
      <p>From <b>${n0(a.baseline)}</b> to <b>${n0(a.recent)}</b> listeners a month since spring, <span class="up">${pct(a.growth)}</span>.</p>
      <section class="sec"><h3>Can we trust this growth?</h3><p class="sub">Four rules of thumb, not statistical proof.</p><ul class="checks">${checks}</ul></section>
      <section class="sec"><h3>Listeners each month</h3><p class="sub">Distinct listeners, March to August 2026.</p>${trendChart(trend)}</section>
      <section class="sec"><h3>Who else their listeners play</h3><p class="sub">Share of this artist’s listeners who also play each established act.</p>${fansHtml}</section>
      <section class="sec"><h3>What’s driving it</h3>${trackHtml}</section>
      <section class="sec"><h3>Hear them</h3><p class="sub">Goes to their own page when we know it. Otherwise it searches by name, so results may include other artists with the same name.</p>
        <div class="listen-row"><a class="btn btn-ghost" href="${spotify(a)}" target="_blank" rel="noopener noreferrer">Spotify ↗</a><a class="btn btn-ghost" href="${youtube(a)}" target="_blank" rel="noopener noreferrer">YouTube ↗</a>${a.artist_mbid ? `<a class="btn btn-ghost" href="https://musicbrainz.org/artist/${esc(a.artist_mbid)}" target="_blank" rel="noopener noreferrer">MusicBrainz ↗</a>` : ""}</div></section>
      <p class="note">Counts are listeners in the ListenBrainz sample, not total streams.</p>`;
    $("d-add").hidden = false; setDetailAdd();
  } catch (e) {
    console.error(e);
    $("d-name").textContent = "Couldn’t load this artist"; $("d-body").innerHTML = `<p>Please close this and try again.</p>`;
  }
}
function setDetailAdd() {
  const on = inTray(state.detail.artist_id);
  $("d-add").textContent = on ? "✓ In your shortlist (tap to remove)" : "Add to shortlist";
}
$("d-add").addEventListener("click", () => { if (state.detail) toggleTray(state.detail); });

// ---------- shortlist ----------
function renderTrayCount() { $("tray-count").textContent = state.tray.length; }
function renderTray() {
  const t = state.tray;
  $("t-sub").textContent = t.length ? `${t.length} ${t.length === 1 ? "artist" : "artists"}` : "";
  $("t-body").innerHTML = t.length
    ? t.map((a) => `<div class="t-row"><b>${esc(a.name)}</b><p>${n0(a.baseline)} → ${n0(a.recent)} listeners a month · ${pct(a.growth)}${a.soundalike_name ? ` · like ${esc(a.soundalike_name)}` : ""}</p><label><input type="checkbox" data-cmp="${a.artist_id}" ${state.cmp.has(a.artist_id) ? "checked" : ""}> Compare</label><button type="button" class="link-btn" data-rm="${a.artist_id}">Remove</button></div>`).join("")
    : `<div class="t-empty"><p><b>Nothing here yet.</b></p><p>Add artists you’d consider for a playlist, then copy or download the list.</p></div>`;
  ["t-copy", "t-csv", "t-clear"].forEach((id) => ($(id).disabled = !t.length));
  state.cmp = new Set([...state.cmp].filter((id) => inTray(id)));
  setCmpButton();
}
$("open-shortlist").addEventListener("click", (e) => { renderTray(); openLayer($("tray"), e.currentTarget); });
function setCmpButton() {
  const n = state.cmp.size; $("t-compare").disabled = n < 2;
  $("t-compare").textContent = n < 2 ? "Compare (tick 2–3)" : `Compare ${n}`;
}
$("t-body").addEventListener("change", (e) => {
  const id = +e.target.dataset.cmp; if (!id) return;
  if (e.target.checked && state.cmp.size >= 3) { e.target.checked = false; toast("Compare up to 3 at a time."); return; }
  e.target.checked ? state.cmp.add(id) : state.cmp.delete(id); setCmpButton();
});
const CHK = [["chk_every_month", "Growth is sustained"], ["chk_many_tracks", "Not a one-song wonder"], ["chk_real_gain", "A meaningful gain"], ["chk_fans_return", "Fans keep coming back"]];
$("t-compare").addEventListener("click", async () => {
  $("cmp-body").innerHTML = `<div class="skeleton"></div>`; $("cmp").showModal();
  try {
    const arts = await Promise.all([...state.cmp].map((id) => getArtist(id)));
    const row = (label, f) => `<tr><th scope="row">${label}</th>${arts.map((a) => `<td>${f(a)}</td>`).join("")}</tr>`;
    // each check shows its number, so "! 2.1 plays per listener (bar: 3)" explains itself
    const cell = (ok, text) => ok === null || ok === undefined ? `<span class="na">– ${text}</span>` : `<span class="${ok ? "ok" : "flag"}">${ok ? "✓" : "!"} ${text}</span>`;
    const up = (a) => [6, 7, 8].filter((m) => (a[`listeners_2026_0${m}`] ?? 0) > a.baseline).length;
    const gain = (a) => Math.round(a.recent - a.baseline);
    const checkRows = [
      ["Growth is sustained", (a) => cell(a.chk_every_month, `Above the spring average in ${up(a)} of 3 recent months`)],
      ["Not a one-song wonder", (a) => cell(a.chk_many_tracks, a.chk_many_tracks == null ? "No song data" : `Top song is ${n0(a.track_dependency * 100)}% of listeners`)],
      ["A meaningful gain", (a) => cell(a.chk_real_gain, `${gain(a) >= 0 ? "+" : ""}${gain(a)} listeners a month (bar: +10)`)],
      ["Fans keep coming back", (a) => cell(a.chk_fans_return, `${Number(a.stickiness).toFixed(1)} plays per listener (bar: 3.0)`)],
    ];
    const passed = (a) => CHK.filter(([k]) => a[k] === true).length;
    const best = arts.reduce((m, a) => (passed(a) > passed(m) ? a : m), arts[0]);
    const fast = arts.reduce((m, a) => (a.growth > m.growth ? a : m), arts[0]);
    const tie = arts.filter((a) => passed(a) === passed(best)).length > 1;
    const summary = `<p class="cmp-sum"><b>${tie ? "Evidence is mixed" : `${esc(best.name)} has the strongest evidence`}</b>${tie ? "" : ` (${passed(best)} of 4 checks pass)`}. ${esc(fast.name)} is growing fastest (${pct(fast.growth)}), from ${n0(fast.baseline)} to ${n0(fast.recent)} listeners${fast.baseline < 10 ? ", a small base, so one or two people move that number" : ""}.</p>`;
    $("cmp-body").innerHTML = summary + `<table class="cmp"><thead><tr><th></th>${arts.map((a) => `<th scope="col">${esc(a.name)}<br><small class="meta">${esc(meta(a))}</small></th>`).join("")}</tr></thead><tbody>
      ${row("Listeners a month", (a) => `<span class="big">${n0(a.baseline)} → ${n0(a.recent)}</span><br><span class="up">${pct(a.growth)}</span>`)}
      ${row("Month by month", (a) => heat([3, 4, 5, 6, 7, 8].map((m) => a[`listeners_2026_0${m}`] ?? 0)))}
      ${row("Our read", (a) => confPill(a.confidence) + `<br><small class="meta">${passed(a)} of 4 checks pass</small>`)}
      ${checkRows.map(([l, f]) => row(l, f)).join("")}
      ${row("Their listeners also play", (a) => a.soundalike_name ? `${esc(a.soundalike_name)} (${n0(a.soundalike_share * 100)}%)` : `<span class="na">No close match</span>`)}
      ${row("Hear them", (a) => `<a href="${spotify(a)}" target="_blank" rel="noopener noreferrer">Spotify ↗</a> · <a href="${youtube(a)}" target="_blank" rel="noopener noreferrer">YouTube ↗</a>`)}
    </tbody></table>`;
  } catch (err) { console.error(err); $("cmp-body").innerHTML = `<p>Couldn’t load these artists. Please try again.</p>`; }
});
$("cmp-close").addEventListener("click", () => $("cmp").close());
$("cmp").addEventListener("click", (e) => { if (e.target === $("cmp")) $("cmp").close(); });
$("t-body").addEventListener("click", (e) => { const id = e.target.dataset.rm; if (id) { state.tray = state.tray.filter((a) => a.artist_id !== +id); saveTray(); renderTrayCount(); renderTray(); refreshAddButtons(); } });
$("t-clear").addEventListener("click", () => { if (confirm("Remove everyone from your shortlist?")) { state.tray = []; saveTray(); renderTrayCount(); renderTray(); refreshAddButtons(); } });
const line = (a) => `${a.name} (${country(a.country)}): ${n0(a.baseline)} → ${n0(a.recent)} listeners a month, ${pct(a.growth)}. ${(CONF[a.confidence] || CONF.early)[1]}.${a.soundalike_name ? ` Fans also play ${a.soundalike_name}.` : ""}`;
$("t-copy").addEventListener("click", async () => {
  const text = `Playlist shortlist\n\n${state.tray.map(line).join("\n")}`;
  try { await navigator.clipboard.writeText(text); toast("Copied. Paste it anywhere."); } catch { toast("Couldn’t copy. Use Download CSV instead."); }
});
const cell = (v) => { let s = String(v ?? ""); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return `"${s.replace(/"/g, '""')}"`; }; // blocks spreadsheet formula injection
$("t-csv").addEventListener("click", () => {
  const head = ["Artist", "Country", "Genres", "Listeners/month before", "Listeners/month now", "Growth (%)", "Confidence", "Fans also play"];
  const body = state.tray.map((a) => [a.name, country(a.country), a.top_genres || "", Math.round(a.baseline), Math.round(a.recent), Math.round(a.growth * 100), (CONF[a.confidence] || CONF.early)[1], a.soundalike_name || ""].map(cell).join(","));
  const url = URL.createObjectURL(new Blob([[head.map(cell).join(","), ...body].join("\n")], { type: "text/csv;charset=utf-8" }));
  const l = document.createElement("a"); l.href = url; l.download = "echoai-shortlist.csv"; l.click(); URL.revokeObjectURL(url);
});

// ---------- dialog + toast ----------
$("open-how").addEventListener("click", () => $("how").showModal());
$("how-close").addEventListener("click", () => $("how").close());
$("how").addEventListener("click", (e) => { if (e.target === $("how")) $("how").close(); });
let toastTimer = 0;
function toast(msg) { const t = $("toast"); t.textContent = msg; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), 2400); }

// ---------- init ----------
async function init() {
  renderTrayCount();
  try {
    const [opts, sum] = await Promise.all([getOptions(), getSummary()]);
    state.summary = sum; state.popularSeeds = opts.seeds;
    $("dataset-badge").textContent = sum.is_sample
      ? `Demo dataset · ${n0(sum.n_artists)} artists · March–August 2026`
      : `${n0(sum.n_scored)} artists tracked · March–August 2026`;
    $("lede").textContent = `${n0(sum.n_emerging)} of ${n0(sum.n_scored)} tracked artists meet our bar for emerging: small audience, fast growth. Start with the list, or narrow it below.`;
  } catch (e) { console.error(e); }
  await load();
}
init();

// ---------- top-level sections (tabs) ----------
const VIEWS = ["find", "data", "patterns"];
function showView(v, top = true) {
  VIEWS.forEach((id) => {
    const on = id === v, t = $(`view-${id}`);
    $(`panel-${id}`).hidden = !on; t.setAttribute("aria-selected", String(on)); t.tabIndex = on ? 0 : -1;
  });
  if (top) window.scrollTo({ top: 0, behavior: "smooth" });
}
$("views").addEventListener("click", (e) => {
  const t = e.target.closest("[data-view-tab]"); if (!t) return;
  showView(t.dataset.viewTab, window.scrollY > 300);
});
$("views").addEventListener("keydown", (e) => {
  if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
  const cur = VIEWS.findIndex((id) => $(`view-${id}`).getAttribute("aria-selected") === "true");
  const next = VIEWS[(cur + (e.key === "ArrowRight" ? 1 : -1) + VIEWS.length) % VIEWS.length];
  showView(next, false); $(`view-${next}`).focus();
});

// shrink the tab bar after the first screenful of scrolling
addEventListener("scroll", () => document.body.classList.toggle("compact", scrollY > 160), { passive: true });
