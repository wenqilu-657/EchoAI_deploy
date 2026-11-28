"""One-time precompute for the heavy 'sounds like' and engagement tables.
Only artists that could ever reach the list are scored: debuted 2020+, 3+ listeners/month at the start,
under 1,000 now and growing. Everyone else gets neutral defaults. Output: data/cache/*.parquet (small).
Usage: python -m backend.precompute   (uses DSO576_DATA / ~/dso576_data/clean like the app)."""
import time
from pathlib import Path

import duckdb

from backend import analysis as an

OUT = Path(__file__).resolve().parent.parent / "data" / "cache"
MIN_YEAR, MIN_BASE, MAX_RECENT, EST_CUTOFF = 2020, 3, 1000, 87.33   # EST_CUTOFF matches analysis.established_artists


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    t0 = time.time()
    say = lambda m: print(f"[{time.time() - t0:5.0f}s] {m}", flush=True)
    c = duckdb.connect()
    c.execute("SET memory_limit='2GB'; SET threads=2; SET preserve_insertion_order=false; SET temp_directory='/tmp/duck_spill'")
    for t in ("artists_clean", "artist_month_clean", "user_artist_clean", "recording_month"):
        c.execute(f"CREATE VIEW {t} AS SELECT * FROM read_parquet('{an.DATA_DIR / (t + '.parquet')}')")
    b = " + ".join(an._col(m) for m in an.BASELINE_MONTHS)
    r = " + ".join(an._col(m) for m in an.RECENT_MONTHS)
    c.execute(f"""CREATE TABLE cand AS SELECT artist_id, artist_mbid FROM artists_clean
                  WHERE ({b})/3.0 >= {MIN_BASE} AND CAST(first_release_date AS DATE) >= '{MIN_YEAR}-01-01'
                    AND ({r})/3.0 <= {MAX_RECENT} AND ({r}) > ({b})""")
    c.execute(f"CREATE TABLE est AS SELECT artist_id, name, ({r})/3.0 AS recent FROM artists_clean WHERE ({r})/3.0 > {EST_CUTOFF}")
    say(f"candidates: {c.execute('SELECT count(*) FROM cand').fetchone()[0]}")

    c.execute("""CREATE TABLE cand_users AS SELECT u.user_id, u.artist_id FROM user_artist_clean u JOIN cand USING (artist_id)""")
    c.execute("""CREATE TABLE est_users AS SELECT u.user_id, u.artist_id FROM user_artist_clean u JOIN est USING (artist_id)""")
    say("user lists built")
    c.execute(f"COPY cand_users TO '{OUT / 'cand_users.parquet'}' (FORMAT parquet)")          # lets 'sounds like' skip the 17M-row scan
    c.execute(f"COPY (SELECT count(DISTINCT user_id) AS n_users FROM user_artist_clean) TO '{OUT / 'meta.parquet'}' (FORMAT parquet)")
    c.execute("CREATE TABLE fans AS SELECT artist_id, count(DISTINCT user_id) AS total_fans FROM cand_users GROUP BY 1")
    c.execute("CREATE TABLE top1 (target_id INTEGER, est_id INTEGER, est_name VARCHAR, shared BIGINT, share DOUBLE)")
    SLICES = 60   # small slices keep every GROUP BY in memory, so nothing spills to disk
    for k in range(SLICES):
        c.execute(f"""INSERT INTO top1
            WITH ov AS (
              SELECT a.artist_id AS target_id, e.artist_id AS est_id, count(*) AS shared
              FROM cand_users a JOIN est_users e ON a.user_id = e.user_id AND a.artist_id <> e.artist_id
              WHERE a.artist_id % {SLICES} = {k} GROUP BY 1, 2),
            ranked AS (
              SELECT ov.target_id, ov.est_id, est.name AS est_name, ov.shared,
                     ov.shared::DOUBLE / NULLIF(f.total_fans, 0) AS share,
                     ROW_NUMBER() OVER (PARTITION BY ov.target_id ORDER BY ov.shared DESC, est.recent DESC) AS rn
              FROM ov JOIN est ON est.artist_id = ov.est_id JOIN fans f ON f.artist_id = ov.target_id)
            SELECT target_id, est_id, est_name, shared, share FROM ranked WHERE rn = 1""")
        if k % 10 == 9: say(f"slice {k + 1}/{SLICES}")
    c.execute(f"COPY top1 TO '{OUT / 'soundalikes.parquet'}' (FORMAT parquet)")
    say("soundalikes written")

    c.execute(f"""COPY (
        WITH la AS (SELECT artist_id, sum(listens)::DOUBLE / NULLIF(sum(listeners), 0) AS stickiness
                    FROM artist_month_clean WHERE artist_id IN (SELECT artist_id FROM cand) GROUP BY 1),
        ua AS (SELECT u.artist_id, avg(u.months_active) AS retention_months
               FROM user_artist_clean u JOIN cand USING (artist_id) GROUP BY 1),
        ta AS (SELECT artist_mbid, max(listeners) / 3.0 AS top_track_recent FROM recording_month
               WHERE month IN ({", ".join(map(str, an.RECENT_MONTHS))}) AND artist_mbid IN (SELECT artist_mbid FROM cand) GROUP BY 1)
        SELECT c.artist_id, round(coalesce(la.stickiness, 1.0), 2) AS stickiness,
               round(coalesce(ua.retention_months, 1.0), 1) AS retention_months,
               round(coalesce(ta.top_track_recent, 0.0), 1) AS top_track_recent
        FROM cand c LEFT JOIN la USING (artist_id) LEFT JOIN ua USING (artist_id) LEFT JOIN ta ON ta.artist_mbid = c.artist_mbid
    ) TO '{OUT / "engagement.parquet"}' (FORMAT parquet)""")
    say("engagement written")


if __name__ == "__main__":
    main()
