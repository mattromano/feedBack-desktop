// Whammy: a whammy-style pitch pedal for the guitar you play.
//
// The shift runs in the native engine (WhammyShifter in SourceChain), after note detection and
// before the amp chain, like a real pedal in front of the amp: scoring and the tuner keep hearing
// what you fret, the NAM/IR chain hears the shifted guitar. Control is the desktop bridge's
// audio.setWhammy({ enabled, heelCents, toeCents, position, mix, windowMs }) (partial updates);
// status comes back from audio.getWhammy().
//
// Ways to drive it:
//   - Player bar: on/off, mode, dry/wet mix, Auto, MIDI learn.
//   - Keys (player): W toggles, Shift+W cycles the mode, Ctrl+Shift+W pins / unpins the
//     current mode to the section playing (Alt+W would open the Window menu on Windows).
//   - MIDI: learn an expression pedal (CC) to sweep heel -> toe like a real whammy, and a
//     footswitch (note or CC) to toggle. Bindings remember the device, so a drum kit's hi-hat
//     pedal (also CC 4) doesn't move it.
//   - Auto: switches on by itself while the song's current Rocksmith tone uses a pitch pedal
//     (Pedal_MultiPitch, Pedal_OctaveUp, Pedal_Octavius, Rack_StudioPitch...), with that pedal's
//     interval and mix (read from the .sloppak / .feedpak by routes.py). Songs without gear data fall back
//     to tone names ("whammy", "8va", "8vb"). A manual toggle wins until the next tone change.
//   - Pinned sections (per song + arrangement, saved locally): "Pin" stores the current mode and
//     mix for the chart section you're in, and Auto engages there. Covers whammy parts the
//     Rocksmith tone doesn't encode (single-tone songs like Sleep Now in the Fire). A pin beats
//     the tone data.
(function () {
    'use strict';

    // ── Pure helpers (also exported for tests) ──────────────────────────────
    const MODES = [
        { id: 'up1', label: '+1 oct', heel: 0, toe: 1200, mix: 1 },
        { id: 'up2', label: '+2 oct', heel: 0, toe: 2400, mix: 1 },
        { id: 'down1', label: '−1 oct', heel: 0, toe: -1200, mix: 1 },
        { id: 'down2', label: '−2 oct', heel: 0, toe: -2400, mix: 1 },
        { id: 'octblend', label: 'Oct up + dry', heel: 1200, toe: 1200, mix: 0.5 },
        { id: 'harm5', label: 'Harmony 5th', heel: 700, toe: 700, mix: 0.5 },
        { id: 'harm4dn', label: 'Harmony 4th ↓', heel: -500, toe: -500, mix: 0.5 },
        { id: 'detune', label: 'Detune', heel: -15, toe: -15, mix: 0.5 },
    ];
    const WINDOWS = { tight: 8, balanced: 14, smooth: 22 };

    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

    // The tone playing at time t: the last change at or before t, else the base tone.
    function toneAt(base, changes, t) {
        let cur = base || '';
        if (Array.isArray(changes)) {
            for (const c of changes) {
                if (!c || typeof c.t !== 'number' || typeof c.name !== 'string') continue;
                if (c.t <= t) cur = c.name; else break;
            }
        }
        return cur;
    }

    // Fallback when a song has no gear data (PSARC / no definitions): guess from the tone name.
    function pitchFromName(name) {
        const n = String(name || '').toLowerCase();
        if (!n) return null;
        if (/whamm/.test(n)) return { semitones: 12, mix: 1, gear: 'name' };
        if (/8vb|oct(ave)?[_ -]?down|suboct/.test(n)) return { semitones: -12, mix: 0.5, gear: 'name' };
        if (/8va|oct(ave)?[_ -]?up|12[_ -]?str/.test(n)) return { semitones: 12, mix: 0.4, gear: 'name' };
        return null;
    }

    // Auto settings for a tone: { heel, toe, mix, label } or null (pedal off).
    function autoParamsFor(toneName, pitchTones, useNames) {
        const tones = pitchTones || {};
        let p = (toneName && tones[toneName]) || null;
        if (!p && tones.$song) p = tones.$song;
        if (!p && useNames) p = pitchFromName(toneName);
        if (!p) return null;
        const cents = Math.round(clamp(Number(p.semitones) || 0, -24, 24) * 100);
        if (!cents) return null;
        const mix = clamp(Number(p.mix), 0, 1);
        const st = cents / 100;
        return { heel: cents, toe: cents, mix: Number.isFinite(mix) ? mix : 1,
            label: (st > 0 ? '+' : '') + (Number.isInteger(st) ? st : st.toFixed(2)) + ' st' };
    }

    // What to send to the engine for a given state (pedalPosition null = no pedal learned).
    function engineParams(state, auto, pedalPosition) {
        const m = MODES.find((x) => x.id === state.mode) || MODES[0];
        const src = auto || { heel: m.heel, toe: m.toe, mix: state.mix };
        // Auto tones are static (heel = toe) unless a pedal is learned: then the pedal sweeps
        // from dry (heel 0) to the tone's interval, like the record.
        const heel = auto && pedalPosition != null ? 0 : src.heel;
        return {
            enabled: !!state.on,
            heelCents: heel,
            toeCents: src.toe,
            position: pedalPosition == null ? 1 : clamp(pedalPosition, 0, 1),
            mix: clamp(Number(src.mix), 0, 1),
            windowMs: WINDOWS[state.feel] || WINDOWS.balanced,
        };
    }

    // The chart section playing at time t: { key, name } (key = start time, stable per chart).
    function sectionAt(sections, t) {
        let cur = null;
        if (Array.isArray(sections)) {
            for (const s of sections) {
                if (!s) continue;
                const st = Number(s.time ?? s.startTime ?? s.start_time ?? s.start);
                if (!Number.isFinite(st)) continue;
                if (st <= t + 1e-6) cur = { key: st.toFixed(2), name: String(s.name || '') };
                else break;
            }
        }
        return cur;
    }

    // A MIDI message against a binding: { kind: 'cc'|'note', ch, num, device }.
    function matchMidi(bind, data, deviceName) {
        if (!bind || !data || data.length < 2) return null;
        if (bind.device && deviceName && bind.device !== deviceName) return null;
        const status = data[0] & 0xf0, ch = data[0] & 0x0f;
        if (bind.ch != null && bind.ch !== ch) return null;
        if (bind.kind === 'cc' && status === 0xb0 && data[1] === bind.num) return { value: data[2] || 0 };
        if (bind.kind === 'note' && data[1] === bind.num) {
            if (status === 0x90) return { value: data[2] || 0 };
            if (status === 0x80) return { value: 0 };
        }
        return null;
    }

    if (typeof module !== 'undefined' && module.exports && typeof window === 'undefined') {
        module.exports = { MODES, WINDOWS, toneAt, sectionAt, pitchFromName, autoParamsFor, engineParams, matchMidi };
        return;
    }
    if (window.__whammy) return;

    const api = () => {
        const d = window.feedBackDesktop || window.slopsmithDesktop;
        return d && d.audio;
    };
    // Browser (no desktop bridge): nothing to drive.
    if (!api()) return;

    // ── State ───────────────────────────────────────────────────────────────
    const KEY = 'whammy';
    function load() {
        let s = {};
        try { s = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch (_) { /* ignore */ }
        const mode = MODES.some((m) => m.id === s.mode) ? s.mode : 'up1';
        const mix = Number.isFinite(Number(s.mix)) ? clamp(Number(s.mix), 0, 1)
            : (MODES.find((m) => m.id === mode) || MODES[0]).mix;
        return {
            on: false,                                  // never starts engaged
            mode,
            mix,
            feel: WINDOWS[s.feel] ? s.feel : 'balanced',
            auto: s.auto !== false,                     // on by default
            autoNames: s.autoNames !== false,
            pedal: s.pedal && typeof s.pedal === 'object' ? s.pedal : null,
            sw: s.sw && typeof s.sw === 'object' ? s.sw : null,
            pedalInvert: !!s.pedalInvert,
        };
    }
    const state = load();
    let supported = null;
    let latencyMs = 0;
    let pedalPos = null;            // last pedal position 0..1 (null until the pedal moves)
    // Auto-engage
    let pitchTones = {};            // tone name -> {semitones, mix, gear}
    let songHasGear = false;
    let autoParams = null;          // params of the tone playing now (when auto drives)
    let autoTone = null;            // tone name auto last saw
    let manualOverrideTone = null;  // a manual toggle wins until the tone changes
    let autoEngaged = false;        // auto turned the pedal on (so it may turn it off)

    // Pinned sections: { "<song file>|<arrangement>": { "<section key>": {heel, toe, mix, label, name} } }
    const PINS_KEY = 'whammy.pins';
    function loadPins() {
        try { return JSON.parse(localStorage.getItem(PINS_KEY) || '{}') || {}; } catch (_) { return {}; }
    }
    let pins = loadPins();
    function songPins() {
        const { filename, arrangement } = songContext();
        return filename ? (pins[filename + '|' + arrangement] || {}) : {};
    }
    let curSection = null;          // { key, name } playing now
    function togglePin() {
        const { filename, arrangement } = songContext();
        if (!filename || !curSection) { flash('No section here'); return; }
        const k = filename + '|' + arrangement;
        const sp = Object.assign({}, pins[k] || {});
        if (sp[curSection.key]) {
            delete sp[curSection.key];
            flash('Unpinned ' + (curSection.name || 'section'));
        } else {
            const m = MODES.find((x) => x.id === state.mode) || MODES[0];
            sp[curSection.key] = { heel: m.heel, toe: m.toe, mix: state.mix, name: curSection.name,
                label: m.label + ' · ' + (curSection.name || 'section') };
            flash('Pinned ' + m.label + ' to ' + (curSection.name || 'section'));
        }
        if (Object.keys(sp).length) pins[k] = sp; else delete pins[k];
        try { localStorage.setItem(PINS_KEY, JSON.stringify(pins)); } catch (_) { /* ignore */ }
        manualOverrideTone = null;
        autoTick(true);
    }

    function save() {
        const { mode, mix, feel, auto, autoNames, pedal, sw, pedalInvert } = state;
        try { localStorage.setItem(KEY, JSON.stringify({ mode, mix, feel, auto, autoNames, pedal, sw, pedalInvert })); }
        catch (_) { /* ignore */ }
    }

    // ── Engine ──────────────────────────────────────────────────────────────
    let lastSent = '';
    function apply(force) {
        const a = api();
        if (!a || typeof a.setWhammy !== 'function') { supported = false; return; }
        const p = engineParams(state, autoEngaged ? autoParams : null, state.pedal ? pedalPos : null);
        const sig = JSON.stringify(p);
        if (!force && sig === lastSent) return;
        lastSent = sig;
        Promise.resolve(a.setWhammy(p)).catch(() => {});
    }

    // Pedal sweeps: coalesce CC bursts into one bridge call per ~10 ms.
    let pedalTimer = null;
    function sendPosition() {
        pedalTimer = null;
        const a = api();
        if (!a || typeof a.setWhammy !== 'function' || pedalPos == null) return;
        Promise.resolve(a.setWhammy({ position: pedalPos })).catch(() => {});
        try { lastSent = JSON.stringify(engineParams(state, autoEngaged ? autoParams : null, pedalPos)); } catch (_) { /* ignore */ }
        renderPedal();
    }

    function set(patch, opts = {}) {
        Object.assign(state, patch);
        if (opts.manual && 'on' in patch) {
            // A manual toggle beats auto until the tone changes.
            manualOverrideTone = autoTone;
            autoEngaged = false;
        }
        save();
        apply();
        render();
    }
    const toggle = () => set({ on: !state.on }, { manual: true });
    function cycleMode(dir = 1) {
        const i = MODES.findIndex((m) => m.id === state.mode);
        const m = MODES[(i + dir + MODES.length) % MODES.length];
        set({ mode: m.id, mix: m.mix });
        flash(m.label);
    }

    // ── Auto-engage ─────────────────────────────────────────────────────────
    function songContext() {
        const hw = window.highway;
        const si = (hw && hw.getSongInfo && hw.getSongInfo()) || {};
        const host = window.feedBack || window.slopsmith;
        const cs = (host && host.currentSong) || {};
        const filename = window._currentSongFile || si.filename || cs.filename || '';
        let arrangement = si.arrangement || '';
        if (!arrangement && Array.isArray(si.arrangements)) {
            const a = si.arrangements.find((x) => x && x.index === si.arrangement_index);
            if (a) arrangement = a.name || '';
        }
        return { filename, arrangement };
    }

    let songSeq = 0;
    async function loadSongPitch() {
        const seq = ++songSeq;
        pitchTones = {};
        songHasGear = false;
        autoTone = null;
        manualOverrideTone = null;
        const { filename, arrangement } = songContext();
        if (filename && /\.(sloppak|feedpak)\/?$/i.test(filename)) {
            try {
                const r = await fetch('/api/plugins/whammy/song_pitch?filename=' + encodeURIComponent(filename)
                    + '&arrangement=' + encodeURIComponent(arrangement));
                if (r.ok) {
                    const j = await r.json();
                    if (seq !== songSeq) return;
                    pitchTones = (j && j.tones) || {};
                    songHasGear = !!(j && j.source === 'gear');
                }
            } catch (_) { /* no gear: names only */ }
        }
        if (seq !== songSeq) return;
        const n = Object.keys(pitchTones).length;
        if (n) console.log('[whammy] pitch-pedal tones in this song:', pitchTones);
        autoTick(true);
        render();
    }

    // Auto only acts on the player screen: in the library the highway still holds the last
    // song's tones, and an octave there would follow you around the menus.
    function onPlayer() {
        if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return true;
        const p = document.getElementById('player');
        return !p || !p.classList || p.classList.contains('active');
    }

    function release() {
        if (autoEngaged) { autoEngaged = false; state.on = false; apply(); render(); }
    }

    function autoTick(forceRender) {
        if (!state.auto || !onPlayer()) {
            release();
            return;
        }
        const hw = window.highway;
        if (!hw || typeof hw.getTime !== 'function') return;
        let t = 0;
        try { t = Number(hw.getTime()) || 0; } catch (_) { return; }
        const base = (hw.getToneBase && hw.getToneBase()) || '';
        const changes = (hw.getToneChanges && hw.getToneChanges()) || [];
        const tone = toneAt(base, changes, t);
        let sections = [];
        try { sections = (hw.getSections && hw.getSections()) || []; } catch (_) { sections = []; }
        curSection = sectionAt(sections, t);
        // The manual override lasts until the tone or the section changes.
        const where = tone + '|' + (curSection ? curSection.key : '');
        if (where !== autoTone) {
            autoTone = where;
            if (manualOverrideTone !== null && manualOverrideTone !== where) manualOverrideTone = null;
        }
        if (manualOverrideTone !== null) { if (forceRender) render(); return; }
        const pin = curSection ? songPins()[curSection.key] : null;
        const p = pin ? { heel: pin.heel, toe: pin.toe, mix: pin.mix, label: pin.label }
            : autoParamsFor(tone, pitchTones, state.autoNames && !songHasGear);
        const sigOld = JSON.stringify(autoParams);
        if (p) {
            autoParams = p;
            if (!state.on || !autoEngaged || JSON.stringify(p) !== sigOld) {
                state.on = true;
                autoEngaged = true;
                apply();
                render();
                if (!sigOld || sigOld === 'null') flash('Auto ' + p.label);
            }
        } else {
            autoParams = null;
            if (autoEngaged) {
                autoEngaged = false;
                state.on = false;
                apply();
                render();
            }
        }
        if (forceRender) render();
    }

    // Stop / end: let go of an auto-engaged pedal but keep the song's tones. A Stop in the
    // player returns to the start without a new song:ready, and Play must still find them.
    // A new song replaces them in loadSongPitch.
    function songStopped() {
        autoTone = null;
        manualOverrideTone = null;
        autoParams = null;
        release();
        render();
    }

    // ── MIDI ────────────────────────────────────────────────────────────────
    let midiAccess = null;
    let learning = null;            // 'pedal' | 'sw' | null
    let lastSwitchValue = 0;
    async function initMidi() {
        if (midiAccess || typeof navigator === 'undefined' || !navigator.requestMIDIAccess) return;
        // Its own listener on every input (learn has to hear any device; core's midiInput
        // domain opens one selected source). addEventListener leaves the core provider's
        // onmidimessage alone. Same 4 s guard as core: requestMIDIAccess can hang.
        try {
            midiAccess = await new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('Web MIDI did not answer')), 4000);
                navigator.requestMIDIAccess({ sysex: false }).then(
                    (a) => { clearTimeout(timer); resolve(a); },
                    (e) => { clearTimeout(timer); reject(e); });
            });
        } catch (e) {
            console.warn('[whammy] MIDI unavailable:', e && e.message);
            return;
        }
        const hook = () => {
            midiAccess.inputs.forEach((input) => {
                if (input.__whammyHooked) return;
                input.__whammyHooked = true;
                input.addEventListener('midimessage', (ev) => onMidi(ev.data, input.name || input.id));
            });
        };
        hook();
        midiAccess.addEventListener('statechange', hook);
    }

    function onMidi(data, device) {
        if (!data || data.length < 2) return;
        const status = data[0] & 0xf0;
        if (learning) {
            if (status !== 0xb0 && status !== 0x90) return;
            if (status === 0x90 && !data[2]) return;              // note-off-as-velocity-0
            const bind = { kind: status === 0xb0 ? 'cc' : 'note', ch: data[0] & 0x0f, num: data[1], device };
            if (learning === 'pedal' && bind.kind !== 'cc') return; // an expression pedal sends CCs
            const what = learning;
            learning = null;
            set(what === 'pedal' ? { pedal: bind } : { sw: bind });
            flash((what === 'pedal' ? 'Pedal' : 'Switch') + ': ' + bindLabel(bind));
            renderMidiMenu();
            return;
        }
        const pm = matchMidi(state.pedal, data, device);
        if (pm) {
            let v = pm.value / 127;
            if (state.pedalInvert) v = 1 - v;
            pedalPos = v;
            if (!pedalTimer) pedalTimer = setTimeout(sendPosition, 10);
        }
        const sm = matchMidi(state.sw, data, device);
        if (sm) {
            // Toggle on the press edge; works for momentary and latching switches alike.
            const pressed = sm.value >= 64;
            const wasPressed = lastSwitchValue >= 64;
            lastSwitchValue = sm.value;
            if (state.sw.kind === 'note' ? pressed : (pressed !== wasPressed && pressed)) toggle();
            else if (state.sw.kind === 'cc' && !pressed && wasPressed && state.sw.latching) toggle();
        }
    }
    const bindLabel = (b) => !b ? 'none'
        : (b.kind === 'cc' ? 'CC ' : 'Note ') + b.num + ' ch ' + ((b.ch || 0) + 1) + (b.device ? ' · ' + b.device : '');

    // ── UI ──────────────────────────────────────────────────────────────────
    function flash(text) {
        const el = document.getElementById('wh-flash');
        if (!el) return;
        el.textContent = text;
        el.style.opacity = '1';
        clearTimeout(flash._t);
        flash._t = setTimeout(() => { el.style.opacity = '0'; }, 1400);
    }

    function statusText() {
        if (supported === false) return 'not supported';
        if (!state.on) return autoParams === null && state.auto && Object.keys(pitchTones).length ? 'auto ready' : 'off';
        const p = engineParams(state, autoEngaged ? autoParams : null, state.pedal ? pedalPos : null);
        const cents = p.heelCents + (p.toeCents - p.heelCents) * p.position;
        const st = cents / 100;
        const lat = latencyMs > 0 ? ` +${latencyMs.toFixed(0)}ms` : '';
        return (autoEngaged ? 'auto ' : '') + (st > 0 ? '+' : '') + (Number.isInteger(st) ? st : st.toFixed(1)) + ' st' + lat;
    }

    function renderPedal() {
        const bar = document.getElementById('wh-pedalbar');
        if (bar) bar.style.width = Math.round((pedalPos == null ? 1 : pedalPos) * 100) + '%';
        const info = document.getElementById('wh-info');
        if (info) info.textContent = statusText();
    }

    function render() {
        const wrap = document.getElementById('wh-ctl');
        if (!wrap) return;
        const onb = document.getElementById('wh-on');
        onb.textContent = state.on ? 'Whammy ON' : 'Whammy';
        onb.setAttribute('aria-pressed', state.on ? 'true' : 'false');
        onb.style.background = state.on ? 'rgba(234,88,12,.55)' : '';
        onb.style.color = state.on ? '#fff7ed' : '';
        const md = document.getElementById('wh-mode');
        if (md.value !== state.mode) md.value = state.mode;
        md.disabled = autoEngaged;
        md.title = autoEngaged ? 'Auto is driving the pedal from this song’s tone.' : 'Pedal mode. Shift+W cycles.';
        const mx = document.getElementById('wh-mix');
        const mixNow = autoEngaged && autoParams ? autoParams.mix : state.mix;
        if (Number(mx.value) !== Math.round(mixNow * 100)) mx.value = String(Math.round(mixNow * 100));
        mx.disabled = autoEngaged;
        document.getElementById('wh-mix-label').textContent = Math.round(mixNow * 100) + '%';
        const au = document.getElementById('wh-auto');
        const n = Object.keys(pitchTones).length;
        au.textContent = 'Auto' + (state.auto && n ? ` (${n})` : '');
        au.setAttribute('aria-pressed', state.auto ? 'true' : 'false');
        au.style.background = state.auto ? 'rgba(14,116,144,.45)' : '';
        au.style.color = state.auto ? '#e0f2fe' : '';
        au.title = 'Switch on by itself while the song’s Rocksmith tone uses a pitch pedal (whammy, octave, harmony), with that pedal’s interval and mix.'
            + (n ? ' This song: ' + Object.entries(pitchTones).map(([k, v]) => `${k === '$song' ? 'whole song' : k} ${v.semitones > 0 ? '+' : ''}${v.semitones} st ${Math.round(v.mix * 100)}%`).join(', ') : '');
        const pinb = document.getElementById('wh-pin');
        if (pinb) {
            const sp = songPins();
            const pinnedHere = !!(curSection && sp[curSection.key]);
            const count = Object.keys(sp).length;
            pinb.textContent = (pinnedHere ? 'Unpin' : 'Pin') + (count ? ` (${count})` : '');
            pinb.title = (pinnedHere ? 'Stop auto-engaging in this section' : 'Auto-engage the current mode and mix in this chart section (this song and arrangement). Ctrl+Shift+W does the same.')
                + (curSection ? ` Section: ${curSection.name || '?'}.` : '');
        }
        const mb = document.getElementById('wh-midi');
        mb.textContent = 'MIDI' + (state.pedal || state.sw ? ' ●' : '');
        document.getElementById('wh-pedalwrap').style.display = state.pedal ? '' : 'none';
        renderPedal();
        wrap.classList.toggle('wh-on', !!state.on);
    }

    function btn(text, title, onClick) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = text;
        b.title = title;
        b.className = 'px-1.5 rounded bg-dark-600 hover:bg-dark-500 text-xs text-gray-300';
        b.addEventListener('click', onClick);
        return b;
    }

    function renderMidiMenu() {
        const menu = document.getElementById('wh-midimenu');
        if (!menu) return;
        const line = (label, bind, learnWhat) => {
            const row = document.createElement('div');
            row.style.cssText = 'display:flex;align-items:center;gap:6px;margin:3px 0';
            const l = document.createElement('span');
            l.style.cssText = 'min-width:150px';
            l.textContent = learning === learnWhat ? `${label}: move/press it now…` : `${label}: ${bindLabel(bind)}`;
            row.append(l,
                btn(learning === learnWhat ? 'Cancel' : 'Learn', 'Listen for the next MIDI message', () => {
                    learning = learning === learnWhat ? null : learnWhat;
                    initMidi();
                    renderMidiMenu();
                }),
                btn('Clear', 'Forget this binding', () => {
                    if (learnWhat === 'pedal') { pedalPos = null; set({ pedal: null }); } else set({ sw: null });
                    renderMidiMenu();
                }));
            return row;
        };
        menu.innerHTML = '';
        const head = document.createElement('div');
        head.style.cssText = 'font-weight:600;margin-bottom:4px';
        head.textContent = 'Whammy MIDI';
        const inv = document.createElement('label');
        inv.style.cssText = 'display:flex;align-items:center;gap:6px;margin-top:4px';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = state.pedalInvert;
        cb.addEventListener('change', () => set({ pedalInvert: cb.checked }));
        inv.append(cb, document.createTextNode('Invert pedal (toe = dry)'));
        const feel = document.createElement('label');
        feel.style.cssText = 'display:flex;align-items:center;gap:6px;margin-top:4px';
        const fs = document.createElement('select');
        fs.className = 'bg-dark-600 rounded text-xs text-gray-300';
        for (const [id, ms] of Object.entries(WINDOWS)) {
            const o = document.createElement('option');
            o.value = id;
            o.textContent = id[0].toUpperCase() + id.slice(1) + ` (${ms} ms grains)`;
            fs.append(o);
        }
        fs.value = state.feel;
        fs.addEventListener('change', () => set({ feel: fs.value }));
        feel.append(document.createTextNode('Tracking'), fs);
        const names = document.createElement('label');
        names.style.cssText = 'display:flex;align-items:center;gap:6px;margin-top:4px';
        const nb = document.createElement('input');
        nb.type = 'checkbox';
        nb.checked = state.autoNames;
        nb.addEventListener('change', () => set({ autoNames: nb.checked }));
        names.append(nb, document.createTextNode('Auto: guess from tone names when a song has no gear data'));
        const help = document.createElement('div');
        help.style.cssText = 'color:#9ca3af;margin-top:4px;max-width:330px';
        help.textContent = 'With a pedal learned it sweeps from dry (heel) to the full interval (toe). The switch toggles the whammy; W does the same on the keyboard.';
        menu.append(head, line('Expression pedal', state.pedal, 'pedal'), line('Footswitch', state.sw, 'sw'), inv, feel, names, help);
    }

    function ensure() {
        const bar = document.getElementById('player-controls');
        if (!bar || document.getElementById('wh-ctl')) return;
        const wrap = document.createElement('span');
        wrap.id = 'wh-ctl';
        wrap.className = 'inline-flex items-center gap-1 text-xs text-gray-500';
        wrap.style.position = 'relative';

        const onb = btn('Whammy', 'Whammy pedal on/off (W). Sits in front of the amp; note detection keeps judging what you fret.', toggle);
        onb.id = 'wh-on';

        const md = document.createElement('select');
        md.id = 'wh-mode';
        md.className = 'bg-dark-600 rounded text-xs text-gray-300';
        md.setAttribute('aria-label', 'Whammy mode');
        for (const m of MODES) {
            const o = document.createElement('option');
            o.value = m.id;
            o.textContent = m.label;
            md.append(o);
        }
        md.addEventListener('change', () => {
            const m = MODES.find((x) => x.id === md.value) || MODES[0];
            set({ mode: m.id, mix: m.mix });
        });

        const mx = document.createElement('input');
        mx.type = 'range';
        mx.id = 'wh-mix';
        mx.min = '0'; mx.max = '100'; mx.step = '1';
        mx.className = 'w-16 accent-accent slider-input';
        mx.title = 'Dry/wet mix. Double-click for the mode’s default.';
        mx.setAttribute('aria-label', 'Whammy mix');
        mx.addEventListener('input', () => set({ mix: Number(mx.value) / 100 }));
        mx.addEventListener('dblclick', () => set({ mix: (MODES.find((x) => x.id === state.mode) || MODES[0]).mix }));
        const ml = document.createElement('span');
        ml.id = 'wh-mix-label';
        ml.className = 'w-8 tabular-nums';

        const au = btn('Auto', '', () => {
            set({ auto: !state.auto });
            if (state.auto) { manualOverrideTone = null; autoTick(true); }
        });
        au.id = 'wh-auto';

        const pw = document.createElement('span');
        pw.id = 'wh-pedalwrap';
        pw.title = 'Expression pedal position';
        pw.style.cssText = 'display:none;width:28px;height:6px;border-radius:3px;background:rgba(255,255,255,.12);overflow:hidden';
        const pb = document.createElement('span');
        pb.id = 'wh-pedalbar';
        pb.style.cssText = 'display:block;height:100%;width:100%;background:#fb923c';
        pw.append(pb);

        const mb = btn('MIDI', 'Learn an expression pedal and a footswitch', () => {
            const menu = document.getElementById('wh-midimenu');
            const open = menu.style.display === 'none';
            menu.style.display = open ? '' : 'none';
            if (open) { initMidi(); renderMidiMenu(); } else learning = null;
        });
        mb.id = 'wh-midi';
        const pinb = btn('Pin', '', togglePin);
        pinb.id = 'wh-pin';
        const menu = document.createElement('div');
        menu.id = 'wh-midimenu';
        menu.style.cssText = 'display:none;position:absolute;bottom:130%;left:0;z-index:60;padding:8px 10px;border-radius:8px;'
            + 'background:#111827;border:1px solid #374151;color:#e5e7eb;font-size:12px;white-space:nowrap;box-shadow:0 8px 24px rgba(0,0,0,.5)';

        const info = document.createElement('span');
        info.id = 'wh-info';
        info.className = 'tabular-nums text-gray-400';
        const fl = document.createElement('span');
        fl.id = 'wh-flash';
        fl.style.cssText = 'position:absolute;bottom:130%;right:0;padding:2px 6px;border-radius:4px;background:#ea580c;color:#fff;'
            + 'opacity:0;transition:opacity .3s;pointer-events:none;white-space:nowrap';

        wrap.append(onb, md, mx, ml, au, pinb, pw, mb, info, menu, fl);
        bar.append(wrap);
        render();
    }

    // Keep the engine in step (it resets on an engine restart / device change) and read latency.
    async function poll() {
        const a = api();
        if (!a || typeof a.getWhammy !== 'function') { supported = false; render(); return; }
        try {
            const w = await a.getWhammy();
            supported = !!(w && w.supported);
            if (supported) {
                latencyMs = Number(w.latencyMs) || 0;
                const want = engineParams(state, autoEngaged ? autoParams : null, state.pedal ? pedalPos : null);
                if (!!w.enabled !== want.enabled || Math.round(Number(w.toeCents)) !== Math.round(want.toeCents)
                    || Math.abs(Number(w.mix) - want.mix) > 0.01) apply(true);
            }
        } catch (_) { /* ignore */ }
        render();
    }

    // ── Shortcuts ───────────────────────────────────────────────────────────
    function registerKeys() {
        if (typeof window.registerShortcut !== 'function') return false;
        window.registerShortcut({ key: 'w', description: 'Whammy on/off', scope: 'player',
            modifiers: { shift: false, ctrl: false, alt: false, meta: false }, handler: () => { toggle(); flash(state.on ? 'Whammy on' : 'Whammy off'); } });
        window.registerShortcut({ key: 'W', description: 'Whammy: next mode', scope: 'player',
            modifiers: { shift: true, ctrl: false, alt: false, meta: false }, handler: () => cycleMode(1) });
        window.registerShortcut({ key: 'KeyW', description: 'Whammy: pin / unpin the current mode to this section', scope: 'player',
            modifiers: { ctrl: true, shift: true, alt: false, meta: false }, handler: togglePin });
        return true;
    }
    if (!registerKeys()) {
        let tries = 0;
        const t = setInterval(() => { if (registerKeys() || ++tries > 20) clearInterval(t); }, 500);
    }

    // ── Wiring ──────────────────────────────────────────────────────────────
    window.__whammy = {
        state, set, toggle, cycleMode, apply, onMidi, togglePin,
        get pitchTones() { return pitchTones; }, get autoParams() { return autoParams; },
        get autoEngaged() { return autoEngaged; }, reloadSong: loadSongPitch,
        _helpers: { MODES, WINDOWS, toneAt, sectionAt, pitchFromName, autoParamsFor, engineParams, matchMidi },
    };
    const bus = window.feedBack || window.slopsmith;
    if (bus && bus.on) {
        bus.on('song:loaded', () => { ensure(); loadSongPitch(); });
        bus.on('song:ready', () => { loadSongPitch(); });
        bus.on('song:stop', songStopped);
        bus.on('song:ended', songStopped);
    }
    if (state.pedal || state.sw) initMidi();
    setInterval(ensure, 1500);
    setInterval(poll, 2000);
    setInterval(() => autoTick(false), 50);
    ensure();
    apply(true);
    poll();
})();
