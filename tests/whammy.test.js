// Whammy plugin (src/renderer/whammy): pure helpers, auto-engage from the song's
// Rocksmith pitch-pedal tones, manual override, the W shortcut and MIDI pedal /
// footswitch. Runs the real plugin script in a vm with a stub engine bridge,
// highway, fetch and event bus. Plus the gear parser (gear_pitch.py) via Python
// when one is on PATH.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');

const DIR = path.join(__dirname, '..', 'src', 'renderer', 'whammy');
const SRC = fs.readFileSync(path.join(DIR, 'screen.js'), 'utf8');

function helpers() {
    const mod = { exports: {} };
    vm.runInNewContext(SRC, { module: mod, console });
    return mod.exports;
}

const flush = () => new Promise((r) => setImmediate(r));

function run({ saved = {}, tones = {}, base = 'dist', changes = [], sections = [], pins = null, source = 'gear', filename = 'RATM.sloppak', screen = { player: true } } = {}) {
    const calls = [];
    const shortcuts = [];
    const handlers = {};
    const intervals = [];
    const timeouts = [];
    const clock = { t: 0 };
    const store = { whammy: JSON.stringify(saved) };
    if (pins) store['whammy.pins'] = JSON.stringify(pins);
    const window = {
        feedBackDesktop: {
            audio: {
                setWhammy: (p) => { calls.push(p); return Promise.resolve(true); },
                getWhammy: () => Promise.resolve({ supported: true, enabled: false, toeCents: 0, mix: 1, latencyMs: 11 }),
            },
        },
        highway: {
            getTime: () => clock.t,
            getToneBase: () => base,
            getToneChanges: () => changes,
            getSections: () => sections,
            getSongInfo: () => ({ arrangement: 'Lead' }),
        },
        _currentSongFile: filename,
        registerShortcut: (s) => shortcuts.push(s),
        addEventListener: () => {},
    };
    window.feedBack = { on: (name, fn) => { handlers[name] = fn; } };
    const fetched = [];
    const ctx = {
        window,
        console: { log() {}, warn() {} },
        localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } },
        document: {
            getElementById: (id) => (id === 'player'
                ? { classList: { contains: (c) => c === 'active' && screen.player } } : null),
            createElement: () => ({}),
        },
        navigator: {},
        fetch: (url) => { fetched.push(url); return Promise.resolve({ ok: true, json: () => Promise.resolve({ base, tones, source }) }); },
        setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; },
        clearInterval: () => {},
        setTimeout: (fn, ms) => { timeouts.push({ fn, ms }); return timeouts.length; },
        clearTimeout: () => {},
        encodeURIComponent,
        JSON, Math, Number, Object, Array, Promise, String,
    };
    vm.runInNewContext(SRC, ctx);
    const tick = () => intervals.find((i) => i.ms === 50).fn();
    const runTimeouts = () => { while (timeouts.length) timeouts.shift().fn(); };
    return { window, calls, shortcuts, handlers, clock, store, fetched, tick, runTimeouts, screen, w: window.__whammy };
}

test('toneAt: last change at or before t, else the base tone', () => {
    const { toneAt } = helpers();
    const ch = [{ t: 10, name: 'solo' }, { t: 20, name: 'dist' }];
    assert.equal(toneAt('dist', ch, 0), 'dist');
    assert.equal(toneAt('dist', ch, 10), 'solo');
    assert.equal(toneAt('dist', ch, 19.9), 'solo');
    assert.equal(toneAt('dist', ch, 25), 'dist');
    assert.equal(toneAt('', null, 5), '');
});

test('autoParamsFor: gear data wins, $song covers single-tone songs, names only as a fallback', () => {
    const { autoParamsFor } = helpers();
    const tones = { solo: { semitones: 12, mix: 1 }, Whammy: { semitones: 5, mix: 0.75 } };
    assert.deepEqual({ ...autoParamsFor('solo', tones, false) }, { heel: 1200, toe: 1200, mix: 1, label: '+12 st' });
    assert.equal(autoParamsFor('dist', tones, false), null);
    assert.equal(autoParamsFor('Whammy', tones, false).toe, 500);
    assert.equal(autoParamsFor('anything', { $song: { semitones: -12, mix: 0.4 } }, false).toe, -1200);
    // name fallback only when asked (songs without gear data)
    assert.equal(autoParamsFor('lead_whammy', {}, false), null);
    assert.equal(autoParamsFor('lead_whammy', {}, true).toe, 1200);
    assert.equal(autoParamsFor('allagive_dist8vb', {}, true).toe, -1200);
    assert.equal(autoParamsFor('clean', {}, true), null);
    // clamp to the engine's range; a detune keeps its fraction
    assert.equal(autoParamsFor('x', { x: { semitones: 40, mix: 1 } }, false).toe, 2400);
    assert.equal(autoParamsFor('x', { x: { semitones: 0.315, mix: 1 } }, false).toe, 32);
});

test('engineParams: modes, mix, pedal position and auto tones', () => {
    const { engineParams } = helpers();
    const st = { on: true, mode: 'down1', mix: 0.8, feel: 'tight' };
    assert.deepEqual({ ...engineParams(st, null, null) },
        { enabled: true, heelCents: 0, toeCents: -1200, position: 1, mix: 0.8, windowMs: 8 });
    assert.equal(engineParams(st, null, 0.25).position, 0.25);
    const auto = { heel: 500, toe: 500, mix: 0.75 };
    // auto without a pedal: static interval; with a pedal: sweep from dry to the tone's interval
    assert.equal(engineParams(st, auto, null).heelCents, 500);
    assert.equal(engineParams(st, auto, 0.5).heelCents, 0);
    assert.equal(engineParams(st, auto, 0.5).mix, 0.75);
    assert.equal(engineParams({ ...st, on: false }, null, null).enabled, false);
});

test('sectionAt: the section playing at t, keyed by its start time', () => {
    const { sectionAt } = helpers();
    const secs = [{ name: 'intro', time: 0 }, { name: 'solo', start_time: 120.5 }, { name: 'outro', time: 150 }];
    assert.equal(sectionAt(secs, 10).name, 'intro');
    assert.deepEqual({ ...sectionAt(secs, 121) }, { key: '120.50', name: 'solo' });
    assert.equal(sectionAt(secs, 200).name, 'outro');
    assert.equal(sectionAt([], 5), null);
});

test('matchMidi: CC and note bindings, device and channel filters', () => {
    const { matchMidi } = helpers();
    const cc = { kind: 'cc', ch: 0, num: 11, device: 'FCB1010' };
    assert.deepEqual({ ...matchMidi(cc, [0xb0, 11, 100], 'FCB1010') }, { value: 100 });
    assert.equal(matchMidi(cc, [0xb0, 11, 100], 'TD-17'), null, "another device's CC 11 is ignored");
    assert.equal(matchMidi(cc, [0xb1, 11, 100], 'FCB1010'), null, 'other channel ignored');
    assert.equal(matchMidi(cc, [0xb0, 4, 100], 'FCB1010'), null, 'other CC ignored');
    const note = { kind: 'note', ch: 0, num: 60, device: '' };
    assert.equal(matchMidi(note, [0x90, 60, 90], 'x').value, 90);
    assert.equal(matchMidi(note, [0x80, 60, 0], 'x').value, 0);
});

test('starts off and never engaged from a saved session', () => {
    const r = run({ saved: { mode: 'up2', mix: 0.6 } });
    assert.equal(r.w.state.on, false);
    assert.equal(r.calls.at(-1).enabled, false);
    assert.equal(r.w.state.mode, 'up2');
});

test('auto engages on the pitch-pedal tone with its interval and mix, then lets go', async () => {
    const r = run({ tones: { solo: { semitones: 12, mix: 1, gear: 'Pedal_MultiPitch' } },
        changes: [{ t: 30, name: 'solo' }, { t: 45, name: 'dist' }] });
    r.handlers['song:ready']();
    await flush(); await flush();
    assert.match(r.fetched[0], /\/api\/plugins\/whammy\/song_pitch\?filename=RATM\.sloppak&arrangement=Lead/);
    r.clock.t = 10; r.tick();
    assert.equal(r.w.state.on, false);
    r.clock.t = 31; r.tick();
    const on = r.calls.at(-1);
    assert.equal(on.enabled, true);
    assert.equal(on.toeCents, 1200);
    assert.equal(on.heelCents, 1200);
    assert.equal(on.mix, 1);
    r.clock.t = 46; r.tick();
    assert.equal(r.calls.at(-1).enabled, false);
    assert.equal(r.w.autoEngaged, false);
});

test('gear data is fetched for .feedpak songs too, not for PSARCs', async () => {
    const fp = run({ filename: 'starter/song.feedpak', tones: { solo: { semitones: 12, mix: 1 } } });
    fp.handlers['song:ready']();
    await flush(); await flush();
    assert.equal(fp.fetched.length, 1);
    const ps = run({ filename: 'breablow_p.psarc' });
    ps.handlers['song:ready']();
    await flush(); await flush();
    assert.equal(ps.fetched.length, 0);
});

test('a manual toggle wins until the tone changes', async () => {
    const r = run({ tones: { solo: { semitones: 12, mix: 1 } },
        changes: [{ t: 30, name: 'solo' }, { t: 45, name: 'dist' }, { t: 60, name: 'solo' }] });
    r.handlers['song:ready']();
    await flush(); await flush();
    r.clock.t = 31; r.tick();
    assert.equal(r.w.state.on, true);
    r.w.toggle();                       // player turns it off mid-solo
    assert.equal(r.calls.at(-1).enabled, false);
    r.clock.t = 35; r.tick();
    assert.equal(r.w.state.on, false, 'auto does not fight the player inside the same tone');
    r.clock.t = 50; r.tick();
    r.clock.t = 61; r.tick();
    assert.equal(r.w.state.on, true, 'next pitch-pedal tone engages again');
});

test('auto off: no engagement; turning auto off releases an auto-engaged pedal', async () => {
    const r = run({ saved: { auto: false }, tones: { solo: { semitones: 12, mix: 1 } }, base: 'solo' });
    r.handlers['song:ready']();
    await flush(); await flush();
    r.tick();
    assert.equal(r.w.state.on, false);
    const r2 = run({ tones: { solo: { semitones: 12, mix: 1 } }, base: 'solo' });
    r2.handlers['song:ready']();
    await flush(); await flush();
    r2.tick();
    assert.equal(r2.w.state.on, true);
    r2.w.set({ auto: false });
    r2.tick();
    assert.equal(r2.w.state.on, false);
});

test('song stop releases an auto-engaged pedal; playing again re-engages without a reload', async () => {
    const r = run({ tones: { solo: { semitones: 12, mix: 1 } }, changes: [{ t: 30, name: 'solo' }] });
    r.handlers['song:ready']();
    await flush(); await flush();
    r.clock.t = 31; r.tick();
    assert.equal(r.calls.at(-1).enabled, true);
    r.handlers['song:stop']();                  // Stop in the player: back to 0, no new song:ready
    assert.equal(r.calls.at(-1).enabled, false);
    r.clock.t = 0; r.tick();
    assert.equal(r.w.state.on, false);
    r.clock.t = 31; r.tick();
    assert.equal(r.w.state.on, true, "the song's tones survive a stop");
    assert.equal(r.fetched.length, 1);
});

test('auto only acts on the player screen', async () => {
    const r = run({ tones: { $song: { semitones: -12, mix: 0.5 } }, base: '' });
    r.handlers['song:ready']();
    await flush(); await flush();
    r.tick();
    assert.equal(r.w.state.on, true);
    r.screen.player = false;                     // back in the library
    r.tick();
    assert.equal(r.calls.at(-1).enabled, false);
    r.tick();
    assert.equal(r.w.state.on, false, 'stays off off the player');
    r.screen.player = true;
    r.tick();
    assert.equal(r.w.state.on, true);
});

test('W toggles, Shift+W cycles the mode (player scope)', () => {
    const r = run();
    const w = r.shortcuts.find((s) => s.key === 'w');
    const W = r.shortcuts.find((s) => s.key === 'W');
    const pin = r.shortcuts.find((s) => s.key === 'KeyW');
    assert.equal(w.scope, 'player');
    assert.equal(W.modifiers.shift, true);
    // core's matcher only checks modifiers that are set: each W shortcut must pin all four so
    // Ctrl+Shift+W (pin) can't also cycle the mode, and no Alt combo (the Window menu) is used.
    for (const s of [w, W, pin]) {
        for (const m of ['ctrl', 'alt', 'shift', 'meta']) assert.equal(typeof s.modifiers[m], 'boolean', `${s.key} ${m}`);
        assert.equal(s.modifiers.alt, false);
    }
    assert.deepEqual([w, W, pin].map((s) => `${s.modifiers.ctrl}${s.modifiers.shift}`), ['falsefalse', 'falsetrue', 'truetrue']);
    w.handler();
    assert.equal(r.calls.at(-1).enabled, true);
    assert.equal(r.calls.at(-1).toeCents, 1200);
    W.handler();
    assert.equal(r.w.state.mode, 'up2');
    assert.equal(r.calls.at(-1).toeCents, 2400);
    w.handler();
    assert.equal(r.calls.at(-1).enabled, false);
});

test('expression pedal sweeps position (coalesced); footswitch toggles on press', () => {
    const r = run({ saved: {
        pedal: { kind: 'cc', ch: 0, num: 11, device: 'FCB' },
        sw: { kind: 'cc', ch: 0, num: 64, device: 'FCB' },
    } });
    r.w.onMidi([0xb0, 11, 20], 'FCB');
    r.w.onMidi([0xb0, 11, 127], 'FCB');
    r.runTimeouts();
    const pos = r.calls.filter((c) => Object.keys(c).length === 1 && 'position' in c);
    assert.equal(pos.length, 1, 'one bridge call for a burst');
    assert.equal(pos[0].position, 1);
    r.w.onMidi([0xb0, 11, 0], 'TD-17');          // other device: ignored
    r.runTimeouts();
    assert.equal(r.calls.filter((c) => 'position' in c && Object.keys(c).length === 1).length, 1);
    r.w.onMidi([0xb0, 64, 127], 'FCB');         // press
    assert.equal(r.w.state.on, true);
    r.w.onMidi([0xb0, 64, 0], 'FCB');           // release: momentary switch, no toggle
    assert.equal(r.w.state.on, true);
    r.w.onMidi([0xb0, 64, 127], 'FCB');
    assert.equal(r.w.state.on, false);
    // with a pedal learned the engine gets the pedal position, not a fixed toe
    r.w.toggle();
    assert.equal(r.calls.at(-1).position, 1);
});

test('a pinned section engages with its saved mode and beats the tone data', async () => {
    const sections = [{ name: 'verse', time: 0 }, { name: 'solo', time: 100 }, { name: 'outro', time: 130 }];
    const r = run({ base: 'Distortion', sections,
        pins: { 'RATM.sloppak|Lead': { '100.00': { heel: 1200, toe: 1200, mix: 0.6, label: 'x' } } } });
    r.handlers['song:ready']();
    await flush(); await flush();
    r.clock.t = 50; r.tick();
    assert.equal(r.w.state.on, false);
    r.clock.t = 101; r.tick();
    assert.equal(r.calls.at(-1).enabled, true);
    assert.equal(r.calls.at(-1).toeCents, 1200);
    assert.equal(r.calls.at(-1).mix, 0.6);
    r.clock.t = 131; r.tick();
    assert.equal(r.calls.at(-1).enabled, false);
});

test('Pin saves the current mode for the section playing, per song and arrangement; again unpins', async () => {
    const sections = [{ name: 'verse', time: 0 }, { name: 'solo', time: 100 }];
    const r = run({ base: 'Distortion', sections, saved: { mode: 'down1', mix: 0.7 } });
    r.handlers['song:ready']();
    await flush(); await flush();
    r.clock.t = 105; r.tick();
    r.w.togglePin();
    const pins = JSON.parse(r.store['whammy.pins']);
    assert.deepEqual(Object.keys(pins), ['RATM.sloppak|Lead']);
    assert.equal(pins['RATM.sloppak|Lead']['100.00'].toe, -1200);
    assert.equal(pins['RATM.sloppak|Lead']['100.00'].mix, 0.7);
    assert.equal(r.calls.at(-1).enabled, true, 'engages right away');
    r.w.togglePin();
    assert.equal(r.store['whammy.pins'], '{}');
    assert.equal(r.calls.at(-1).enabled, false);
});

function python() {
    for (const exe of ['python3', 'python']) {
        const r = spawnSync(exe, ['-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' });
        if (r.status === 0 && r.stdout.trim() === '3') return exe;
    }
    return null;
}

test('gear_pitch.py reads Rocksmith pitch pedals', { skip: !python() && 'no python' }, () => {
    const script = `
import json, sys
sys.path.insert(0, ${JSON.stringify(DIR)})
from gear_pitch import tone_pitch, pedal_pitch
cases = {
  "multipitch": {"GearList": {"PrePedal2": {"Key": "Pedal_MultiPitch", "KnobValues": {"Pedal_MultiPitch_Pitch1": 12.0, "Pedal_MultiPitch_Mix": 100.0}}, "Amp": {"Key": "Amp_X"}}},
  "octup": {"GearList": {"PrePedal1": {"Key": "Pedal_OctaveUp", "KnobValues": {"": 12, "Pedal_OctaveUp_Mix": 25, "Pedal_OctaveUp_Tone": 85}}}},
  "octavius": {"GearList": {"PrePedal1": {"Key": "Pedal_Octavius", "KnobValues": {"": -12.0, "Pedal_Octavius_Mix": 39.0}}}},
  "rack": {"GearList": {"Rack1": {"Key": "Rack_StudioPitch", "KnobValues": {"Rack_StudioPitch_Pitch": -5.0, "Rack_StudioPitch_Mix": 28.0}}}},
  "zero": {"GearList": {"PrePedal1": {"Key": "Pedal_MultiPitch", "KnobValues": {"Pedal_MultiPitch_Pitch1": 0, "Pedal_MultiPitch_Mix": 50}}}},
  "dry": {"GearList": {"PrePedal1": {"Key": "Pedal_OctaveUp", "KnobValues": {"Pedal_OctaveUp_Mix": 0}}}},
  "none": {"GearList": {"PrePedal1": {"Key": "Pedal_Chorus", "KnobValues": {}}}},
  "two": {"GearList": {"PrePedal1": {"Key": "Pedal_OctaveUp", "KnobValues": {"Pedal_OctaveUp_Mix": 20}}, "PostPedal1": {"Key": "Pedal_MultiPitch", "KnobValues": {"Pedal_MultiPitch_Pitch1": 7, "Pedal_MultiPitch_Mix": 42}}}},
}
print(json.dumps({k: tone_pitch(v) for k, v in cases.items()}))
`;
    const r = spawnSync(python(), ['-I', '-c', script], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(out.multipitch, { semitones: 12, mix: 1, gear: 'Pedal_MultiPitch', slot: 'PrePedal2' });
    assert.equal(out.octup.semitones, 12);
    assert.equal(out.octup.mix, 0.25);
    assert.equal(out.octavius.semitones, -12);
    assert.equal(out.rack.semitones, -5);
    assert.equal(out.rack.mix, 0.28);
    assert.equal(out.zero, null);
    assert.equal(out.dry, null);
    assert.equal(out.none, null);
    assert.equal(out.two.gear, 'Pedal_MultiPitch', 'the wettest pitch pedal wins');
});
