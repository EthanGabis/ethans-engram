// app.js — view state, the data-flow window, and the replay loop.
// Each question plays a recorded run from recordings/*.json: the events the agent
// produced, in order, on a faster clock. Nothing here calls a model.

import { CHARACTERS, initials, fmtDate, fmtSpan, fmtTokens } from './characters.js';
import { startFluidBackground, BASE_PALETTE } from './fluid-background.js';
import { startGlassFrames } from './glass-frames.js';

const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

const state = {
  char: null,
  asOf: null,
  busy: false,
  transitioning: false,   // mid gallery→conversation flight; ignore further picks
  dashboards: [],   // { title, html }
  active: -1,
};

// ── Replay ──────────────────────────────────────────────────────────────────
// Long runs are compressed to REPLAY_MS; short runs play at their original speed.
const REPLAY_MS = 24_000;
let skipping = null;   // resolves the current wait when the visitor skips ahead
let current = null;    // the run on screen: { cancelled, stop }

// Leaving a conversation mid-replay ends that replay. Without this the old run keeps
// writing its answer into the next character's thread.
function cancelRun() {
  if (current) { current.cancelled = true; current.stop?.(); current = null; }
  skipping?.();
  skipping = null;
  state.busy = false;
  $('#skip').hidden = true;
  $('#replay-label').textContent = 'Choose a recorded question.';
}

const fmtElapsed = (ms) => {
  const s = Math.round(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s` : `${s}s`;
};

async function playRecording(recording, emit, ticket) {
  const res = await fetch(`recordings/${recording.file}`);
  if (!res.ok) throw new Error(`recording not found (${res.status})`);
  const run = await res.json();
  if (ticket.cancelled) return;
  const speed = Math.max(1, run.durationMs / REPLAY_MS);
  $('#replay-label').textContent =
    `Recorded ${fmtDate(run.recorded)}. The run took ${fmtElapsed(run.durationMs)}` +
    (speed > 1.05 ? `, replayed ${speed.toFixed(speed < 10 ? 1 : 0)}× faster.` : '.');
  $('#skip').hidden = false;
  if (document.activeElement === document.body) $('#skip').focus({ preventScroll: true });

  let skipped = false;
  const skip = new Promise((r) => { skipping = () => { skipped = true; r(); }; });
  const t0 = performance.now();
  for (const ev of run.events) {
    const wait = ev.t / speed - (performance.now() - t0);
    if (!skipped && wait > 4) await Promise.race([new Promise((r) => setTimeout(r, wait)), skip]);
    if (ticket.cancelled) return;
    emit(ev);
  }
  $('#skip').hidden = true;
}

// ── Boot ────────────────────────────────────────────────────────────────────

const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

const fluid = startFluidBackground($('#fluid-root'));

// ── Motion helpers ──────────────────────────────────────────────────────────

// Disturb the background at a point on screen. The fluid is the one surface on this page
// that can react to the user without touching the DOM, the layout, or the glass shader —
// which makes it the cheapest delight on the page and the only one that scales.
function splatAt(clientX, clientY, hex, dx, dy) {
  fluid?.splat(clientX / window.innerWidth, clientY / window.innerHeight, hex, dx, dy);
}

// Let a SHADER-GLASS panel's refraction fade with its DOM. glass-frames.js only pays for
// getComputedStyle on nodes carrying `data-fade`, so it must come back off — and a timer,
// not `animationend`, because an element that gets display:none'd mid-animation (which is
// exactly what the gallery does on the way out) never fires the event and would leave the
// node billing a style resolve every frame forever.
function fadeGlass(node, ms = 600) {
  node.setAttribute('data-fade', '');
  clearTimeout(node._fadeT);
  node._fadeT = setTimeout(() => node.removeAttribute('data-fade'), ms);
}

// Replay a CSS animation on an element that is already in the document.
function replay(node, cls) {
  node.classList.remove(cls);
  void node.offsetWidth;                 // force reflow so the animation restarts
  node.classList.add(cls);
}

// NO FLYING AVATARS. Every card → identity-card and card → header-pill flight is gone
//: a mark travelling across the screen on every pick reads as decoration,
// not as continuity. The grid still falls away staggered from the card you clicked — that
// part is motion the navigation actually needs.

// A line crosses the conversation when the as-of date moves. Fixed-position and gone in
// under a second, so it costs one composited element and nothing else.
function horizonSweep() {
  if (reduced) return;
  const t = $('#thread');
  if (!t || $('#convo').hidden) return;
  const r = t.getBoundingClientRect();
  const line = el('div', 'horizon');
  line.style.left = `${r.left + 24}px`;
  line.style.width = `${Math.max(0, r.width - 48)}px`;
  line.style.top = `${r.top + r.height * 0.42}px`;
  document.body.append(line);
  setTimeout(() => line.remove(), 900);
}

// Half the palette becomes the character's accent hue: generateColor only takes each
// entry's H and S, so this tints new splats without touching brightness. Existing dye
// keeps its colour and washes out over the next crossfades — that turn IS the effect.
const paletteFor = (c) =>
  [c.accent, c.accent, c.accent, '#B8A9FF', '#7DD3E8', '#E8F0FF'];

// The fluid crossfades between layers; the glass composites them exactly as the DOM does —
// every layer at its live opacity — so what refracts always matches what's on screen.
function fluidLayers() {
  return [...document.querySelectorAll('#fluid-root > div')].map((L) => ({
    canvas: L.querySelector('canvas'),
    opacity: parseFloat(getComputedStyle(L).opacity) || 0,
  })).filter((x) => x.canvas);
}
const glass = startGlassFrames($('#glass-layer'), fluidLayers);
// ── Smooth scroll ───────────────────────────────────────────────────────────
// Raw trackpad flings scroll fast enough to smear the glass. Wheel input is
// intercepted and replayed as an exponential glide: slower (INPUT_SCALE), speed-capped,
// frame-rate independent — the panes stay readable mid-scroll. Touch stays native
// (mobile is glued and fine); scrollbar drags, keyboard, and programmatic jumps
// (scroll-to-bottom on new messages) are adopted, never fought; ctrl+wheel pinch-zoom
// passes through; reduced-motion users keep native scroll.
function smoothScroll(sel) {
  const elx = $(sel);
  if (!elx || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const INPUT_SCALE = 0.6;   // fling distance multiplier — the "slower"
  const GLIDE = 8;           // approach rate /s — the "smooth" (τ ≈ 125ms)
  const MAX_SPEED = 2400;    // px/s ceiling even on hard flings
  let target = elx.scrollTop, written = -1, raf = 0, last = 0;

  const clampT = () => {
    target = Math.max(0, Math.min(target, elx.scrollHeight - elx.clientHeight));
  };
  function step(now) {
    raf = 0;
    const dt = Math.min((now - last) / 1000, 0.05);
    last = now;
    clampT();
    const cur = elx.scrollTop;
    let d = (target - cur) * (1 - Math.exp(-GLIDE * dt));
    const cap = MAX_SPEED * dt;
    if (d > cap) d = cap; else if (d < -cap) d = -cap;
    const next = Math.abs(target - cur) < 0.5 ? target : cur + d;
    if (next !== cur) { written = next; elx.scrollTop = next; }
    if (Math.abs(elx.scrollTop - target) > 0.5) raf = requestAnimationFrame(step);
  }
  elx.addEventListener('wheel', (e) => {
    if (e.ctrlKey) return;                       // pinch-zoom gesture
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? elx.clientHeight : 1;
    target += e.deltaY * unit * INPUT_SCALE;
    clampT();
    if (!raf) { last = performance.now(); raf = requestAnimationFrame(step); }
  }, { passive: false });
  elx.addEventListener('scroll', () => {
    if (Math.abs(elx.scrollTop - written) > 1) target = elx.scrollTop;
  });
}
smoothScroll('.gallery');
smoothScroll('#thread');

fadeGlass($('.header'), 700);   // the header's PANE fades in with it, not after it
renderGallery();
wireHeader();
wireReplay();

// ── Gallery ─────────────────────────────────────────────────────────────────

function renderGallery() {
  const grid = $('#grid');
  grid.innerHTML = '';
  let lastHoverSplat = 0;
  CHARACTERS.forEach((c, i) => {
    const card = el('button', 'card g2');
    card.setAttribute('data-glass', '');
    card.setAttribute('data-tilt', '');       // glass-frames leans this slab under the cursor
    card.dataset.charId = c.id;              // toGallery flies the mark back to this card
    card.dataset.enterDelay = `${Math.min(i, 9) * 55}ms`;
    card.style.animationDelay = card.dataset.enterDelay;
    fadeGlass(card, 900);                    // the slab dissolves in with the text
    card.setAttribute('aria-label', `${c.name}, ${c.role}`);

    // The background stains with whoever you're reading about. Throttled, because a
    // cursor crossing the grid would otherwise fire ten splats in half a second.
    card.addEventListener('pointerenter', (e) => {
      const now = performance.now();
      if (now - lastHoverSplat < 200) return;
      lastHoverSplat = now;
      const drift = () => (Math.random() - 0.5) * 180;
      splatAt(e.clientX, e.clientY, c.accent, drift(), drift());
    });

    const head = el('div', 'card-head');
    const av = el('div', 'avatar', initials(c.name));
    av.style.background = `linear-gradient(135deg, ${c.accent}, ${c.accent}99)`;
    const names = el('div');
    names.append(el('div', 'card-name', c.name), el('div', 'card-role', c.role));
    head.append(av, names);

    const meta = el('div', 'card-meta');
    meta.append(
      el('span', null, `${c.events.toLocaleString()} events`),
      el('span', null, `≈${fmtTokens(c.rawTokens)} raw tokens`),
      el('span', null, fmtSpan(c)),
    );

    card.append(head, el('p', 'card-blurb', c.blurb), meta);
    card.addEventListener('click', () => enter(c, card));
    grid.append(card);
  });
}

// ── Navigation ──────────────────────────────────────────────────────────────

const FALL_MS = 240;   // how long the grid takes to get out of the way

// Picking a life used to be a hard `hidden` swap — the single biggest dead moment on the
// page. Now the grid falls away staggered outward from the card you clicked, and that
// character's mark flies out of the card into the identity card and the header pill, so
// the person visibly comes with you instead of the page cutting to a different screen.
function enter(c, fromCard) {
  if (state.transitioning) return;
  if (!fromCard || reduced) { enterNow(c); return; }   // dropdown switch, or reduced motion

  state.transitioning = true;
  const grid = $('#grid');
  const cards = [...grid.children];
  const pickedAt = cards.indexOf(fromCard);
  cards.forEach((card, i) => {
    card.classList.toggle('picked', card === fromCard);
    card.style.animationDelay = `${Math.min(Math.abs(i - pickedAt), 6) * 26}ms`;
    fadeGlass(card, FALL_MS + 260);
  });
  grid.classList.add('leaving');
  $('#gallery').classList.add('leaving');

  setTimeout(() => {
    enterNow(c);                                 // hides the gallery first…
    grid.classList.remove('leaving');            // …so restoring the cards never flashes
    $('#gallery').classList.remove('leaving');
    cards.forEach((card) => {
      card.classList.remove('picked');
      card.style.animationDelay = card.dataset.enterDelay;
    });
    state.transitioning = false;
  }, FALL_MS);
}

function enterNow(c) {
  cancelRun();
  const switching = !$('#charctl').hidden;       // already inside a conversation
  state.char = c;
  state.asOf = c.end;
  state.dashboards = [];
  state.active = -1;

  $('#gallery').hidden = true;
  $('#convo').hidden = false;
  $('#charctl').hidden = false;
  $('#datectl').hidden = false;
  $('#live-banner').hidden = false;
  clearTimeout(paneReadyT);
  $('#pane').hidden = true;
  $('#pane').classList.remove('ready', 'closing');
  $('#main').dataset.split = '0';

  const av = $('#charctl-avatar');
  av.textContent = initials(c.name);
  av.style.background = `linear-gradient(135deg, ${c.accent}, ${c.accent}99)`;
  $('#charctl-name').textContent = c.name;
  // Switching from the dropdown has no card to fly from, so the pill cross-dissolves.
  if (switching && !reduced) replay(av, 'swap-in');

  setAsOf(c.end);
  resetThread();

  // Ten lives, ten atmospheres: the background turns toward this character's accent.
  fluid?.setPalette(paletteFor(c));
  splatAt(window.innerWidth * 0.5, window.innerHeight * 0.55, c.accent);

}

function toGallery() {
  if (state.transitioning) return;
  cancelRun();
  // An open dashboard closes FIRST, then the gallery enters. Skipping straight
  // to the gallery dropped the cards into a grid track still animating shut — they laid
  // out narrow and slid in from the side as the column widened under them. closePane()
  // runs its normal fade-and-collapse; the gallery swap waits out the split.
  const pane = $('#pane');
  if (!pane.hidden) {
    state.transitioning = true;
    closePane();
    setTimeout(() => { state.transitioning = false; toGallery(); },
               reduced ? 0 : SPLIT_MS + 40);
    return;
  }
  // Un-hiding regenerates the cards' boxes, so their entrance animation REPLAYS. Re-arm
  // data-fade or the panes sit at full strength while the text fades in underneath them —
  // the same pane-pops-before-its-card seam the alpha uniform exists to remove.
  for (const card of document.querySelectorAll('#grid .card')) fadeGlass(card, 900);

  $('#gallery').hidden = false;
  $('#convo').hidden = true;
  $('#pane').hidden = true;
  $('#charctl').hidden = true;
  $('#datectl').hidden = true;
  $('#live-banner').hidden = true;
  $('#main').dataset.split = '0';
  closeDropdown();

  fluid?.setPalette(BASE_PALETTE);               // back to the neutral atmosphere
  if (state.char) $(`#grid [data-char-id="${state.char.id}"]`)?.focus({ preventScroll: true });
  state.char = null;
}

function resetThread() {
  const inner = $('#thread-inner');
  inner.innerHTML = '';
  // A long chat leaves the scroller deep; without this, switching character opened the
  // NEW conversation wherever the OLD one was scrolled to — blank space, intro somewhere
  // above. The scroll event this fires also re-syncs the wheel glide's
  // target, so desktop doesn't glide back up to the stale position.
  $('#thread').scrollTop = 0;
  const c = state.char;

  const opener = el('div', 'opener');

  // Who this is — the full identity, not just a name to ask at.
  const intro = el('div', 'intro g2');
  intro.setAttribute('data-glass', '');
  // Same lean as the gallery cards. It chugged when Opus first added it, but the cost it
  // was fighting (fullscreen SDF passes + crossfade churn) is gone since the scissored
  // draws — the tilt redraw now only shades the intro's own pixels.
  intro.setAttribute('data-tilt', '');
  const head = el('div', 'card-head');
  const av = el('div', 'avatar avatar-lg', initials(c.name));
  av.style.background = `linear-gradient(135deg, ${c.accent}, ${c.accent}99)`;
  const names = el('div');
  names.append(el('div', 'intro-name', c.name), el('div', 'card-role', c.role));
  head.append(av, names);
  const meta = el('div', 'card-meta');
  meta.append(
    el('span', null, `${c.events.toLocaleString()} events in memory`),
    el('span', null, `≈${fmtTokens(c.rawTokens)} tokens of raw data`),
    el('span', null, fmtSpan(c)),
    el('span', null, 'narrated by Engram'),
  );
  intro.append(head, el('p', 'card-blurb', c.blurb), meta);

  fadeGlass(intro, 700);            // the identity card's PANE arrives with its text

  const chips = el('div', 'chips');
  state.char.recordings.forEach((r, i) => {
    const chip = el('button', 'chip g3', r.question);
    chip.style.animationDelay = `${140 + i * 70}ms`;   // land after the identity card
    chip.addEventListener('click', () => ask(r));
    chips.append(chip);
  });

  opener.append(intro, chips);
  inner.append(opener);
  chips.firstElementChild?.focus({ preventScroll: true });   // the card or menu item that had focus is gone
}

// ── Header ──────────────────────────────────────────────────────────────────

function wireHeader() {
  $('#brand').addEventListener('click', toGallery);

  const dd = $('#dropdown');

  $('#charctl').addEventListener('click', (e) => {
    e.stopPropagation();
    dd.hidden ? openDropdown() : closeDropdown();
  });
  document.addEventListener('click', (e) => {
    if (!dd.hidden && !dd.contains(e.target)) closeDropdown();
  });
  document.addEventListener('keydown', (e) => {
    if (dd.hidden) return;
    if (e.key === 'Escape') { closeDropdown(); $('#charctl').focus(); return; }
    if (e.key === 'Tab') { closeDropdown(); return; }
    const items = [...dd.children];
    const at = items.indexOf(document.activeElement);
    const to = { ArrowDown: at + 1, ArrowUp: at < 0 ? -1 : at - 1, Home: 0, End: -1 }[e.key];
    if (to == null) return;
    e.preventDefault();
    items[(to + items.length) % items.length].focus();
  });
}

function closeDropdown() {
  $('#dropdown').hidden = true;
  $('#charctl').setAttribute('aria-expanded', 'false');
}

function setAsOf(isoDate) {
  state.asOf = isoDate;
  const label = $('#date-label');
  const next = fmtDate(isoDate);
  const changed = label.textContent !== next;
  label.textContent = next;
  if (changed && !reduced) replay(label, 'swap-in');
}

function openDropdown() {
  const dd = $('#dropdown');
  dd.innerHTML = '';
  CHARACTERS.forEach((c, i) => {
    const item = el('button', 'dd-item');
    item.style.animationDelay = `${i * 22}ms`;
    item.setAttribute('role', 'menuitemradio');
    item.setAttribute('aria-checked', String(c.id === state.char?.id));
    item.tabIndex = -1;
    const av = el('div', 'avatar', initials(c.name));
    av.style.background = `linear-gradient(135deg, ${c.accent}, ${c.accent}99)`;
    const box = el('div');
    box.append(el('div', 'dd-name', c.name), el('div', 'dd-role', c.role));
    item.append(av, box);
    item.addEventListener('click', () => {
      closeDropdown();
      if (c.id !== state.char?.id) enter(c); else $('#charctl').focus();
    });
    dd.append(item);
  });
  dd.hidden = false;
  $('#charctl').setAttribute('aria-expanded', 'true');
  (dd.querySelector('[aria-checked="true"]') ?? dd.firstElementChild).focus();
}

// ── Composer ────────────────────────────────────────────────────────────────

function wireReplay() {
  $('#skip').addEventListener('click', () => skipping?.());
}

// ── Thread rendering ────────────────────────────────────────────────────────

// rAF-coalesced: setting scrollTop forces layout, and memory bursts used to call this
// per LINE — forty forced layouts in one task, the stall felt "from the moment the
// sliding-text window arrives". One write per painted frame is visually identical.
let scrollQueued = false;
function scroll() {
  if (scrollQueued) return;
  scrollQueued = true;
  requestAnimationFrame(() => {
    scrollQueued = false;
    const t = $('#thread');
    t.scrollTop = t.scrollHeight;
  });
}

// Minimal markdown for agent answers — a huge prose block is unreadable.
// HTML-escapes first (model text is untrusted), then: #### headings, **bold**, *italic*,
// `code`, -/1. lists, paragraphs. Covers what Kimi emits; no parser dependency.
// Returns COMPLETE block strings (a whole list is one entry, built up as items arrive)
// so the streamer can diff block-by-block: under an append-only stream, finished blocks
// never change — only the tail block is ever re-rendered into the DOM.
function renderMdBlocks(src) {
  const esc = String(src)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const inline = (s) => s
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  const blocks = [];
  let list = null;
  const closeList = () => { if (list) { blocks[blocks.length - 1] += `</${list}>`; list = null; } };
  for (const raw of esc.split('\n')) {
    const line = raw.trim();
    if (!line) { closeList(); continue; }
    let m;
    if ((m = line.match(/^#{1,4}\s+(.*)$/))) {
      closeList(); blocks.push(`<h4>${inline(m[1])}</h4>`);
    } else if ((m = line.match(/^[-•*]\s+(.*)$/))) {
      if (list !== 'ul') { closeList(); blocks.push('<ul>'); list = 'ul'; }
      blocks[blocks.length - 1] += `<li>${inline(m[1])}</li>`;
    } else if ((m = line.match(/^\d+[.)]\s+(.*)$/))) {
      if (list !== 'ol') { closeList(); blocks.push('<ol>'); list = 'ol'; }
      blocks[blocks.length - 1] += `<li>${inline(m[1])}</li>`;
    } else {
      closeList(); blocks.push(`<p>${inline(line)}</p>`);
    }
  }
  closeList();
  return blocks;
}

function system(text) {
  $('#thread-inner').append(el('div', 'msg-system', `— ${text} —`));
  scroll();
}

// Inline SVG chevrons — text glyphs (▸ ⌄ ⇤ ‹) sit on the font's baseline and never
// center properly; a stroked path does.
const CHEV = {
  right: '<svg width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M4.5 2.5 8 6l-3.5 3.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  left: '<svg width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M7.5 2.5 4 6l3.5 3.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  down: '<svg width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M2.5 4.5 6 8l3.5-3.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};

// ── The data-flow window (PRD §6) ───────────────────────────────────────────
//
// Fixed height, always — it never grows and never pushes the thread. Inside it the
// text FLOWS: lines wrap in full (never truncated — showing the data is the window's
// whole job) and the column rolls upward at reading speed, so everything that comes
// back from memory passes through the porthole. The mask dissolves both edges; the
// body breathes while data is arriving.

const FLOW_SPEED = 28;   // px/s the column rolls; catch-up runs ×3 on bursts

function createFlow() {
  const flow = el('div', 'flow g2');
  flow.setAttribute('data-glass', '');
  // Born as a slim status bar. The porthole opens only when engram is actually used.
  flow.dataset.state = 'init';
  flow.dataset.frozen = '0';

  fadeGlass(flow, 700);                       // the window's PANE fades in with it

  const head = el('div', 'flow-head');
  const caret = el('span', 'flow-caret');
  caret.innerHTML = CHEV.right;
  const cmd = el('div', 'flow-cmd', 'engram');
  // The phase word lives in its own span so it can swap on its own axis while the parent
  // .flow-status keeps pulsing — two elements so the two animations don't fight over
  // `opacity`.
  const status = el('div', 'flow-status');
  const phaseSpan = el('span', 'flow-phase', 'initializing');
  status.append(phaseSpan);
  // No expand/collapse chevron — reopening a settled trace showed an empty porthole
  // ("leads to nowhere"). The bar settles once and stays settled.
  // No phase word in the head — the command line + the flowing trace carry the
  // story; `status` stays detached so phase() calls remain harmless no-ops on screen.
  // The meter chip: live ≈tokens-of-memory count, ticking as stats events arrive.
  const meter = el('span', 'flow-meter');
  head.append(caret, cmd, meter);

  const body = el('div', 'flow-body');
  const lines = el('div', 'flow-lines');
  // The loop's second copy. Empty (and therefore zero-height) unless the column has run
  // out of new memory and started cycling — see roll(). Kept in the DOM rather than
  // toggled with [hidden], because .flow-lines sets display:flex and that beats the
  // hidden attribute's UA display:none.
  const ghost = el('div', 'flow-lines flow-ghost');
  body.append(lines, ghost);

  flow.append(head, body);

  let frozen = false;
  let pulseTimer = null;
  let offset = 0;
  let raf = 0;
  let last = 0;
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // How far the column must travel so the newest line sits at the bottom edge.
  const targetOffset = () => Math.max(0, lines.scrollHeight - body.clientHeight + 6);

  // THE LOOP. Reaching the last line used to park the column there for the whole of the
  // model's thinking time — a dead window with a half-read line frozen in it. Instead the
  // trace cycles: a copy of the column is parked directly underneath, so rolling past the
  // end runs straight into the same text again and the offset wraps by exactly one copy's
  // height. The seam lands mid-porthole, so the copy has to be a real clone (same inline
  // pulse delays, same CSS animations) — anything cheaper reads as a jump.
  let looping = false;
  let loopH = 0;

  function enterLoop() {
    const h = lines.scrollHeight;
    if (h <= body.clientHeight) return;    // less than a windowful; nothing to cycle
    ghost.innerHTML = lines.innerHTML;
    ghost.style.top = `${4 + h}px`;
    loopH = h;
    looping = true;
  }
  function exitLoop() {
    if (!looping) return;
    looping = false;
    ghost.innerHTML = '';                  // empty ⇒ zero height ⇒ invisible
  }

  function roll(now) {
    raf = requestAnimationFrame(roll);
    const dt = Math.min(0.1, (now - (last || now)) / 1000);
    last = now;
    if (frozen) return;
    if (looping) {
      offset += FLOW_SPEED * dt;
      if (offset >= loopH) offset -= loopH;               // seamless: the copy is identical
    } else {
      const target = targetOffset();
      if (reduced) { offset = target; }                   // no motion: snap
      else if (offset < target) {
        // Catch-up eases in when the backlog is deep, so a burst doesn't blur past.
        const speed = FLOW_SPEED * (1 + Math.min(2, (target - offset) / 200));
        offset = Math.min(target, offset + speed * dt);
      } else if (offset > target) {
        // Stranded above the tail: the loop exited (new tool call) carrying a big offset,
        // and the column is shorter than where it had rolled to — every line sits above
        // the porthole and nothing ever brought it back. THE empty-window bug.
        offset = target;
      } else if (flow.dataset.state === 'live') {
        enterLoop();                                      // caught up, and still running
      }
    }
    lines.style.transform = ghost.style.transform = `translateY(${-offset}px)`;
  }
  raf = requestAnimationFrame(roll);

  const api = {
    node: flow,
    stop() { cancelAnimationFrame(raf); clearTimeout(pulseTimer); },
    // Display-only rename: the backend really runs the `engram` CLI — the window
    // shows the brand. Never send the rewritten string anywhere.
    command(text) { cmd.textContent = String(text); },
    // The phase word: initializing / reading memory / thinking / building the dashboard.
    // The identical-text guard is load-bearing: `phase('reading memory')` fires on EVERY
    // memory event, and re-triggering the swap on each one would strobe the word.
    phase(text) {
      if (phaseSpan.textContent === text) return;
      phaseSpan.textContent = text;
      if (!reduced) replay(phaseSpan, 'swap');
    },
    // First engram use opens the porthole.
    open() { if (flow.dataset.state === 'init') flow.dataset.state = 'live'; },
    // Live ingestion counter: tokens of memory the model has received so far (this number
    // stops small and early while the other pane's keeps climbing).
    stats(tokens, cost, elapsedMs) {
      const parts = [];
      if (elapsedMs != null) parts.push(fmtElapsed(elapsedMs));
      if (tokens > 0) parts.push(`≈${tokens >= 1000 ? fmtTokens(tokens) : tokens} tokens of memory`);
      if (cost > 0.005) parts.push(`$${cost.toFixed(2)}`);
      if (parts.length) meter.textContent = parts.join(' · ');
    },
    push(text) {
      // New memory outranks the loop: drop back to following the tail. `offset` stays
      // wherever the cycle had reached, which is always a valid position in the real
      // column, so the roll just resumes from there and catches up.
      exitLoop();
      const line = el('div', 'flow-line', text);
      // Stagger the pulse so the window shimmers instead of blinking in unison.
      line.style.animationDelay = `0s, ${((lines.children.length % 6) * 0.35).toFixed(2)}s`;
      lines.append(line);
      // Only the youngest lines keep the infinite pulse. A full column of animating
      // opacities bills style/compositor work EVERY frame for lines the mask hides —
      // during a dashboard wait that was hundreds of invisible animations running
      // exactly while Ollama chews the same machine's CPU.
      const kids = lines.children;
      if (kids.length > 14) kids[kids.length - 15].style.animation = 'none';
      if (kids.length > 120) {                           // a cap, not a truncation
        // Batched: ALL height reads first, THEN the removals — interleaving them forced
        // a full reflow per trimmed line, a reflow storm on every big burst.
        const excess = kids.length - 120;
        let drop = 0;
        for (let i = 0; i < excess; i++) drop += kids[i].offsetHeight + 3;
        for (let i = 0; i < excess; i++) lines.firstElementChild.remove();
        // …and trims can never carry the view ABOVE the first line: the uncapped
        // compensation once drove offset to −5700 — the whole column translated BELOW
        // the porthole, a minute of blank window. It always shows what it has.
        offset = Math.max(0, offset - drop);
      }
      flow.dataset.pulse = '1';                          // rim heartbeat on arrival
      clearTimeout(pulseTimer);
      pulseTimer = setTimeout(() => { flow.dataset.pulse = '0'; }, 400);
    },
    // `count` (optional) renders the settled label at a progress t ∈ [0,1], so the tallies
    // count up to what was actually read instead of appearing fully formed. The numbers
    // are real either way — this only animates the last 460ms of arriving at them.
    settle(label, count) {
      cancelAnimationFrame(raf);
      exitLoop();                                        // the run is over; stop cycling
      offset = targetOffset();                           // rest on the tail
      lines.style.transform = `translateY(${-offset}px)`;
      ghost.style.transform = lines.style.transform;
      flow.dataset.state = 'idle';
      flow.dataset.frozen = '0';
      body.querySelector('.flow-frozen-hint')?.remove();
      for (const a of ['tabindex', 'role', 'aria-label']) body.removeAttribute(a);
      flow.dataset.pulse = '0';
      phaseSpan.textContent = '';
      if (!count || reduced) { cmd.textContent = label; return; }
      const t0 = performance.now();
      // The count-up rides rAF for smoothness, but the FINAL text is guaranteed by a
      // timer. rAF does not fire in a backgrounded tab — the same trap that once left
      // the fluid's first layer stuck at opacity 0 forever — and a settled window that
      // never printed what it read would be a broken-looking result, not a missing
      // flourish. Timers still fire (throttled) when hidden, so the label always lands.
      const backstop = setTimeout(() => { cmd.textContent = label; }, 560);
      const tick = (now) => {
        const t = Math.min(1, (now - t0) / 460);
        cmd.textContent = count(t);
        if (t < 1) requestAnimationFrame(tick);
        else clearTimeout(backstop);
      };
      requestAnimationFrame(tick);
    },
  };

  // Click to freeze mid-stream — nobody should have to screenshot to catch a line.
  body.tabIndex = 0;
  body.setAttribute('role', 'button');
  body.setAttribute('aria-label', 'Pause or resume the text from memory');
  body.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); body.click(); }
  });
  body.addEventListener('click', () => {
    if (flow.dataset.state !== 'live') return;
    frozen = !frozen;
    flow.dataset.frozen = frozen ? '1' : '0';
    let hint = body.querySelector('.flow-frozen-hint');
    if (frozen) {
      if (!hint) { hint = el('div', 'flow-frozen-hint', 'frozen — click to resume'); body.append(hint); }
    } else { hint?.remove(); }
  });
  return api;
}

// ── Dashboards ──────────────────────────────────────────────────────────────

const SPLIT_MS = 540;   // --duration-slow (500ms) plus a frame of settle
let paneReadyT = null;

// Opens a dashboard in a tab of its own. A model wrote its HTML and a blob URL has this page's origin, so the tab holds a
// sandboxed frame, as the pane does.
function openInTab({ title, html }) {
  const quoted = (text) => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const page = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${quoted(title)}</title><style>html,body,iframe{margin:0;width:100%;height:100%;border:0;display:block}</style>
<iframe sandbox="allow-scripts" srcdoc="${quoted(html)}"></iframe>`;
  const url = URL.createObjectURL(new Blob([page], { type: 'text/html' }));
  window.open(url, '_blank', 'noopener');
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

// A dashboard as a conversation card — the mobile rendering, and where every desktop
// dashboard lands when its pane is closed (it joins the thread instead of vanishing).
function inlineDashboard(d) {
  if (d.inlined) return;
  d.inlined = true;
  const card = el('div', 'msg-dash g2');
  d.card = card;
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.title = d.title;
  frame.srcdoc = d.html;
  const foot = el('div', 'msg-dash-foot');
  // Back to the side panel. Hidden under 900px, where there is no pane to go back to.
  const dock = el('button', 'pane-btn msg-dash-dock', 'side panel ⇥');
  dock.addEventListener('click', () => dockDashboards(state.dashboards.indexOf(d)));
  const open = el('button', 'pane-btn', 'open ⤢');
  open.addEventListener('click', () => openInTab(d));
  foot.append(el('span', null, d.title), el('span', 'sep'), dock, open);
  card.append(frame, foot);
  $('#thread-inner').append(card);
  // The suggestions are a prompt for what to do NEXT, so they always sit at the bottom of
  // the thread. Appending moves the existing node rather than making a second one.
  const chips = $('#thread-inner .chips-again');
  if (chips) $('#thread-inner').append(chips);
}

// The inverse of closing: every dashboard leaves the conversation and goes back into the
// pane together (they were closed together), with the one you clicked selected.
function dockDashboards(activeIdx) {
  for (const d of state.dashboards) {
    d.card?.remove();
    d.card = null;
    d.inlined = false;
  }
  state.active = Math.max(0, activeIdx);
  openPane();
}

function showDashboard(title, html) {
  // Below 900px there is no side pane — the dashboard renders inline in the thread,
  // full-bleed in a glass card with an open-in-new-tab escape hatch.
  if (window.matchMedia('(max-width: 899px)').matches) {
    inlineDashboard({ title, html });
    scroll();
    return;
  }

  state.dashboards.push({ title, html });
  if (state.dashboards.length > 4) state.dashboards.shift();
  state.active = state.dashboards.length - 1;

  openPane();
}

// Open (or re-open) the side pane on state.active. The column widening and the dashboard
// fading in are the same event, started on the same frame.
function openPane() {
  const pane = $('#pane');
  const wasOpen = !pane.hidden;
  clearTimeout(paneReadyT);
  pane.hidden = false;
  $('#main').dataset.split = '1';
  paintPane();
  if (wasOpen) return;                     // already open: content swap only

  // One frame at opacity 0 so the transition has somewhere to start from. A timer, not
  // rAF — rAF does not fire in a backgrounded tab and the pane would stay invisible.
  pane.classList.remove('ready');
  paneReadyT = setTimeout(() => pane.classList.add('ready'), reduced ? 0 : 20);
}

// Close is the same motion in reverse: dropping `.ready` runs the fade backwards while the
// column collapses alongside it. The pane only leaves layout once both have finished.
function closePane() {
  const pane = $('#pane');
  if (pane.hidden) return;
  clearTimeout(paneReadyT);
  // Closing doesn't discard the documents — they take their place in the conversation
  //. `inlined` guards each against duplicates across open/close cycles.
  for (const d of state.dashboards) inlineDashboard(d);
  scroll();

  pane.classList.remove('ready');
  $('#main').dataset.split = '0';
  if (reduced) { pane.hidden = true; return; }
  paneReadyT = setTimeout(() => { pane.hidden = true; }, SPLIT_MS);
}

function paintPane() {
  const tabs = $('#pane-tabs');
  // Remove the TABS but keep the indicator element alive across repaints — recreating it
  // would restart it at its new position instead of sliding to it.
  tabs.querySelectorAll('.tab').forEach((t) => t.remove());
  let ind = tabs.querySelector('.tab-ind');
  // "Fresh" also covers the row having been HIDDEN until now: offsets read 0 while
  // display:none, so a first-reveal would otherwise slide the fill in from x=0.
  const fresh = !ind || tabs.hidden;
  if (!ind) ind = el('div', 'tab-ind');

  state.dashboards.forEach((d, i) => {
    const t = el('button', 'tab g3', d.title);
    t.style.animationDelay = `${i * 60}ms`;
    t.setAttribute('role', 'tab');
    t.setAttribute('aria-selected', String(i === state.active));
    t.addEventListener('click', () => { state.active = i; paintPane(); });
    tabs.append(t);
  });
  tabs.append(ind);                       // append MOVES it — the element survives
  tabs.hidden = state.dashboards.length < 2;

  const active = tabs.children[state.active];
  if (active) {
    if (fresh) {                          // don't slide in from x=0 on first appearance
      ind.style.transition = 'none';
      setTimeout(() => { ind.style.transition = ''; }, 40);
    }
    ind.style.width = `${active.offsetWidth}px`;
    ind.style.transform = `translateX(${active.offsetLeft}px)`;
  }

  const d = state.dashboards[state.active];
  const frame = $('#pane-iframe');
  frame.setAttribute('title', d.title);
  frame.srcdoc = d.html;
}

$('#pane-close').addEventListener('click', closePane);
$('#pane-expand').addEventListener('click', () => {
  openInTab(state.dashboards[state.active]);
});

// ── The run ─────────────────────────────────────────────────────────────────

async function ask(recording) {
  if (state.busy || !state.char) return;
  const { question } = recording;
  state.busy = true;
  const ticket = current = { cancelled: false };
  if (!reduced) splatAt(window.innerWidth / 2, window.innerHeight * 0.85, state.char.accent, 0, 900);

  const inner = $('#thread-inner');
  inner.querySelector('.opener')?.remove();
  inner.querySelector('.chips-again')?.remove();

  inner.append(el('div', 'msg-user', question));
  scroll();

  const flow = createFlow();
  inner.append(flow.node);
  scroll();

  // The meter shows the ORIGINAL run's clock and cost, not the replay's.
  let runMs = 0;
  let flowStats = { tokens: 0, cost: 0 };
  const paintFlowMeter = () => flow.stats(flowStats.tokens, flowStats.cost, runMs);

  let bubble = null;
  let text = '';          // everything received
  let segmentEnded = false; // the agent did other work since its last text
  let shown = 0;          // characters revealed — display trails arrival on purpose
  let blockCache = [];    // rendered block strings currently in the bubble's DOM
  let paceRaf = 0;
  let paceT = 0;
  let streamEnded = false;
  let cursor = null;

  // Phase inference. The backend doesn't stream model calls, so silence IS the signal:
  // a gap after memory events means a model call is in flight. Early gaps read as
  // "thinking"; once a dashboard-shaped question has gathered real material, the long
  // final gap is the build itself.
  const DASH_Q = /dashboard|chart|graph|visuali[sz]|timeline|breakdown/i.test(question);
  let memoryCount = 0;
  let toolCount = 0;
  let thinkTimer = null;
  let lastMemSplat = 0;
  const armThinking = () => {
    clearTimeout(thinkTimer);
    thinkTimer = setTimeout(() => {
      flow.phase(DASH_Q && memoryCount >= 12 ? 'building the dashboard' : 'thinking');
    }, 1400);
  };

  // INCREMENTAL markdown per paint: under an append-only reveal, finished blocks are
  // immutable — only the tail block ever changes, so only it is re-rendered and swapped;
  // the rest of the bubble's DOM is never touched (full-bubble innerHTML rebuilds were
  // the mobile chat lag). The cursor rides INSIDE the last block, right after the final
  // character (an inline cursor AFTER a block <p> drops to its own line). Lists
  // descend into their last <li>; replacing the tail detaches the cursor, append()
  // re-attaches it.
  function paintStream() {
    if (!bubble) return;
    const host = bubble.firstChild;
    const blocks = renderMdBlocks(text.slice(0, shown));
    for (let i = 0; i < blocks.length; i++) {
      if (i < blockCache.length) {
        if (blockCache[i] !== blocks[i]) host.children[i].outerHTML = blocks[i];
      } else {
        host.insertAdjacentHTML('beforeend', blocks[i]);
      }
    }
    // A half-arrived list marker ("4", "-") is a paragraph for a moment, then joins the
    // list above it. The block count drops, so the leftover paragraph has to go.
    while (host.children.length > blocks.length) host.lastElementChild.remove();
    blockCache = blocks;
    if (!streamClosed) {
      let tail = host.lastElementChild;
      if (tail && (tail.tagName === 'UL' || tail.tagName === 'OL')) {
        tail = tail.lastElementChild || tail;
      }
      (tail || bubble).append(cursor);
    }
    scroll();
  }
  function paceStep(now) {
    paceRaf = 0;
    if (ticket.cancelled) return;
    const backlog = text.length - shown;
    // ≤30fps wall-clock paint gate: a 120Hz phone otherwise rebuilds the bubble 4× as
    // often as a 60Hz desktop for identical-looking typing. dt spans skipped frames, so
    // the chars/sec reveal rate is unchanged.
    if (backlog > 0 && now - paceT < 30) {
      paceRaf = requestAnimationFrame(paceStep);
      return;
    }
    const dt = Math.min(0.05, (now - (paceT || now)) / 1000) || 0.016;
    paceT = now;
    if (backlog > 0) {
      // Drain in ~a third of a second, floor 60 chars/s: fast enough to never fall
      // behind the model, slow enough that words visibly type instead of appearing.
      const rate = Math.max(60, backlog / 0.35);
      shown = Math.min(text.length, shown + Math.max(1, Math.round(rate * dt)));
      paintStream();
    }
    if (shown < text.length || !streamEnded) {
      if (state.busy || shown < text.length) paceRaf = requestAnimationFrame(paceStep);
    } else {
      endStream();
    }
  }
  let streamClosed = false;
  function endStream() {
    if (streamClosed) return;
    streamClosed = true;
    cursor?.remove();
    bubble?.classList.remove('streaming');   // the answer sharpens as it finishes
  }

  ticket.stop = () => { clearTimeout(thinkTimer); flow.stop(); };

  const emit = (ev) => {
    runMs = ev.t;
    if (ev.type !== 'token') segmentEnded = true;
    switch (ev.type) {
      case 'tool':
        flow.open();                       // first engram use — the porthole opens here
        flow.command(ev.command);
        flow.phase('reading memory');
        toolCount++;
        armThinking();
        scroll();
        break;
      case 'memory': {
        flow.push(ev.text);
        flow.phase('reading memory');
        memoryCount++;
        armThinking();
        // Each thing pulled out of memory disturbs the background, at the window it is
        // pouring through. Throttled — a burst can push 20 lines in a second, and the
        // point is a living surface, not a strobe.
        const now = performance.now();
        if (now - lastMemSplat > 400) {
          lastMemSplat = now;
          const r = flow.node.getBoundingClientRect();
          if (r.width) {
            splatAt(r.left + (0.15 + Math.random() * 0.7) * r.width,
                    r.top + r.height * 0.5, state.char.accent,
                    (Math.random() - 0.5) * 240, 260);
          }
        }
        break;
      }
      case 'stats':
        // Live ingestion counter in the flow head — the number that stays SMALL here
        // while the naked pane's climbs. Cost shown too: dollars are the one number
        // comparable across panes (content tokens structurally flatter grep).
        flowStats = { tokens: ev.tokens ?? 0, cost: ev.cost ?? 0 };
        paintFlowMeter();
        break;
      case 'reading-done': {
        clearTimeout(thinkTimer);
        // Compose the settled label from whatever is actually non-zero — "read 0 days"
        // is what a broken tool looks like. Search-only runs say what they did instead.
        // Rendered at a progress t so the tallies count up to what was really read.
        const count = (t) => {
          const n = (v) => Math.round(v * t);
          const parts = [];
          if (ev.days > 0) parts.push(`read ${n(ev.days)} day${ev.days === 1 ? '' : 's'}`);
          if (ev.searches > 0) {
            parts.push(`${n(ev.searches)} search${ev.searches === 1 ? '' : 'es'}`);
          }
          let label = parts.length ? parts.join(' · ')
            : `${n(toolCount)} memory read${toolCount === 1 ? '' : 's'}`;
          // ≈tokens of memory the model actually received (chars/4 — the cards' convention).
          // Skip when the live meter chip already carries the number (opencode harness
          // streams stats) — the same figure twice on one bar reads as clutter.
          // The chip may hold just the elapsed clock (legacy path) — check for the token
          // text specifically, or the label loses its count where the chip has none.
          const chipHasIt = !!flow.node.querySelector('.flow-meter')?.textContent.includes('tokens of memory');
          if (ev.memChars > 0 && !chipHasIt) {
            const tok = (ev.memChars / 4) * t;
            label += ` · ≈${tok >= 1000 ? Math.round(tok / 1000) + 'K' : Math.round(tok)} tokens of memory`;
          }
          return label;
        };
        flow.settle(count(1), count);
        scroll();
        break;
      }
      case 'token':
        if (!bubble) {
          bubble = el('div', 'msg-agent g2 streaming');   // .streaming = the reveal mask
          cursor = el('span', 'cursor');
          bubble.append(el('span'), cursor);
          inner.append(bubble);
        }
        if (segmentEnded && text && !/\n\s*$/.test(text) && !ev.text.startsWith('\n')) text += '\n\n';
        segmentEnded = false;
        text += ev.text;
        // SMOOTH STREAMING = pacing, not animation. Chunks arrive in bursts; painting
        // them directly pops half-sentences in at once. Display trails arrival instead:
        // a rAF pacer drains the backlog at a steady character rate (~a third of a
        // second behind the wire), so the answer TYPES rather than lurches — and it
        // renders at most once per painted frame, which also replaces the old
        // one-render-per-frame queue. reduced-motion paints immediately.
        if (reduced) { shown = text.length; paintStream(); }
        else if (!paceRaf) { paceT = 0; paceRaf = requestAnimationFrame(paceStep); }
        break;
      case 'dashboard':
        showDashboard(ev.title, ev.html);
        break;
      case 'note':
        system(ev.text);
        break;
      case 'done':
        clearTimeout(thinkTimer);
        paintFlowMeter();                 // freeze the clock at the final receipt
        // The window exists only for engram use — a turn that never read memory
        // (greetings, refusals) takes its status bar with it.
        if (flow.node.dataset.state === 'init') { flow.stop(); flow.node.remove(); }
        // The pacer may still owe characters — let it finish the glide, then it calls
        // endStream() itself. A timer backstop covers hidden tabs, where rAF is frozen
        // and the remaining text would otherwise never land.
        streamEnded = true;
        if (!paceRaf || reduced) endStream();
        else setTimeout(() => { if (ticket.cancelled) return; if (shown < text.length) { shown = text.length; paintStream(); } endStream(); }, 1600);
        state.busy = false;
        current = null;
        // Offer the other recordings once the answer settles.
        {
          const chips = el('div', 'chips chips-again');
          state.char.recordings.filter((r) => r !== recording).forEach((r, i) => {
            const chip = el('button', 'chip g3', r.question);
            chip.style.animationDelay = `${120 + i * 80}ms`;
            chip.addEventListener('click', () => ask(r));
            chips.append(chip);
          });
          if (chips.children.length) inner.append(chips);
          const a = document.activeElement;   // "skip" is about to hide; do not drop the focus
          if (a === $('#skip') || a === document.body) {
            (chips.firstElementChild ?? $('#brand')).focus({ preventScroll: true });
          }
        }
        scroll();
        break;
    }
  };

  try {
    await playRecording(recording, emit, ticket);
  } catch (err) {
    if (ticket.cancelled) return;
    $('#skip').hidden = true;
    system(`could not play this recording: ${err.message}`);
    emit({ type: 'done', t: runMs });
  }
}

// ── Embedding ───────────────────────────────────────────────────────────────
// ethangabis.com shows this demo behind the glass of a painted computer. It starts with
// ?bare=1 (only the fluid) and calls reveal() when the visitor goes through the glass.
window.__demo = {
  reveal() {
    const app = $('#app');
    app.style.opacity = '0';
    document.documentElement.classList.remove('bare');
    void app.offsetWidth;               // commit opacity 0 first; a hidden tab never fires rAF
    app.style.transition = 'opacity 400ms ease';
    app.style.opacity = '1';
    toGallery();
  },
  unreveal() {
    const app = $('#app');
    app.style.transition = ''; app.style.opacity = '';
    document.documentElement.classList.add('bare');
    toGallery();
  },
  pause(on) { fluid?.pause(on); glass?.pause(on); },
};
