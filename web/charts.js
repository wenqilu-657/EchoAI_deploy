// Tiny SVG charts. Each function returns an SVG string; app.js decides where it goes.
// Everything is labelled directly on the chart, so there are no unexplained lines.

const MONTHS = ["Mar", "Apr", "May", "Jun", "Jul", "Aug"];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const n0 = (x) => Math.round(x).toLocaleString("en-US");

// 6 values -> small line with the last point highlighted.
export function sparkline(values, w = 120, h = 36) {
  const max = Math.max(...values, 1), min = Math.min(...values, 0);
  const pad = 4;
  const pts = values.map((v, i) => [pad + (i * (w - 2 * pad)) / (values.length - 1), h - pad - ((v - min) / (max - min || 1)) * (h - 2 * pad)]);
  const [lx, ly] = pts[pts.length - 1];
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true">
    <polyline points="${pts.map((p) => p.join(",")).join(" ")}" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
    <circle cx="${lx}" cy="${ly}" r="3.5" fill="currentColor"/></svg>`;
}

// Monthly listeners, with "before" and "recent" halves shaded and averaged.
export function trendChart(rows) {
  const v = MONTHS.map((_, i) => Number(rows[i]?.listeners ?? 0));
  const W = 560, H = 250, L = 44, R = 16, T = 46, B = 34;
  const max = Math.max(...v, 5) * 1.12;
  const step = max <= 10 ? 2 : max <= 50 ? 10 : max <= 100 ? 20 : max <= 500 ? 100 : 200;
  const top = Math.ceil(max / step) * step;
  const x = (i) => L + (i * (W - L - R)) / 5;
  const y = (val) => T + (1 - val / top) * (H - T - B);
  const avg = (a) => a.reduce((s, q) => s + q, 0) / a.length;
  const bAvg = avg(v.slice(0, 3)), rAvg = avg(v.slice(3));
  const midX = (x(2) + x(3)) / 2;
  let grid = "";
  for (let t = 0; t <= top; t += step) {
    grid += `<line x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}" class="grid-line"/><text x="${L - 8}" y="${y(t) + 4}" text-anchor="end" class="axis">${t}</text>`;
  }
  const line = v.map((val, i) => `${x(i)},${y(val)}`).join(" ");
  const dots = v.map((val, i) => `<circle cx="${x(i)}" cy="${y(val)}" r="4.5" class="trend-dot ${i >= 3 ? "recent" : ""}"/><text x="${x(i)}" y="${y(val) - 10}" text-anchor="middle" class="val">${n0(val)}</text>`).join("");
  const xl = MONTHS.map((m, i) => `<text x="${x(i)}" y="${H - 10}" text-anchor="middle" class="axis">${m}</text>`).join("");
  return `<svg class="trend" viewBox="0 0 ${W} ${H}" role="img" aria-label="Listeners per month, March to August: ${v.join(", ")}">
    <rect x="${L}" y="${T - 40}" width="${midX - L}" height="${H - B - T + 40}" class="band-before"/>
    <rect x="${midX}" y="${T - 40}" width="${W - R - midX}" height="${H - B - T + 40}" class="band-recent"/>
    <text x="${(L + midX) / 2}" y="${T - 26}" text-anchor="middle" class="band-label">Before · avg ${n0(bAvg)}</text>
    <text x="${(midX + W - R) / 2}" y="${T - 26}" text-anchor="middle" class="band-label strong">Recent · avg ${n0(rAvg)}</text>
    ${grid}
    <polyline points="${line}" class="trend-line" fill="none"/>${dots}${xl}</svg>`;
}

// Audience size (x, log) against growth (y, log). Only artists near the "emerging" bar, never superstars.
export function mapChart(rows, th, selectedId) {
  const pool = rows.filter((r) => r.recent > 0 && r.baseline > 0);
  if (pool.length < 2) return "";
  const W = 720, H = 420, L = 84, R = 20, T = 20, B = 52;
  const gy = (r) => Math.max(r.growth, 0.05);
  const xmin = Math.min(...pool.map((r) => r.recent)) * 0.8, xmax = Math.max(th.recent_cutoff, ...pool.map((r) => r.recent)) * 1.15;
  const ymin = Math.min(...pool.map(gy), th.growth_cutoff) * 0.8, ymax = Math.max(...pool.map(gy)) * 1.35;
  const lx = (v) => L + ((Math.log10(v) - Math.log10(xmin)) / (Math.log10(xmax) - Math.log10(xmin))) * (W - L - R);
  const ly = (v) => T + (1 - (Math.log10(v) - Math.log10(ymin)) / (Math.log10(ymax) - Math.log10(ymin))) * (H - T - B);
  const xt = [3, 10, 30, 100, 300, 1000].filter((t) => t >= xmin && t <= xmax);
  const yt = [0.1, 0.3, 1, 3, 10, 30].filter((t) => t >= ymin && t <= ymax);
  const grid = xt.map((t) => `<line x1="${lx(t)}" x2="${lx(t)}" y1="${T}" y2="${H - B}" class="grid-line"/><text x="${lx(t)}" y="${H - B + 18}" text-anchor="middle" class="axis">${t}</text>`).join("")
    + yt.map((t) => `<line x1="${L}" x2="${W - R}" y1="${ly(t)}" y2="${ly(t)}" class="grid-line"/><text x="${L - 8}" y="${ly(t) + 4}" text-anchor="end" class="axis">+${n0(t * 100)}%</text>`).join("");
  const zx = Math.min(lx(th.recent_cutoff), W - R), zy = ly(th.growth_cutoff);
  const zone = `<rect x="${L}" y="${T}" width="${zx - L}" height="${Math.max(zy - T, 0)}" class="zone"/>
    <text x="${L + 10}" y="${Math.max(zy - 10, T + 16)}" class="zone-label">Emerging zone</text>`;
  const labelled = new Set(pool.filter((r) => r.is_emerging).sort((a, b) => b.growth - a.growth).slice(0, 1).map((r) => r.artist_id));
  if (selectedId) labelled.add(selectedId);
  const pts = [...pool].sort((a, b) => (a.artist_id === selectedId) - (b.artist_id === selectedId)).map((r) => {
    const sel = r.artist_id === selectedId, cx = lx(r.recent), cy = ly(gy(r));
    const cls = sel ? "pt sel" : r.is_emerging ? "pt em" : "pt near";
    const label = labelled.has(r.artist_id) ? `<text x="${cx + (sel ? 14 : 10)}" y="${cy + 4}" class="pt-label ${sel ? "sel" : ""}">${esc(r.name)}</text>` : "";
    return `<g class="${cls}" data-id="${r.artist_id}" tabindex="0" role="button" aria-label="${esc(r.name)}, ${n0(r.recent)} listeners a month, growth ${n0(r.growth * 100)} percent">
      <title>${esc(r.name)}: ${n0(r.recent)} listeners a month, +${n0(r.growth * 100)}%</title>
      ${sel ? `<circle cx="${cx}" cy="${cy}" r="14" class="halo"/>` : ""}<circle cx="${cx}" cy="${cy}" r="${sel ? 8 : r.is_emerging ? 6 : 4.5}" class="dot"/>${label}</g>`;
  }).join("");
  return `<svg viewBox="0 0 ${W} ${H}" class="mapsvg" preserveAspectRatio="xMidYMid meet">${zone}${grid}
    <text x="${(L + W - R) / 2}" y="${H - 8}" text-anchor="middle" class="axis-title">Listeners per month, recent (smaller is to the left)</text>
    <text transform="translate(16 ${(T + H - B) / 2}) rotate(-90)" text-anchor="middle" class="axis-title">Growth since March</text>${pts}</svg>`;
}

// Six cells, one per month, shaded by that artist's own peak: spike vs steady climb at a glance.
export function heat(values) {
  const max = Math.max(...values, 1);
  return `<div class="heat" role="img" aria-label="Listeners per month, March to August: ${values.join(", ")}">${values.map((v, i) =>
    `<span style="--a:${Math.round((v / max) * 60) + 6}%"><b>${n0(v)}</b><i>${MONTHS[i]}</i></span>`).join("")}</div>`;
}

// "Who is rising near whom": one cluster per established artist their listeners also play. Dot size = audience, colour = our read.
export function soundMap(rows) {
  const groups = new Map();
  rows.forEach((r) => { const k = r.soundalike_name || "No close match"; (groups.get(k) || groups.set(k, []).get(k)).push(r); });
  const top = [...groups.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 8);
  if (!top.length) return "";
  const W = 1000, CW = 250, CH = 290, maxN = Math.min(40, Math.max(...top.map(([, g]) => g.length)));
  const spread = Math.min(30, 105 / Math.sqrt(maxN)), grow = Math.min(1.7, spread / 13); // few dots: spread them out and draw them larger
  const cells = top.map(([name, list], gi) => {
    const cx = (gi % 4) * CW + CW / 2, cy = Math.floor(gi / 4) * CH + CH / 2 + 18;
    const dots = [...list].sort((a, b) => b.growth - a.growth).slice(0, 40).map((r, i) => {
      const a = i * 2.39996, d = spread * Math.sqrt(i + 0.6), x = cx + d * Math.cos(a), y = cy + d * Math.sin(a);
      const rad = Math.min(14, (3.5 + Math.log2(Math.max(r.recent, 2)) * 0.9) * grow), cls = r.confidence || "early";
      return `<g class="sm ${cls}" data-id="${r.artist_id}" tabindex="0" role="button" aria-label="${esc(r.name)}, ${n0(r.recent)} listeners a month, growth ${n0(r.growth * 100)} percent, ${cls} signal">
        <title>${esc(r.name)}: ${n0(r.baseline)} to ${n0(r.recent)} listeners a month, +${n0(r.growth * 100)}%</title><circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${rad.toFixed(1)}"/></g>`;
    }).join("");
    
    return `<g class="smh" data-cluster="${esc(name)}" tabindex="0" role="button" aria-label="Open the ${esc(name)} group in detail, ${list.length} emerging artists"><rect x="${cx - CW / 2 + 8}" y="${cy - CH / 2 - 14}" width="${CW - 16}" height="44" rx="10" class="smh-bg"/>
      <text x="${cx}" y="${cy - CH / 2 + 4}" text-anchor="middle" class="sm-title">${esc(name.length > 26 ? name.slice(0, 25) + "…" : name)}</text>
      <text x="${cx}" y="${cy - CH / 2 + 22}" text-anchor="middle" class="sm-sub">${list.length} emerging · open group ›</text></g>${dots}`;
  }).join("");
  const H = top.length > 4 ? 2 * CH : CH;
  return `<svg viewBox="0 0 ${W} ${H}" class="smsvg" preserveAspectRatio="xMidYMid meet">${cells}</svg>`;
}
