// Tune & chart page. Slider choices are saved so the artist list (other tab) picks them up.
import { getShortlist } from "./api.js";
import { mapChart } from "./charts.js";

const TUNE = "echoai_tuning_v1";
const DEFAULTS = { size: 90, growth: 90, year: 2023, base: 5 };
const IDS = [["s-size", "size"], ["s-growth", "growth"], ["s-year", "year"], ["s-base", "base"]];
const $ = (id) => document.getElementById(id);
const n0 = (x) => Math.round(Number(x) || 0).toLocaleString("en-US");
let s = { ...DEFAULTS };
try { s = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(TUNE) || "{}") }; } catch { /* keep defaults */ }
let th = null, seq = 0, timer = 0;

function save() { try { localStorage.setItem(TUNE, JSON.stringify(s)); } catch { /* private mode */ } }
function text() {
  if (!th) return;
  $("o-size").textContent = `Fewer than ${n0(th.recent_cutoff)} listeners a month, smaller than ${s.size}% of artists.`;
  $("o-growth").textContent = `Growth of +${n0(th.growth_cutoff * 100)}% or more, faster than ${s.growth}% of artists.`;
  $("o-year").textContent = `Debuted in ${s.year} or later.`;
  $("o-base").textContent = `At least ${s.base} listeners a month in March to May, which avoids misleading tiny starts.`;
}
async function load() {
  const my = ++seq;
  const p = { min_release: `${s.year}-01-01`, min_baseline: s.base, size_pct: s.size / 100, growth_pct: s.growth / 100, sort_by: "growth_desc" };
  try {
    const [em, nr] = await Promise.all([getShortlist({ ...p, scope: "emerging", limit: 300 }), getShortlist({ ...p, scope: "all", status: "near", limit: 60 })]);
    if (my !== seq) return;
    th = em.thresholds; text();
    $("x-count").textContent = `${n0(em.total)} artists qualify with these settings.`;
    $("map-caption").textContent = "Each dot is an artist. Higher means faster growth; further left means a smaller audience. The green zone is what we call emerging. Grey dots are near misses. Established acts are left out so the dots stay readable. Hover a dot for its numbers.";
    $("map").innerHTML = mapChart([...em.artists, ...nr.artists], th, null) || `<p class="sub">Not enough artists to chart with these settings.</p>`;
  } catch (e) { console.error(e); $("x-count").innerHTML = `We couldn’t load the data. Is the server still running?`; }
}
function sync() { IDS.forEach(([id, k]) => ($(id).value = s[k])); }
IDS.forEach(([id, k]) => $(id).addEventListener("input", (e) => { s[k] = +e.target.value; save(); text(); clearTimeout(timer); timer = setTimeout(load, 250); }));
$("reset-tuning").addEventListener("click", () => { s = { ...DEFAULTS }; save(); sync(); load(); });
sync(); load();
