"""Read the pitch-shift pedal out of a Rocksmith tone definition.

Rocksmith tones (carried into a .sloppak's arrangement JSON as ``tones.definitions``) list
their gear under ``GearList``: ``PrePedal1..3``, ``PostPedal1..3``, ``Rack1..3``, ``Amp`` and
``Cabinet``, each ``{"Key": ..., "KnobValues": {...}}``. The pitch pedals found in real
libraries, with the knobs that matter:

* ``Pedal_MultiPitch``  (whammy-style): ``Pedal_MultiPitch_Pitch1`` semitones (-24..24,
  fractional = detune), ``Pedal_MultiPitch_Mix`` 0..100.
* ``Rack_StudioPitch``: ``Rack_StudioPitch_Pitch`` semitones, ``Rack_StudioPitch_Mix``.
* ``Pedal_OctaveUp``: +12 (an unnamed knob says 12), ``Pedal_OctaveUp_Mix``.
* ``Pedal_Octavius``: -12 (unnamed knob), ``Pedal_Octavius_Mix``.
* ``Bass_Pedal_BassSubOctave``: -12.

Pure stdlib so the desktop app's bundled Python can run it.
"""

from __future__ import annotations

import math
import re

PITCH_GEAR = re.compile(r"multipitch|studiopitch|octaveup|octavius|suboctave|whammy|pitchshift|harmoni[sz]er", re.I)
_DEFAULT_SEMITONES = (
    (re.compile(r"octaveup", re.I), 12.0),
    (re.compile(r"octavius|suboctave", re.I), -12.0),
)


def _num(v) -> float | None:
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def pedal_pitch(gear: dict) -> dict | None:
    """{semitones, mix, gear} for one gear slot, or None when it isn't a pitch pedal
    (or is set to no shift / no wet signal)."""
    if not isinstance(gear, dict):
        return None
    key = str(gear.get("Key") or "")
    if not key or not PITCH_GEAR.search(key):
        return None
    knobs = gear.get("KnobValues") or {}
    if not isinstance(knobs, dict):
        knobs = {}
    semis = mix = None
    for k, v in knobs.items():
        n = _num(v)
        if n is None:
            continue
        name = str(k).lower()
        if re.search(r"_pitch\d*$", name) and semis is None:
            semis = n
        elif name.endswith("_mix"):
            mix = n
    if semis is None:
        # OctaveUp / Octavius carry their interval in an unnamed knob ("" = 12 / -12).
        unnamed = _num(knobs.get(""))
        if unnamed is not None and abs(unnamed) in (12.0, 24.0):
            semis = unnamed
    if semis is None:
        for rx, st in _DEFAULT_SEMITONES:
            if rx.search(key):
                semis = st
                break
    if semis is None or abs(semis) < 0.05:
        return None
    semis = max(-24.0, min(24.0, semis))
    mix = 1.0 if mix is None else max(0.0, min(1.0, mix / 100.0))
    if mix <= 0.0:
        return None
    return {"semitones": round(semis, 3), "mix": round(mix, 3), "gear": key}


def tone_pitch(definition: dict | None) -> dict | None:
    """The pitch pedal a tone uses (the wettest one when there are several), or None."""
    if not isinstance(definition, dict):
        return None
    best = None
    for slot, g in (definition.get("GearList") or {}).items():
        p = pedal_pitch(g)
        if p and (best is None or p["mix"] > best["mix"]):
            best = dict(p, slot=slot)
    return best
