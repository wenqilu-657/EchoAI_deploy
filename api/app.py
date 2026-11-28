"""FastAPI Application for Emerging Artist Discovery (v2.0 - Hybrid Curation Suite).
Translates HTTP requests into backend/analysis.py calls.
"""
import datetime
import json
import os
import re
import sys
import threading
import time
import urllib.parse
import urllib.request
from functools import lru_cache
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from backend import analysis as an  # noqa: E402

app = FastAPI(title="Emerging Artist Discovery API", version="2.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def rows(df):
    """DataFrame -> list of dicts: NaN -> null, dates -> 'YYYY-MM-DD'."""
    df = df.copy()
    for c in df.columns:
        if str(df[c].dtype).startswith("datetime") or str(df[c].dtype) == "object":
            try:
                if hasattr(df[c], "dt"):
                    df[c] = df[c].dt.strftime("%Y-%m-%d")
            except Exception:
                pass
    return json.loads(df.to_json(orient="records", double_precision=15))



def _checks(raw: Optional[str]):
    """'sustained,gain' -> ['sustained', 'gain']; unknown names are rejected."""
    names = [c for c in (raw or "").split(",") if c]
    bad = [c for c in names if c not in an.CHECK_COLS]
    if bad:
        raise HTTPException(422, f"Unknown check: {bad[0]}")
    return names or None


@app.get("/api/options")
def options():
    """Available genres, countries, seed established artists, and parameter defaults."""
    return {
        "genres": an.genre_options().genre.tolist(),
        "countries": an.country_options().country.tolist(),
        "seeds": rows(an.seed_search("", 10)),
        "defaults": an.DEFAULTS,
    }


@app.get("/api/summary")
def summary():
    """Real dataset counts for the page header."""
    return an.market_summary()


@app.get("/api/seeds")
def seeds(q: str = Query("", max_length=60), n: int = Query(8, ge=1, le=20)):
    """Type-ahead for the 'sounds like' box."""
    return rows(an.seed_search(q, n))


@app.get("/api/shortlist")
def shortlist(
    min_release: str = Query(an.DEFAULTS["min_release"], pattern=r"^\d{4}-\d{2}-\d{2}$"),
    min_baseline: int = Query(an.DEFAULTS["min_baseline"], ge=1, le=50),
    size_pct: float = Query(an.DEFAULTS["size_pct"], ge=0.5, le=0.99),
    growth_pct: float = Query(an.DEFAULTS["growth_pct"], ge=0.5, le=0.99),
    genre: Optional[str] = None,
    country: Optional[str] = None,
    preset: Optional[str] = None,
    seed_id: Optional[int] = None,
    velocity: Optional[str] = None,
    size_tier: Optional[str] = None,
    search: Optional[str] = None,
    scope: str = Query("emerging", pattern=r"^(emerging|all)$"),
    status: Optional[str] = Query(None, pattern=r"^(emerging|established|candidate|near)$"),
    sort_by: Optional[str] = Query("growth_desc", pattern=r"^(growth_desc|listeners_desc|listeners_asc|name_asc)$"),
    limit: int = Query(300, ge=1, le=1000),
    checks: Optional[str] = None,
):
    """Artists meeting discovery criteria. scope='emerging' returns the qualified shortlist; scope='all' returns the full catalog."""
    try:
        datetime.date.fromisoformat(min_release)
    except ValueError:
        raise HTTPException(422, "min_release must be a valid ISO date, YYYY-MM-DD")

    th = an.thresholds(min_baseline, size_pct, growth_pct)
    df = an.shortlist(
        min_release=min_release, min_baseline=min_baseline, size_pct=size_pct, growth_pct=growth_pct,
        genre=genre or None, country=country or None, preset=preset or None, seed_id=seed_id,
        velocity=velocity or None, size_tier=size_tier or None, search=search or None,
        scope=scope, status=status or None, sort_by=sort_by or "growth_desc", limit=limit, checks=_checks(checks),
    )
    return {
        "thresholds": th,
        "total_artists": th["n_scored"],
        "total": df.attrs.get("total", len(df)),
        "countries": df.attrs.get("countries", []),
        "artists": rows(df),
    }


@app.get("/api/insights")
def insights(
    min_release: str = Query(an.DEFAULTS["min_release"], pattern=r"^\d{4}-\d{2}-\d{2}$"),
    min_baseline: int = Query(an.DEFAULTS["min_baseline"], ge=1, le=50),
    size_pct: float = Query(an.DEFAULTS["size_pct"], ge=0.5, le=0.99),
    growth_pct: float = Query(an.DEFAULTS["growth_pct"], ge=0.5, le=0.99),
    genre: Optional[str] = None, country: Optional[str] = None, preset: Optional[str] = None, seed_id: Optional[int] = None,
    checks: Optional[str] = None,
):
    """Findings and country/genre counts for the current emerging set (bars ignore their own filter so you can switch)."""
    df = an.shortlist(min_release=min_release, min_baseline=min_baseline, size_pct=size_pct, growth_pct=growth_pct,
                      preset=preset or None, seed_id=seed_id, scope="emerging", limit=None, checks=_checks(checks))
    return an.insights(df, genre or None, country or None)



@app.get("/api/artist/{artist_id}")
def artist(artist_id: int):
    """Detailed profile metrics for a specific artist."""
    r = rows(an.artist_profile(artist_id))
    if not r:
        raise HTTPException(404, f"Artist ID {artist_id} not found")
    return r[0]


@app.get("/api/artist/{artist_id}/trend")
def trend(artist_id: int):
    """6-month monthly listeners (Mar–Aug 2026)."""
    return rows(an.artist_trend(artist_id))


@app.get("/api/artist/{artist_id}/fans")
def fans(artist_id: int, n: int = Query(10, ge=1, le=50)):
    """Taste community: established acts co-listened to by this artist's fans."""
    return rows(an.fans_also_play(artist_id, n))


@app.get("/api/artist/{artist_id}/tracks")
def tracks(artist_id: int, n: int = Query(5, ge=1, le=50)):
    """Top recordings ranked by recent listener momentum."""
    return rows(an.top_tracks(artist_id, n))


web_dir = ROOT / "web"

_mb_lock, _mb_last = threading.Lock(), [0.0]


def _mb_wait() -> None:
    """MusicBrainz asks for at most one request a second, so space our calls out."""
    with _mb_lock:
        gap = 1.1 - (time.time() - _mb_last[0])
        if gap > 0:
            time.sleep(gap)
        _mb_last[0] = time.time()


# ---- "Listen" links: go to the artist's own Spotify / YouTube page when MusicBrainz knows it, else search ----
@lru_cache(maxsize=2048)
def _mb_links(mbid: str) -> dict:
    """Spotify artist page and YouTube channel listed on the artist's MusicBrainz record ({} if none or offline)."""
    url = f"https://musicbrainz.org/ws/2/artist/{mbid}?inc=url-rels&fmt=json"
    _mb_wait()
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "EchoAI-class-project/0.1 (student project)"})
        with urllib.request.urlopen(req, timeout=6) as r:
            rels = json.load(r).get("relations", [])
    except Exception:
        return {}
    out = {}
    for rel in rels:
        u = (rel.get("url") or {}).get("resource", "")
        if "open.spotify.com/artist/" in u:
            out.setdefault("spotify", u)
        elif "youtube.com/" in u and "/watch" not in u:
            out.setdefault("youtube", u)
    return out


def _listen_url(service: str, name: str, mbid: Optional[str]) -> str:
    found = _mb_links(mbid).get(service) if mbid else None
    q = urllib.parse.quote(name)
    return found or (f"https://open.spotify.com/search/{q}" if service == "spotify"
                     else f"https://www.youtube.com/results?search_query={q}%20music")


@app.get("/api/go/{service}/{artist_id}")
def go(service: str, artist_id: int):
    if service not in ("spotify", "youtube"):
        raise HTTPException(404, "Unknown service")
    r = rows(an.artist_profile(artist_id))
    if not r:
        raise HTTPException(404, f"Artist ID {artist_id} not found")
    return RedirectResponse(_listen_url(service, r[0]["name"], r[0].get("artist_mbid")), status_code=302)


# ---- Artist pictures: MusicBrainz knows the Spotify page, Spotify's public oEmbed gives its picture (no key needed) ----
IMG_FILE = Path(__file__).resolve().parents[1] / "data" / "cache" / "images.json"
_MBID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
try:
    _imgs: dict = json.loads(IMG_FILE.read_text())
except Exception:
    _imgs = {}


def _norm(s: str) -> str:
    return re.sub(r"[\W_]+", "", s.casefold())


def _deezer_image(name: str) -> Optional[str]:
    """Deezer's free search needs no key. Only accept a result whose name matches exactly, so we never show the wrong band."""
    try:
        url = "https://api.deezer.com/search/artist?limit=5&q=" + urllib.parse.quote(name)
        with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "EchoAI-class-project/0.1"}), timeout=6) as r:
            for hit in json.load(r).get("data", []):
                pic = hit.get("picture_xl") or hit.get("picture_big")
                if pic and _norm(hit.get("name", "")) == _norm(name) and "/artist//" not in pic:  # "/artist//" is Deezer's blank placeholder
                    return pic
    except Exception:
        pass
    return None


_img_lock = threading.Lock()


@app.get("/api/img/{mbid}")
def artist_image(mbid: str, name: str = ""):
    """{"url": picture or null}. Remembered on disk, so each artist is looked up once.
    Spotify's picture first (found through MusicBrainz); otherwise Deezer's, matched by exact artist name."""
    if not _MBID.match(mbid):
        raise HTTPException(422, "Not an artist ID")
    if mbid not in _imgs:
        link = _mb_links(mbid).get("spotify")
        thumb = None
        if link:
            try:
                req = urllib.request.Request("https://open.spotify.com/oembed?url=" + urllib.parse.quote(link, safe=""),
                                             headers={"User-Agent": "EchoAI-class-project/0.1 (student project)"})
                with urllib.request.urlopen(req, timeout=6) as r:
                    thumb = json.load(r).get("thumbnail_url")
            except Exception:
                return {"url": None}  # offline or Spotify refused: try again next time, don't remember it
        if not thumb and name:
            thumb = _deezer_image(name)
        _imgs[mbid] = thumb
        try:
            with _img_lock:  # the background warm-up and page requests can save at the same time
                IMG_FILE.parent.mkdir(parents=True, exist_ok=True)
                IMG_FILE.write_text(json.dumps(_imgs))
        except OSError:
            pass
    return JSONResponse({"url": _imgs[mbid]}, headers={"Cache-Control": "public, max-age=86400"})


def _warm_pictures() -> None:
    """Look up every emerging artist's picture in the background, so the page shows photos straight away.
    Artists already saved are skipped, so after the first full run this takes seconds."""
    try:
        df = an.shortlist(scope="emerging", limit=None)
    except Exception:
        return
    for r in df.itertuples():
        mbid = getattr(r, "artist_mbid", None)
        if mbid and mbid not in _imgs:
            try:
                artist_image(str(mbid), str(r.name))
            except Exception:
                pass


@app.on_event("startup")
def _start_warmup() -> None:
    if os.environ.get("DSO576_WARM_PICTURES") == "1":  # set by run.py; tests never start it
        threading.Thread(target=_warm_pictures, daemon=True).start()


if web_dir.exists():
    app.mount("/", StaticFiles(directory=web_dir, html=True), name="web")
