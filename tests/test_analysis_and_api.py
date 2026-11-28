"""
Automated unit & integration test suite for EchoAI Emerging Artist Discovery.
Run with: python -m unittest discover tests
"""

import unittest
from pathlib import Path
from fastapi.testclient import TestClient
import backend.analysis as an
from api.app import app


class TestAnalysisBackend(unittest.TestCase):
    def test_thresholds(self):
        t = an.thresholds()
        self.assertIn("recent_cutoff", t)
        self.assertIn("growth_cutoff", t)
        self.assertIn("n_scored", t)
        self.assertGreater(t["n_scored"], 0)
        self.assertGreater(t["recent_cutoff"], 0)

    def test_shortlist_structure_and_sorting(self):
        df = an.shortlist()
        self.assertGreater(len(df), 0, "Default shortlist should have qualified artists")
        self.assertTrue(df.growth.is_monotonic_decreasing, "Shortlist must be sorted by growth DESC")
        
        required_cols = [
            "artist_id", "artist_mbid", "name", "country", "first_release_date",
            "baseline", "recent", "net_listeners", "growth", "momentum_score",
            "stickiness", "retention_months", "track_dependency", "soundalike_name"
        ]
        for col in required_cols:
            self.assertIn(col, df.columns, f"Missing required column: {col}")

    def test_artist_profile(self):
        df = an.shortlist()
        top_id = int(df.iloc[0].artist_id)
        prof = an.artist_profile(top_id)
        self.assertEqual(len(prof), 1)
        row = prof.iloc[0]
        self.assertGreater(row.recent, 0)
        self.assertGreaterEqual(row.stickiness, 1.0)
        self.assertGreaterEqual(row.retention_months, 1.0)
        self.assertTrue(0.0 <= row.track_dependency <= 1.0)

    def test_artist_trend(self):
        df = an.shortlist()
        top_id = int(df.iloc[0].artist_id)
        trend = an.artist_trend(top_id)
        self.assertEqual(len(trend), 6, "Must contain exactly 6 monthly data points (Mar-Aug 2026)")
        self.assertEqual(list(trend.month), [202603, 202604, 202605, 202606, 202607, 202608])

    def test_fans_also_play(self):
        df = an.shortlist()
        top_id = int(df.iloc[0].artist_id)
        fans = an.fans_also_play(top_id, n=5)
        if len(fans) > 0:
            self.assertTrue((fans.artist_id != top_id).all())
            self.assertTrue(fans.share_of_fans.between(0, 1).all())

    def test_seed_options(self):
        seeds = an.seed_options()
        self.assertGreater(len(seeds), 0)
        self.assertIn("BTS", seeds.name.values)


class TestFastAPIEndpoints(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(app)

    def test_root_serves_html(self):
        res = self.client.get("/")
        self.assertEqual(res.status_code, 200)
        self.assertIn("text/html", res.headers.get("content-type", ""))
        self.assertIn("EchoAI", res.text)
        self.assertIn("Who should you add", res.text)
        self.assertIn("How the data was cleaned", res.text)

    def test_api_options(self):
        res = self.client.get("/api/options")
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertIn("genres", data)
        self.assertIn("countries", data)
        self.assertIn("seeds", data)
        self.assertIn("defaults", data)
        self.assertIn("Unknown", data["countries"])

    def test_api_shortlist_defaults(self):
        res = self.client.get("/api/shortlist")
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertIn("thresholds", data)
        self.assertIn("artists", data)
        self.assertGreater(len(data["artists"]), 0)

    def test_api_shortlist_seed_filter(self):
        # BTS artist_id = 1025840
        res = self.client.get("/api/shortlist?seed_id=1025840")
        self.assertEqual(res.status_code, 200)
        data = res.json()
        for artist in data["artists"]:
            self.assertEqual(artist["soundalike_id"], 1025840)

    def test_api_artist_endpoints(self):
        res_list = self.client.get("/api/shortlist")
        top_id = res_list.json()["artists"][0]["artist_id"]

        # Profile
        res_prof = self.client.get(f"/api/artist/{top_id}")
        self.assertEqual(res_prof.status_code, 200)
        self.assertEqual(res_prof.json()["artist_id"], top_id)
        self.assertIn("stickiness", res_prof.json())
        self.assertIn("retention_months", res_prof.json())

        # Trend
        res_trend = self.client.get(f"/api/artist/{top_id}/trend")
        self.assertEqual(res_trend.status_code, 200)
        self.assertEqual(len(res_trend.json()), 6)

        # Fans
        res_fans = self.client.get(f"/api/artist/{top_id}/fans?n=5")
        self.assertEqual(res_fans.status_code, 200)
        self.assertIsInstance(res_fans.json(), list)

        # Tracks
        res_tracks = self.client.get(f"/api/artist/{top_id}/tracks?n=5")
        self.assertEqual(res_tracks.status_code, 200)
        self.assertIsInstance(res_tracks.json(), list)


if __name__ == "__main__":
    unittest.main()


class TestRedesignAdditions(unittest.TestCase):
    """Evidence checks, near-miss status, limit/total and country counts added for the Find > Verify > Shortlist UI."""

    def setUp(self):
        self.client = TestClient(app)

    def test_evidence_columns_and_confidence(self):
        df = an.shortlist()
        for c in ("chk_every_month", "chk_many_tracks", "chk_real_gain", "chk_fans_return", "confidence"):
            self.assertIn(c, df.columns)
        self.assertTrue(df.confidence.isin(["strong", "promising", "early"]).all())
        # Missing track data must read as unknown (None), never as a pass.
        no_tracks = df[df.track_dependency == 0]
        self.assertTrue(no_tracks.chk_many_tracks.isna().all())

    def test_near_miss_only_misses_growth(self):
        t = an.thresholds()
        near = an.shortlist(scope="all", status="near")
        self.assertGreater(len(near), 0)
        self.assertTrue((near.growth < t["growth_cutoff"]).all())
        self.assertTrue((near.recent <= t["recent_cutoff"] + 1e-6).all())
        self.assertTrue((near.baseline >= 5).all())

    def test_limit_keeps_true_total_and_country_counts_have_no_dead_ends(self):
        r = self.client.get("/api/shortlist?limit=2").json()
        self.assertEqual(len(r["artists"]), 2)
        self.assertEqual(r["total"], len(an.shortlist()))
        self.assertEqual(sum(c["n"] for c in r["countries"]), r["total"])
        for c in r["countries"]:  # every listed country must return at least one artist
            n = self.client.get(f"/api/shortlist?country={c['country']}").json()["total"]
            self.assertEqual(n, c["n"])

    def test_summary_and_seed_search(self):
        s = self.client.get("/api/summary").json()
        self.assertEqual(s["n_emerging"], len(an.shortlist()))
        names = [x["name"] for x in self.client.get("/api/seeds?q=bt").json()]
        self.assertIn("BTS", names)


class TestSeedRanking(unittest.TestCase):
    def test_seed_ranks_closest_first_and_reports_share(self):
        d = an.shortlist(seed_id=1025840, limit=10)   # BTS
        self.assertGreater(len(d), 0)
        self.assertTrue((d.seed_lift * d.recent / (d.recent + 10)).is_monotonic_decreasing)
        self.assertTrue(d.seed_share.between(0, 1).all())


class TestListenLinks(unittest.TestCase):
    def test_redirects_to_profile_or_falls_back_to_search(self):
        from unittest import mock
        from fastapi.testclient import TestClient
        from api import app as appmod
        c = TestClient(appmod.app, follow_redirects=False)
        aid = c.get("/api/shortlist?limit=1").json()["artists"][0]["artist_id"]
        with mock.patch.object(appmod, "_mb_links", return_value={"spotify": "https://open.spotify.com/artist/abc"}):
            self.assertEqual(c.get(f"/api/go/spotify/{aid}").headers["location"], "https://open.spotify.com/artist/abc")
            self.assertIn("youtube.com/results", c.get(f"/api/go/youtube/{aid}").headers["location"])  # no channel on record
        self.assertEqual(c.get(f"/api/go/tiktok/{aid}").status_code, 404)


class TestInsights(unittest.TestCase):
    def test_insights_and_genre_filter(self):
        from fastapi.testclient import TestClient
        from api.app import app
        c = TestClient(app)
        j = c.get("/api/insights").json()
        self.assertEqual(j["n"], len(an.shortlist()))
        self.assertTrue(j["countries"] and "n_scope" in j)
        if j["genres"]:
            g = j["genres"][0]["genre"]
            n = c.get(f"/api/shortlist?genre={g}&limit=1000").json()["total"]
            self.assertEqual(c.get(f"/api/insights?genre={g}").json()["n"], n)   # bars and list agree


class TestCheckFilter(unittest.TestCase):
    def test_checks_filter_and_totals_agree(self):
        from fastapi.testclient import TestClient
        from api.app import app
        c = TestClient(app)
        allr = c.get("/api/shortlist?limit=1000").json()
        some = c.get("/api/shortlist?limit=1000&checks=gain,fans").json()
        self.assertLessEqual(some["total"], allr["total"])
        self.assertTrue(all(a["chk_real_gain"] and a["chk_fans_return"] for a in some["artists"]))
        self.assertEqual(c.get("/api/insights?checks=gain,fans").json()["n"], some["total"])
        self.assertEqual(c.get("/api/shortlist?checks=bogus").status_code, 422)


class TestMoreViews(unittest.TestCase):
    def test_more_views_present_and_consistent(self):
        from fastapi.testclient import TestClient
        from api.app import app
        j = TestClient(app).get("/api/insights").json()
        for k in ("gateways", "superfans", "breakouts", "cohorts"):
            self.assertIn(k, j)
        self.assertEqual(len(j["breakouts"]), 5)
        self.assertLessEqual(sum(b["n"] for b in j["breakouts"]), j["n"])
        self.assertLessEqual(sum(c["n"] for c in j["cohorts"]), j["n"])


class TestArtistImage(unittest.TestCase):
    def test_image_lookup(self):
        from unittest import mock
        from fastapi.testclient import TestClient
        from api import app as m
        c = TestClient(m.app)
        self.assertEqual(c.get("/api/img/not-an-id").status_code, 422)
        mbid = "11111111-2222-3333-4444-555555555555"
        m._imgs.pop(mbid, None)
        with mock.patch.object(m, "_mb_links", return_value={"spotify": "https://open.spotify.com/artist/abc"}), \
             mock.patch.object(m, "IMG_FILE", Path("/tmp/_img_test.json")), \
             mock.patch("urllib.request.urlopen") as uo:
            uo.return_value.__enter__.return_value.read.return_value = b'{"thumbnail_url": "https://i.scdn.co/x.jpg"}'
            self.assertEqual(c.get(f"/api/img/{mbid}").json(), {"url": "https://i.scdn.co/x.jpg"})
        m._imgs.pop(mbid, None)


class TestDeezerFallback(unittest.TestCase):
    def test_exact_name_only(self):
        from unittest import mock
        from api import app as m
        body = b'{"data": [{"name": "Other Band", "picture_xl": "https://x/artist/aaa/1.jpg"}, {"name": "The Rat Utopia Experiment", "picture_xl": "https://x/artist/bbb/1.jpg"}]}'
        with mock.patch("urllib.request.urlopen") as uo:
            uo.return_value.__enter__.return_value.read.return_value = body
            self.assertEqual(m._deezer_image("the rat utopia  experiment"), "https://x/artist/bbb/1.jpg")
            self.assertIsNone(m._deezer_image("Not Listed"))
