"""Backend analysis for the Emerging Artist Discovery dashboard (v2.0 - Hybrid Curation Suite).

Every public function returns a pandas DataFrame (or a dict) computed from the
canonical tables built by extraction/ (definitions: DATA_DECISIONS.md & BUILD_SPEC.md v2.0).
Nothing is printed or plotted here; the API and dashboard only call these.

Data folder resolution:
1. $DSO576_DATA environment variable
2. ~/dso576_data/clean
3. Project root: data/clean
"""
import os
import threading
import time
from functools import lru_cache
from pathlib import Path
from typing import Optional

import duckdb
import numpy as np
import pandas as pd


def _resolve_data_dir() -> Path:
    if "DSO576_DATA" in os.environ:
        d = Path(os.environ["DSO576_DATA"]).expanduser()
        if (d / "artists_clean.parquet").exists():
            return d
    home_d = Path("~/dso576_data/clean").expanduser()
    if (home_d / "artists_clean.parquet").exists():
        return home_d
    repo_d = Path(__file__).resolve().parent.parent / "data" / "clean"
    if (repo_d / "artists_clean.parquet").exists():
        return repo_d
    return home_d


DATA_DIR = _resolve_data_dir()
CACHE_DIR = Path(__file__).resolve().parent.parent / "data" / "cache"   # written by backend/precompute.py
# The cache is for the full dataset only, never for the small demo fixture in data/clean.
USE_CACHE = DATA_DIR != Path(__file__).resolve().parent.parent / "data" / "clean" and (CACHE_DIR / "soundalikes.parquet").exists()
MONTHS = (202603, 202604, 202605, 202606, 202607, 202608)
BASELINE_MONTHS, RECENT_MONTHS = MONTHS[:3], MONTHS[3:]
DEFAULTS = dict(min_release="2023-01-01", min_baseline=5, size_pct=0.90, growth_pct=0.90)  # D7, D8


def _col(m):
    return f"listeners_{m // 100}_{m % 100:02d}"


_LOCK = threading.Lock()


def _con():
    with _LOCK:
        return _con_once()


@lru_cache(maxsize=1)
def _con_once():
    con = duckdb.connect()
    con.execute("SET memory_limit='2GB'")  # stay well inside a laptop's RAM
    for t in ("artists_clean", "artist_month_clean", "user_artist_clean", "recording_month", "users_flagged"):
        parquet_path = DATA_DIR / f"{t}.parquet"
        con.execute(f"CREATE VIEW {t} AS SELECT * FROM read_parquet('{parquet_path}')")
    
    b = " + ".join(_col(m) for m in BASELINE_MONTHS)
    r = " + ".join(_col(m) for m in RECENT_MONTHS)

    # Precompute established benchmark artists for taste communities
    con.execute(f"""
        CREATE VIEW established_artists AS
        SELECT artist_id, name, top_genres, country,
               ({r}) / 3.0 AS recent
        FROM artists_clean
        WHERE ({r}) / 3.0 > 87.33
    """)

    sa_cache, en_cache = CACHE_DIR / "soundalikes.parquet", CACHE_DIR / "engagement.parquet"
    if DATA_DIR == Path(__file__).resolve().parent.parent / "data" / "clean":
        sa_cache = en_cache = CACHE_DIR / "_unused_for_fixture"   # the cache is for the full dataset only
    # Precompute top soundalike match for each artist
    if sa_cache.exists():   # fast path: built once by `python -m backend.precompute`
        con.execute(f"CREATE VIEW artist_soundalikes AS SELECT target_id, est_id, est_name, shared, share FROM read_parquet('{sa_cache}')")
    else:
        con.execute("""
            CREATE VIEW artist_soundalikes AS
            WITH fans_count AS (
                SELECT artist_id, count(distinct user_id) as total_fans
                FROM user_artist_clean
                GROUP BY artist_id
            ),
            overlap AS (
                SELECT ua1.artist_id AS target_id, ua2.artist_id AS est_id, e.name AS est_name,
                       count(distinct ua1.user_id) AS shared,
                       count(distinct ua1.user_id)::double / NULLIF(fc.total_fans, 0) AS share,
                       ROW_NUMBER() OVER (PARTITION BY ua1.artist_id ORDER BY count(distinct ua1.user_id) DESC, e.recent DESC) as rn
                FROM user_artist_clean ua1
                JOIN user_artist_clean ua2 ON ua1.user_id = ua2.user_id AND ua1.artist_id <> ua2.artist_id
                JOIN established_artists e ON e.artist_id = ua2.artist_id
                LEFT JOIN fans_count fc ON fc.artist_id = ua1.artist_id
                GROUP BY ua1.artist_id, ua2.artist_id, e.name, e.recent, fc.total_fans
            )
            SELECT target_id, est_id, est_name, shared, share FROM overlap WHERE rn = 1
        """)


    # Precompute engagement & retention telemetry:
    # 1. Stickiness ratio = total scrobbles / distinct listeners
    # 2. Audience retention = average months active across window
    # 3. Track dependency = top track recent listeners / artist recent listeners
    if en_cache.exists():
        con.execute(f"""
            CREATE VIEW artist_engagement AS
            SELECT a.artist_id, coalesce(e.stickiness, 1.0) AS stickiness,
                   coalesce(e.retention_months, 1.0) AS retention_months,
                   coalesce(e.top_track_recent, 0.0) AS top_track_recent
            FROM artists_clean a LEFT JOIN read_parquet('{en_cache}') e ON e.artist_id = a.artist_id""")
    else:
        con.execute("""
            CREATE VIEW artist_engagement AS
            WITH listens_agg AS (
                SELECT artist_id, sum(listens) as total_listens, sum(listeners) as sum_listeners,
                       sum(listens)::double / NULLIF(sum(listeners), 0) as stickiness
                FROM artist_month_clean
                GROUP BY artist_id
            ),
            users_agg AS (
                SELECT artist_id, avg(months_active) as retention_months
                FROM user_artist_clean
                GROUP BY artist_id
            ),
            tracks_agg AS (
                SELECT artist_mbid, max(listeners)/3.0 as top_track_recent
                FROM recording_month
                WHERE month IN (202606, 202607, 202608)
                GROUP BY artist_mbid
            )
            SELECT a.artist_id,
                   round(coalesce(la.stickiness, 1.0), 2) as stickiness,
                   round(coalesce(ua.retention_months, 1.0), 1) as retention_months,
                   round(coalesce(ta.top_track_recent, 0.0), 1) as top_track_recent
            FROM artists_clean a
            LEFT JOIN listens_agg la ON la.artist_id = a.artist_id
            LEFT JOIN users_agg ua ON ua.artist_id = a.artist_id
            LEFT JOIN tracks_agg ta ON ta.artist_mbid = a.artist_mbid
        """)


    # Master metrics view
    con.execute(f"""
        CREATE VIEW artist_metrics AS
        SELECT a.artist_id, a.artist_mbid, a.name, a.artist_type, a.country, a.top_genres,
               CAST(a.first_release_date AS DATE) AS first_release_date,
               ({b}) / 3.0 AS baseline,
               ({r}) / 3.0 AS recent,
               (({r}) - ({b})) AS net_listeners,
               (({r}) - ({b})) / NULLIF({b}, 0) AS growth,
               round((({r}) - ({b})) / NULLIF({b}, 0) * 100.0 * (1.0 + (({r}) - ({b})) / 50.0), 0) AS momentum_score,
               a.listeners_2026_03, a.listeners_2026_04, a.listeners_2026_05,
               a.listeners_2026_06, a.listeners_2026_07, a.listeners_2026_08,
               s.est_id AS soundalike_id,
               s.est_name AS soundalike_name,
               coalesce(s.share, 0.0) AS soundalike_share,
               eg.stickiness,
               eg.retention_months,
               round(least(1.0, coalesce(eg.top_track_recent / NULLIF(({r}) / 3.0, 0), 0.0)), 2) as track_dependency,
               CAST(CASE WHEN CAST(a.first_release_date AS DATE) >= '2026-06-01' AND ({b}) > 0 THEN true ELSE false END AS BOOLEAN) AS listened_before_catalogued
        FROM artists_clean a
        LEFT JOIN artist_soundalikes s ON s.target_id = a.artist_id
        LEFT JOIN artist_engagement eg ON eg.artist_id = a.artist_id
    """)
    return con


def _df(sql, params=()):
    return _con().cursor().execute(sql, list(params)).df()


@lru_cache(maxsize=32)
def thresholds(min_baseline=5, size_pct=0.90, growth_pct=0.90):
    """D8 cutoffs, computed over all artists with baseline >= min_baseline.
    Returns {'recent_cutoff': listeners/month, 'growth_cutoff': proportion, 'n_scored': artists}."""
    row = _con().cursor().execute("""
        SELECT quantile_cont(recent, ?), quantile_cont(growth, ?), count(*)
        FROM artist_metrics WHERE baseline >= ?""", [size_pct, growth_pct, min_baseline]).fetchone()
    return {"recent_cutoff": float(row[0]), "growth_cutoff": float(row[1]), "n_scored": int(row[2])}


@lru_cache(maxsize=64)
def _seed_penetration(seed_id: int) -> float:
    """Share of all listeners in the sample who play this seed: the 'by chance' baseline for lift."""
    c = _con().cursor()
    meta = CACHE_DIR / "meta.parquet"
    if USE_CACHE and meta.exists():
        n = c.execute(f"SELECT n_users FROM read_parquet('{meta}')").fetchone()[0]
    else:
        n = c.execute("SELECT count(DISTINCT user_id) FROM user_artist_clean").fetchone()[0]
    k = c.execute("SELECT count(*) FROM user_artist_clean WHERE artist_id = ?", [seed_id]).fetchone()[0]
    return k / n if n else 0.0


def seed_options():
    """Established benchmark acts (recent > 87.3/mo) for the Seed Artist Matchmaker."""
    return _df("""
        SELECT artist_id, name, country, top_genres, recent
        FROM established_artists
        ORDER BY recent DESC
    """)


CHECK_COLS = {"sustained": "chk_every_month", "songs": "chk_many_tracks", "gain": "chk_real_gain", "fans": "chk_fans_return"}


def add_evidence(df):
    """Four plain-language 'is this real?' checks per artist (True / False / None = no data).
    Rules of thumb for curators, not statistical tests; shown as a checklist in the UI."""
    if df.empty:
        for c in ("chk_every_month", "chk_many_tracks", "chk_real_gain", "chk_fans_return"):
            df[c] = pd.Series(dtype="object")
        df["confidence"] = pd.Series(dtype="object")
        return df
    base = df[["listeners_2026_03", "listeners_2026_04", "listeners_2026_05"]].mean(axis=1)
    rec = df[["listeners_2026_06", "listeners_2026_07", "listeners_2026_08"]]
    checks = {
        "chk_every_month": rec.min(axis=1) >= base,                 # up in each of Jun, Jul, Aug, not one spike
        "chk_many_tracks": (df.track_dependency < 0.65).where(df.track_dependency > 0),  # None when no track data
        "chk_real_gain": (df.recent - df.baseline) >= 10,           # at least 10 more listeners a month
        "chk_fans_return": df.stickiness > 3.0,                     # fans replay: >3 listens per listener
    }
    for k, v in checks.items():
        df[k] = v.astype(object).where(v.notna(), None)
    fails = sum((df[k] == False).astype(int) for k in checks)   # noqa: E712
    known = sum(df[k].notna().astype(int) for k in checks)
    df["confidence"] = np.select([(fails == 0) & (known >= 3), fails <= 1], ["strong", "promising"], "early")
    return df


def seed_search(q: str = "", limit: int = 8):
    """Type-ahead for 'sounds like': established acts whose name matches q, biggest first."""
    return _df("""SELECT artist_id, name, country, top_genres, recent FROM established_artists
                  WHERE lower(name) LIKE ? ORDER BY recent DESC, name LIMIT ?""",
               [f"%{q.strip().lower()}%", int(limit)])


def market_summary():
    """Real counts for the page header: nothing in the UI is hardcoded."""
    n_artists = int(_con().cursor().execute("SELECT count(*) FROM artists_clean").fetchone()[0])
    s = shortlist()
    t = thresholds()
    return {
        "n_artists": n_artists,
        "n_scored": t["n_scored"],
        "n_emerging": len(s),
        "is_sample": n_artists < 1000,
        "recent_cutoff": t["recent_cutoff"],
        "growth_cutoff": t["growth_cutoff"],
        "genre_coverage": round(float(s.top_genres.notna().mean()), 2) if len(s) else 0.0,
    }


def _shortlist(min_release=DEFAULTS["min_release"], min_baseline=5, size_pct=0.90, growth_pct=0.90,
              genre: Optional[str] = None, country: Optional[str] = None, preset: Optional[str] = None,
              seed_id: Optional[int] = None, velocity: Optional[str] = None,
              size_tier: Optional[str] = None, search: Optional[str] = None,
              scope: str = "emerging", status: Optional[str] = None,
              sort_by: Optional[str] = "growth_desc", limit: Optional[int] = None):
    """Artists from the catalog. scope='emerging' filters for the qualified shortlist (D8).
    scope='all' returns the broader artist population for exploration and benchmarking."""
    t = thresholds(min_baseline, size_pct, growth_pct)

    cols = f"""artist_id, artist_mbid, name, artist_type, country, top_genres, first_release_date,
               baseline, recent, net_listeners, growth, momentum_score,
               listeners_2026_03, listeners_2026_04, listeners_2026_05,
               listeners_2026_06, listeners_2026_07, listeners_2026_08,
               soundalike_id, soundalike_name, soundalike_share,
               stickiness, retention_months, track_dependency,
               listened_before_catalogued,
               CAST(CASE WHEN baseline >= ? AND recent <= ? AND growth >= ? AND first_release_date >= CAST(? AS DATE) THEN true ELSE false END AS BOOLEAN) AS is_emerging,
               CASE
                 WHEN baseline >= ? AND recent <= ? AND growth >= ? AND first_release_date >= CAST(? AS DATE) THEN 'emerging'
                 WHEN recent > ? THEN 'established'
                 ELSE 'candidate'
               END AS artist_status"""

    params = [
        min_baseline, t["recent_cutoff"], t["growth_cutoff"], min_release,
        min_baseline, t["recent_cutoff"], t["growth_cutoff"], min_release,
        t["recent_cutoff"]
    ]

    where_clauses = []

    # If scope is 'emerging' and user did not specify status or type a search, enforce emerging gate
    if (scope == "emerging" or status == "emerging") and not (status and status != "emerging") and not search:
        where_clauses.append("baseline >= ? AND recent <= ? AND growth >= ? AND first_release_date >= CAST(? AS DATE)")
        params.extend([min_baseline, t["recent_cutoff"], t["growth_cutoff"], min_release])

        # AUDIT-02: Preset categorization & baseline activity gate
        if preset == "steady":
            where_clauses.append("listeners_2026_03 > 0 AND listeners_2026_04 > 0 AND listeners_2026_05 > 0")
        elif preset == "debut":
            where_clauses.append("(listeners_2026_03 = 0 OR listeners_2026_04 = 0 OR listeners_2026_05 = 0)")
        else:
            where_clauses.append("""(
                (CASE WHEN listeners_2026_03 > 0 THEN 1 ELSE 0 END) +
                (CASE WHEN listeners_2026_04 > 0 THEN 1 ELSE 0 END) +
                (CASE WHEN listeners_2026_05 > 0 THEN 1 ELSE 0 END)
            ) >= 2""")

    if status == "established":
        where_clauses.append("recent > ?")
        params.append(t["recent_cutoff"])
    elif status == "candidate":
        where_clauses.append("(NOT (baseline >= ? AND recent <= ? AND growth >= ? AND first_release_date >= CAST(? AS DATE)) AND recent <= ?)")
        params.extend([min_baseline, t["recent_cutoff"], t["growth_cutoff"], min_release, t["recent_cutoff"]])

    elif status == "near":
        # Right size, new enough, big enough to start with: only the growth bar was missed.
        where_clauses.append("baseline >= ? AND recent <= ? AND growth < ? AND first_release_date >= CAST(? AS DATE)")
        params.extend([min_baseline, t["recent_cutoff"], t["growth_cutoff"], min_release])

    if genre:
        where_clauses.append("list_contains(string_split(top_genres, '; '), ?)")
        params.append(genre)

    # "Sounds like": rank artists by how much more than chance their listeners also play the seed.
    # Popular seeds overlap with almost everyone, so this is a ranking (closest first), not a yes/no filter.
    seed_with, seed_params, seed_cols = "", [], ""
    if seed_id:
        pen = _seed_penetration(int(seed_id))
        cu = CACHE_DIR / "cand_users.parquet"
        if USE_CACHE and cu.exists():   # light path: only the ~9k candidate artists' listeners, not all 17M rows
            ss_sql = f"""ss AS (SELECT a.artist_id, count(*) AS seed_shared FROM read_parquet('{cu}') a
                             JOIN (SELECT user_id FROM user_artist_clean WHERE artist_id = ?) s USING (user_id)
                             WHERE a.artist_id <> ? GROUP BY 1),
                         fn AS (SELECT artist_id, count(*) AS n FROM read_parquet('{cu}') GROUP BY 1),"""
            extra = [int(seed_id), int(seed_id)]
        else:
            ss_sql = """ss AS (SELECT a.artist_id, count(*) AS seed_shared FROM user_artist_clean a
                             JOIN user_artist_clean s ON s.user_id = a.user_id AND s.artist_id = ? GROUP BY 1),
                         fn AS (SELECT artist_id, count(*) AS n FROM user_artist_clean WHERE artist_id IN (SELECT artist_id FROM ss) GROUP BY 1),"""
            extra = [int(seed_id)]
        min_shared, min_lift = (5, 2.0) if USE_CACHE else (3, 0.0)   # the 58-artist demo fixture is too small for the strict bar
        seed_with = "WITH " + ss_sql + f"""
                       seedshare AS (SELECT ss.artist_id, ss.seed_shared, ss.seed_shared::DOUBLE / fn.n AS seed_share,
                                            ss.seed_shared::DOUBLE / fn.n / {max(pen, 1e-9)} AS seed_lift
                                     FROM ss JOIN fn USING (artist_id)
                                     WHERE ss.seed_shared >= {min_shared} AND ss.seed_shared::DOUBLE / fn.n / {max(pen, 1e-9)} >= {min_lift}) """   # real overlap only: 5+ shared fans and 2x more likely than a random listener
        seed_params = extra
        where_clauses.append("artist_id IN (SELECT artist_id FROM seedshare)")
        seed_cols = ", seed_share, seed_lift"

    facet_where, facet_params = list(where_clauses), list(params)   # same filters, minus country, for the dropdown counts

    if country:
        if country == "Unknown":
            where_clauses.append("(country IS NULL OR country = '' OR country = 'Unknown')")
        else:
            where_clauses.append("country = ?")
            params.append(country)

    # Velocity Filter
    if velocity == "explosive":
        where_clauses.append("growth >= 5.0")
    elif velocity == "surging":
        where_clauses.append("growth >= 1.0 AND growth < 5.0")
    elif velocity == "steady":
        where_clauses.append("growth < 1.0")

    # Audience Size Tier Filter
    if size_tier == "micro":
        where_clauses.append("recent < 50.0")
    elif size_tier == "developing":
        where_clauses.append("recent >= 50.0 AND recent <= 300.0")
    elif size_tier == "mainstream":
        where_clauses.append("recent > 300.0")

    # Text Search Filter
    if search:
        search_term = f"%{search.strip().lower()}%"
        where_clauses.append("(lower(name) LIKE ? OR lower(coalesce(top_genres, '')) LIKE ? OR lower(coalesce(soundalike_name, '')) LIKE ?)")
        params.extend([search_term, search_term, search_term])

    where_sql = (" WHERE " + " AND ".join(where_clauses)) if where_clauses else ""
    
    # Sorting
    if seed_id:
        order_sql = " ORDER BY seed_lift * recent / (recent + 10.0) DESC, growth DESC"   # shrink tiny audiences so 5-fan artists cannot top the list
    elif sort_by == "listeners_desc":
        order_sql = " ORDER BY recent DESC, growth DESC"
    elif sort_by == "listeners_asc":
        order_sql = " ORDER BY recent ASC, growth DESC"
    elif sort_by == "name_asc":
        order_sql = " ORDER BY name ASC"
    else:
        order_sql = " ORDER BY growth DESC, recent DESC"

    frm = "artist_metrics LEFT JOIN seedshare USING (artist_id)" if seed_id else "artist_metrics"
    sql = f"{seed_with}SELECT {cols}{seed_cols} FROM {frm}{where_sql}{order_sql}"
    params = seed_params + params
    total, facets = None, []
    if limit:
        total = int(_con().cursor().execute(f"{seed_with}SELECT count(*) FROM artist_metrics{where_sql}", seed_params + params[len(seed_params) + 9:]).fetchone()[0])
        sql += f" LIMIT {int(limit)}"
        fw = (" WHERE " + " AND ".join(facet_where)) if facet_where else ""
        facets = _con().cursor().execute(
            f"{seed_with}SELECT coalesce(nullif(country, ''), 'Unknown') AS c, count(*) FROM artist_metrics{fw} GROUP BY 1 ORDER BY 2 DESC, 1",
            seed_params + facet_params[9:]).fetchall()

    out = add_evidence(_df(sql, params))
    out.attrs["total"] = len(out) if total is None else total
    out.attrs["countries"] = [{"country": c, "n": int(n)} for c, n in facets] if total is not None else []
    return out



def shortlist(*args, checks=None, **kw):
    """_shortlist plus an optional filter: keep only artists that pass every named check (see CHECK_COLS).
    The evidence checks are computed after the SQL runs, so with `checks` we fetch everything, filter, then apply country and limit here."""
    cols = [CHECK_COLS[c] for c in (checks or []) if c in CHECK_COLS]
    if not cols:
        return _shortlist(*args, **kw)
    country, limit = kw.pop("country", None), kw.pop("limit", None)
    base = _shortlist(*args, country=None, limit=None, **kw)
    base = base[(base[cols] == True).all(axis=1)]   # noqa: E712  (None = no data counts as not passed)
    cn = base.country.fillna("").replace("", "Unknown")
    countries = [{"country": k, "n": int(v)} for k, v in cn.value_counts().items()]
    if country:
        base = base[cn == country]
    out = base.head(limit) if limit else base
    out.attrs["total"], out.attrs["countries"] = int(len(base)), countries
    return out


def artist_profile(artist_id: int):
    """One artist's metadata and metrics (one-row DataFrame)."""
    return add_evidence(_df("SELECT * FROM artist_metrics WHERE artist_id = ?", [artist_id]))


def artist_trend(artist_id: int):
    """Monthly distinct listeners and listens, Mar-Aug 2026; months with no listens are 0."""
    return _df(f"""
        SELECT m.month, coalesce(am.listeners, 0) AS listeners, coalesce(am.listens, 0) AS listens
        FROM (SELECT unnest({list(MONTHS)}) AS month) m
        LEFT JOIN artist_month_clean am ON am.month = m.month AND am.artist_id = ?
        ORDER BY m.month""", [artist_id])


def fans_also_play(artist_id: int, n: int = 10):
    """D9 taste community: established artists ranked by share of shared listeners."""
    cutoff = thresholds()["recent_cutoff"]
    return _df("""
        WITH fans AS (SELECT user_id FROM user_artist_clean WHERE artist_id = ?)
        SELECT a.artist_id, a.name, a.top_genres, a.recent,
               count(*) AS shared_listeners,
               count(*) / (SELECT count(*) FROM fans) AS share_of_fans
        FROM user_artist_clean ua
        JOIN fans USING (user_id)
        JOIN artist_metrics a ON a.artist_id = ua.artist_id
        WHERE ua.artist_id <> ? AND a.recent > ?
        GROUP BY ALL
        ORDER BY shared_listeners DESC, a.name
        LIMIT ?""", [artist_id, artist_id, cutoff, n])


@lru_cache(maxsize=256)
def top_tracks(artist_id: int, n: int = 5):
    """Tracks driving the artist, ranked by recent average monthly listeners.
    Track titles are not in the raw scrobbles; `url` opens the recording on MusicBrainz."""
    rec = ", ".join(str(m) for m in RECENT_MONTHS)
    return _df(f"""
        SELECT recording_mbid,
               'https://musicbrainz.org/recording/' || recording_mbid AS url,
               sum(listeners) FILTER (WHERE month IN ({rec})) / 3.0 AS recent,
               sum(listeners) FILTER (WHERE month NOT IN ({rec})) / 3.0 AS baseline,
               sum(listens) AS listens
        FROM recording_month
        WHERE artist_mbid = (SELECT artist_mbid FROM artists_clean WHERE artist_id = ?)
        GROUP BY recording_mbid
        ORDER BY recent DESC NULLS LAST, listens DESC
        LIMIT ?""", [artist_id, n]).fillna({"recent": 0, "baseline": 0})


@lru_cache(maxsize=1)
def genre_options(top: int = 40):
    """Most common genres among scored artists (baseline >= 5), for the genre filter."""
    return _df("""
        SELECT g AS genre, count(*) AS artists
        FROM (SELECT unnest(string_split(top_genres, '; ')) AS g FROM artist_metrics
              WHERE baseline >= 5 AND top_genres IS NOT NULL)
        GROUP BY g ORDER BY artists DESC, g LIMIT ?""", [top])


@lru_cache(maxsize=1)
def country_options():
    """Countries present among scored artists, for the country filter (including 'Unknown')."""
    df = _df("""SELECT country, count(*) AS artists FROM artist_metrics
                  WHERE baseline >= 5 AND country IS NOT NULL AND country != ''
                  GROUP BY country ORDER BY artists DESC, country""")
    # AUDIT-04: explicitly add 'Unknown' if artists without country exist
    unk_count = _con().cursor().execute("""
        SELECT count(*) FROM artist_metrics WHERE baseline >= 5 AND (country IS NULL OR country = '')
    """).fetchone()[0]
    if unk_count > 0:
        unk_row = pd.DataFrame([{"country": "Unknown", "artists": int(unk_count)}])
        df = pd.concat([df, unk_row], ignore_index=True)
    return df


def data_summary():
    """Headline facts computed from the loaded tables."""
    c = _con().cursor()
    one = lambda q: c.execute(q).fetchone()
    users, bots, bot_listens, all_listens = one("""
        SELECT count(*), count(*) FILTER (WHERE excluded_bot),
               sum(listens_total) FILTER (WHERE excluded_bot), sum(listens_total) FROM users_flagged""")
    s = shortlist()
    return {
        "data_dir": str(DATA_DIR),
        "artists": one("SELECT count(*) FROM artists_clean")[0],
        "artists_scored (baseline >= 5)": thresholds()["n_scored"],
        "artist_credited_listens_clean": int(one("SELECT sum(listens) FROM artist_month_clean")[0]),
        "users": users,
        "users_excluded_as_bots": bots,
        "share_of_listens_from_bots": round(bot_listens / all_listens, 3) if all_listens else 0.0,
        "shortlist_default": len(s),
        "shortlist_share_without_genre": round(float(s.top_genres.isna().mean()), 3) if len(s) else 0.0,
    }


def _check():
    """Runs every function on the loaded data and asserts sanity."""
    t0 = time.time()
    t = thresholds()
    s = shortlist()
    assert len(s) > 0, "Shortlist must not be empty"
    assert (s.baseline >= 5).all() and (s.recent <= t["recent_cutoff"] + 1e-6).all()
    assert (s.growth >= t["growth_cutoff"] - 1e-6).all()
    assert (pd.to_datetime(s.first_release_date) >= "2023-01-01").all()
    assert s.growth.is_monotonic_decreasing

    if t["n_scored"] > 1000:
        assert abs(t["recent_cutoff"] - 87.33) < 0.01 and abs(t["growth_cutoff"] - 0.2807) < 0.0001, t

    a = s.iloc[0]
    raw = _df("SELECT * FROM artists_clean WHERE artist_id = ?", [int(a.artist_id)]).iloc[0]
    base = sum(raw[_col(m)] for m in BASELINE_MONTHS) / 3
    rec = sum(raw[_col(m)] for m in RECENT_MONTHS) / 3
    assert abs(a.growth - (rec - base) / base) < 1e-9

    tr = artist_trend(int(a.artist_id))
    assert list(tr.month) == list(MONTHS)
    assert list(tr.listeners) == [raw[_col(m)] for m in MONTHS]

    seeds = seed_options()
    assert len(seeds) > 0, "Seeds must not be empty"

    f = fans_also_play(int(a.artist_id))
    assert (f.artist_id != a.artist_id).all()
    assert f.share_of_fans.between(0, 1).all()

    tt = top_tracks(int(a.artist_id))
    assert len(tt) <= 5 and tt.recent.is_monotonic_decreasing
    assert len(artist_profile(int(a.artist_id))) == 1

    for k, v in data_summary().items():
        print(f"  {k}: {v:,}" if isinstance(v, int) else f"  {k}: {v}")
    print(f"ok: {len(s)} shortlisted, top = {a['name']} (+{a.growth:.0%}), "
          f"{len(f)} fans-also-play, {len(tt)} tracks, {time.time() - t0:.1f}s")


if __name__ == "__main__":
    _check()


def insights(df, genre=None, country=None):
    """Plain-language findings + country/genre counts for the emerging set `df` (all rows, no genre/country filter applied yet)."""
    import pandas as pd
    d = df.copy()
    d["_c"] = d.country.fillna("").replace("", "Unknown")
    d["_g"] = d.top_genres.fillna("").map(lambda t: [x for x in t.split("; ") if x])
    has = lambda gs: genre in gs
    by_genre = d if not genre else d[d._g.map(has)]            # country bars respect the genre pick
    by_country = d if not country else d[d._c == country]      # genre bars respect the country pick
    cur = by_genre if not country else by_genre[by_genre._c == country]
    countries = by_genre._c.value_counts()
    ex = by_country.explode("_g")
    genres = ex[ex._g.notna()].groupby("_g").agg(n=("artist_id", "nunique"), med=("growth", "median")).sort_values("n", ascending=False)
    out = {"n": int(len(cur)),
           "countries": [{"country": k, "n": int(v)} for k, v in countries.head(10).items()],
           "genres": [{"genre": k, "n": int(r.n)} for k, r in genres.head(10).iterrows()],
           "untagged_genre": int((by_country._g.map(len) == 0).sum()), "n_scope": int(len(by_country)), "cards": []}
    if len(cur) < 3:
        return out
    out.update(_more_views(cur))
    cards = out["cards"]
    med_gain = int(round((cur.recent - cur.baseline).median()))
    cards.append({"kicker": "Typical pick", "big": f"+{med_gain}", "text": f"listeners a month is the median gain. Median growth is +{int(round(cur.growth.median() * 100))}%, from a small base.", "action": None})
    known = countries.drop("Unknown", errors="ignore")
    if len(known):
        top = known.index[0]
        cards.append({"kicker": "Where", "big": str(top), "text": f"has the most emerging artists here: {int(known.iloc[0])} of {len(by_genre)}. {int(round(countries.get('Unknown', 0) / len(by_genre) * 100))}% have no country listed.", "action": {"type": "country", "value": top}})
    big = genres[genres.n >= 8]
    if len(big):
        k = big.med.idxmax()
        cards.append({"kicker": "Fastest genre", "big": k, "text": f"has the highest median growth (+{int(round(big.med.max() * 100))}%) among genres with 8+ artists.", "action": {"type": "genre", "value": k}})
    strong = int(round((cur.confidence == "strong").mean() * 100))
    rates = []
    for label, col in (("Growth is sustained", "chk_every_month"), ("Not a one-song wonder", "chk_many_tracks"), ("A meaningful gain", "chk_real_gain"), ("Fans keep coming back", "chk_fans_return")):
        v = cur[col].dropna()
        rates.append({"label": label, "pct": int(round((v == True).mean() * 100)) if len(v) else None})   # noqa: E712
    cards.append({"kicker": "How reliable", "big": f"{strong}%", "text": "pass all four evidence checks. How many pass each one:", "items": rates, "action": None})
    new = int(round(((cur.listeners_2026_03 == 0) | (cur.listeners_2026_04 == 0) | (cur.listeners_2026_05 == 0)).mean() * 100))
    cards.append({"kicker": "How new", "big": f"{new}%", "text": "had little or no audience in spring, so they are brand new rather than steady growers.", "action": {"type": "kind", "value": "new"} if new >= 3 else None})
    return out


def _more_views(cur):
    """Four extra lenses on the current set: gateway artists, superfans, breakout months, debut-year cohorts."""
    import numpy as np
    r = {}
    # 1. gateway artists: established acts that the most emerging artists' listeners also play
    g = cur.dropna(subset=["soundalike_id", "soundalike_name"]).groupby(["soundalike_id", "soundalike_name"]).agg(
        n=("artist_id", "count"), med=("growth", "median"), share=("soundalike_share", "median")).reset_index().sort_values(["n", "med"], ascending=False).head(8)
    r["gateways"] = [{"artist_id": int(x.soundalike_id), "name": x.soundalike_name, "n": int(x.n), "growth": float(x.med), "share": float(x.share)} for x in g.itertuples()]
    # 2. superfans: most plays per listener (small, devoted audiences)
    sf = cur[cur.stickiness.notna()].nlargest(6, "stickiness")
    r["superfans"] = [{"artist_id": int(x.artist_id), "name": x.name, "plays": float(x.stickiness), "recent": float(x.recent)} for x in sf.itertuples()]
    # 3. breakout month: the month with each artist's biggest jump
    cols = [f"listeners_2026_0{m}" for m in range(3, 9)]
    v = cur[cols].to_numpy(dtype=float)
    diff = np.diff(v, axis=1)
    best = diff.argmax(axis=1)
    ok = diff.max(axis=1) > 0
    names = ["Apr", "May", "Jun", "Jul", "Aug"]
    b = []
    for i, m in enumerate(names):
        sel = cur[ok & (best == i)].nlargest(3, "growth")
        b.append({"month": m, "n": int((ok & (best == i)).sum()), "top": [{"artist_id": int(x.artist_id), "name": x.name} for x in sel.itertuples()]})
    r["breakouts"] = b
    # 4. debut-year cohorts
    y = cur.assign(_y=cur.first_release_date.astype(str).str[:4], _g=cur.recent - cur.baseline).query("_y != 'NaT' and _y != 'None' and _y != 'nan'")
    c = y.groupby("_y").agg(n=("artist_id", "count"), med=("growth", "median"), rec=("recent", "median"), gain=("_g", "median")).reset_index().sort_values("_y")
    r["cohorts"] = [{"year": x._1, "n": int(x.n), "growth": float(x.med), "recent": float(x.rec), "gain": float(x.gain),
                   "top": [{"artist_id": int(t.artist_id), "name": t.name} for t in y[y._y == x._1].nlargest(3, "growth").itertuples()]} for x in c.itertuples()]
    return r
