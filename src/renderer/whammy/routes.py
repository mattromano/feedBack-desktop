"""Whammy plugin routes: which of a song's tones use a pitch pedal (Rocksmith gear data).

GET /api/plugins/whammy/song_pitch?filename=...&arrangement=...
  -> {"base": "<tone>", "tones": {"<tone name>": {semitones, mix, gear, slot}}, "source": "gear"}

Only .sloppak / .feedpak songs (same zip layout) carry tone definitions; anything else
answers with no tones.
"""

from __future__ import annotations

import json
import zipfile
from pathlib import Path


def song_pitch(song: Path, arrangement: str, tone_pitch) -> dict:
    import yaml

    def read(rel):
        if song.is_dir():
            return (song / rel).read_bytes()
        with zipfile.ZipFile(song) as z:
            return z.read(rel)

    man = yaml.safe_load(read("manifest.yaml")) or {}
    arrs = [a for a in man.get("arrangements", []) if isinstance(a, dict) and a.get("file")]
    # Only the arrangement being played: another part's tones (a bass sub-octave, a
    # single-tone rhythm part) must not switch the pedal on.
    pick = [a for a in arrs if (a.get("name") or "") == arrangement]
    out = {"base": "", "tones": {}, "source": "gear"}
    for a in pick:
        try:
            t = (json.loads(read(a["file"])) or {}).get("tones") or {}
        except (KeyError, ValueError, OSError):
            continue
        defs = [d for d in (t.get("definitions") or []) if isinstance(d, dict)]
        by_name = {}
        for d in defs:
            for k in (d.get("Key"), d.get("Name")):
                if k:
                    by_name[str(k).lower()] = d          # names differ in case from the definitions
        base = t.get("base") if isinstance(t.get("base"), str) else ""
        names = [base] + [c.get("name") for c in (t.get("changes") or []) if isinstance(c, dict)]
        names = [n for n in names if isinstance(n, str) and n]
        out["base"] = base
        if not names and len(defs) == 1:
            # single-tone arrangement: the whole song uses this tone
            p = tone_pitch(defs[0])
            if p:
                out["tones"]["$song"] = p
        for n in names:
            if n in out["tones"]:
                continue
            p = tone_pitch(by_name.get(n.lower()))
            if p:
                out["tones"][n] = p
        break
    return out


def setup(app, context):
    get_dlc_dir = context.get("get_dlc_dir")
    tone_pitch = context["load_sibling"]("gear_pitch").tone_pitch

    @app.get("/api/plugins/whammy/song_pitch")
    def whammy_song_pitch(filename: str, arrangement: str = ""):
        dlc = Path(get_dlc_dir()) if callable(get_dlc_dir) else None
        empty = {"base": "", "tones": {}, "source": "none"}
        if dlc is None or not filename:
            return empty
        song = (dlc / filename).resolve()
        if dlc.resolve() not in song.parents or song.suffix.lower() not in (".sloppak", ".feedpak") or not song.exists():
            return empty
        try:
            return song_pitch(song, arrangement, tone_pitch)
        except Exception as e:            # malformed song: no auto-engage
            return dict(empty, error=str(e))
