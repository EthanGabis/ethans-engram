// app.js: view state, the memory window, and the replay loop.
// Each question plays a recorded run from recordings/*.json: the events the agent produced, in
// order, on a faster clock. Nothing here calls a model.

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
  busy: false,
  transitioning: false,   // during the move from the gallery to a conversation; other picks are ignored
  dashboards: [],   // { title, html }
  active: -1,
};

// ── Replay ──
// Long runs are compressed to REPLAY_MS. Short runs play at their original speed.
const REPLAY_MS = 24_000;
let skipping = null;   // ends the current wait when the visitor skips ahead
let current = null;    // the run on screen: { cancelled, stop }

// Leaving a conversation ends its replay. If not, the old run writes its answer into the next
// character's thread.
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

// ── Boot ──

const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

const fluid = startFluidBackground($('#fluid-root'));

// ── Motion helpers ──

// Moves the background at a point on the screen.
function splatAt(clientX, clientY, hex, dx, dy) {
  fluid?.splat(clientX / window.innerWidth, clientY / window.innerHeight, hex, dx, dy);
}

// Fades the glass of a panel together with its text. glass-frames.js reads the computed opacity
// only for nodes with `data-fade`, so the attribute must come off again. A timer does that:
// `animationend` does not fire when the element gets display:none during the animation.
function fadeGlass(node, ms = 600) {
  node.setAttribute('data-fade', '');
  clearTimeout(node._fadeT);
  node._fadeT = setTimeout(() => node.removeAttribute('data-fade'), ms);
}

// Plays a CSS animation again on an element that is already in the document.
function replay(node, cls) {
  node.classList.remove(cls);
  void node.offsetWidth;                 // forces a reflow, so the animation restarts
  node.classList.add(cls);
}


// Half of the palette is the character's accent colour. The simulation takes only hue and
// saturation from each entry, so the brightness stays the same. Dye that is already there keeps its
// colour and fades out.
const paletteFor = (c) =>
  [c.accent, c.accent, c.accent, '#B8A9FF', '#7DD3E8', '#E8F0FF'];

// The glass draws the background at its live opacity, so what it refracts matches what is on the
// screen.
function fluidLayers() {
  return [...document.querySelectorAll('#fluid-root > div')].map((L) => ({
    canvas: L.querySelector('canvas'),
    opacity: parseFloat(getComputedStyle(L).opacity) || 0,
  })).filter((x) => x.canvas);
}
const glass = startGlassFrames($('#glass-layer'), fluidLayers);

// ── Smooth scroll ──
// A fast trackpad scroll smears the glass. Wheel input is replayed as a slower glide with a speed
// limit. Touch, keyboard, scrollbar and scripted scrolls stay native, and so does ctrl+wheel zoom.
function smoothScroll(sel) {
  const elx = $(sel);
  if (!elx || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const INPUT_SCALE = 0.6;   // scales the wheel distance
  const GLIDE = 8;           // approach rate per second
  const MAX_SPEED = 2400;    // px/s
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

fadeGlass($('.header'), 700);   // the glass of the header fades in with its text
renderGallery();
wireHeader();
wireReplay();

// ── Gallery ──

function renderGallery() {
  const grid = $('#grid');
  grid.innerHTML = '';
  let lastHoverSplat = 0;
  CHARACTERS.forEach((c, i) => {
    const card = el('button', 'card g2');
    card.setAttribute('data-glass', '');
    card.setAttribute('data-tilt', '');       // glass-frames.js tilts this card under the cursor
    card.dataset.charId = c.id;              // toGallery puts the focus back on this card
    card.dataset.enterDelay = `${Math.min(i, 9) * 55}ms`;
    card.style.animationDelay = card.dataset.enterDelay;
    fadeGlass(card, 900);                    // the glass fades in with the text
    card.setAttribute('aria-label', `${c.name}, ${c.role}`);

    // Throttled: a cursor that crosses the grid would start ten splats in half a second.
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

// ── Navigation ──

const FALL_MS = 240;   // how long the cards take to leave

// The cards leave one after the other, starting at the card that was picked.
function enter(c, fromCard) {
  if (state.transitioning) return;
  if (!fromCard || reduced) { enterNow(c); return; }   // from the dropdown, or with reduced motion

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
    enterNow(c);                                 // hides the gallery first,
    grid.classList.remove('leaving');            // so the restored cards do not flash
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
  if (switching && !reduced) replay(av, 'swap-in');

  setAsOf(c.end);
  resetThread();

  fluid?.setPalette(paletteFor(c));
  splatAt(window.innerWidth * 0.5, window.innerHeight * 0.55, c.accent);

}

function toGallery() {
  if (state.transitioning) return;
  cancelRun();
  // An open dashboard closes first. If not, the cards are laid out in a grid column that is still
  // changing its width.
  const pane = $('#pane');
  if (!pane.hidden) {
    state.transitioning = true;
    closePane();
    setTimeout(() => { state.transitioning = false; toGallery(); },
               reduced ? 0 : SPLIT_MS + 40);
    return;
  }
  // The entrance animation of the cards plays again when they become visible, so their glass must
  // fade again too.
  for (const card of document.querySelectorAll('#grid .card')) fadeGlass(card, 900);

  $('#gallery').hidden = false;
  $('#convo').hidden = true;
  $('#pane').hidden = true;
  $('#charctl').hidden = true;
  $('#datectl').hidden = true;
  $('#live-banner').hidden = true;
  $('#main').dataset.split = '0';
  closeDropdown();

  fluid?.setPalette(BASE_PALETTE);
  if (state.char) $(`#grid [data-char-id="${state.char.id}"]`)?.focus({ preventScroll: true });
  state.char = null;
}

function resetThread() {
  const inner = $('#thread-inner');
  inner.innerHTML = '';
  // A new conversation starts at the top, not where the last one was scrolled to. The scroll event
  // also resets the target of the wheel glide.
  $('#thread').scrollTop = 0;
  const c = state.char;

  const opener = el('div', 'opener');

  const intro = el('div', 'intro g2');
  intro.setAttribute('data-glass', '');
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

  fadeGlass(intro, 700);            // the glass fades in with the text

  const chips = el('div', 'chips');
  state.char.recordings.forEach((r, i) => {
    const chip = el('button', 'chip g3', r.question);
    chip.style.animationDelay = `${140 + i * 70}ms`;   // after the identity card
    chip.addEventListener('click', () => ask(r));
    chips.append(chip);
  });

  opener.append(intro, chips);
  inner.append(opener);
  chips.firstElementChild?.focus({ preventScroll: true });   // the card or menu item that had focus is gone
}

// ── Header ──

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

// ── Replay controls ──

function wireReplay() {
  $('#skip').addEventListener('click', () => skipping?.());
}

// ── Thread ──

// Scrolls once per frame. A write to scrollTop forces a layout, and a burst of memory lines would
// do that for each line.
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

// A small Markdown subset for the answers: headings, bold, italic, code, lists and paragraphs. The
// text comes from a model, so the HTML is escaped first. Returns one string per block (a list is
// one block). While text is only added, finished blocks stay the same, so the caller replaces only
// the last one.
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

// SVG chevrons, because text glyphs sit on the baseline of the font and do not centre.
const CHEV = {
  right: '<svg width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M4.5 2.5 8 6l-3.5 3.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  left: '<svg width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M7.5 2.5 4 6l3.5 3.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  down: '<svg width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M2.5 4.5 6 8l3.5-3.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};

// ── The memory window ──
// The window has a fixed height, so it does not push the thread. Lines wrap in full, and the column
// rolls up at reading speed.

const FLOW_SPEED = 28;   // px/s; up to three times faster when it is behind

function createFlow() {
  const flow = el('div', 'flow g2');
  flow.setAttribute('data-glass', '');
  // Starts as a slim status bar. The window opens at the first use of engram.
  flow.dataset.state = 'init';
  flow.dataset.frozen = '0';

  fadeGlass(flow, 700);                       // the glass fades in with the text

  const head = el('div', 'flow-head');
  const caret = el('span', 'flow-caret');
  caret.innerHTML = CHEV.right;
  const cmd = el('div', 'flow-cmd', 'engram');
  // Shows the time, the memory tokens and the cost so far.
  const meter = el('span', 'flow-meter');
  head.append(caret, cmd, meter);

  const body = el('div', 'flow-body');
  const lines = el('div', 'flow-lines');
  // The second copy of the lines, for the loop in roll(). It stays in the DOM while it is empty:
  // .flow-lines sets display:flex, which wins over the `hidden` attribute.
  const ghost = el('div', 'flow-lines flow-ghost');
  body.append(lines, ghost);

  flow.append(head, body);

  let frozen = false;
  let pulseTimer = null;
  let offset = 0;
  let raf = 0;
  let last = 0;
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // How far the column must move so that the newest line is at the bottom edge.
  const targetOffset = () => Math.max(0, lines.scrollHeight - body.clientHeight + 6);

  // While the model thinks, no new lines arrive. The column then repeats: a copy sits directly
  // below it, and the offset goes back by the height of one copy. The copy must be an exact clone,
  // or the seam is visible.
  let looping = false;
  let loopH = 0;

  function enterLoop() {
    const h = lines.scrollHeight;
    if (h <= body.clientHeight) return;    // everything fits; nothing to repeat
    ghost.innerHTML = lines.innerHTML;
    ghost.style.top = `${4 + h}px`;
    loopH = h;
    looping = true;
  }
  function exitLoop() {
    if (!looping) return;
    looping = false;
    ghost.innerHTML = '';                  // empty, so it has no height
  }

  function roll(now) {
    raf = requestAnimationFrame(roll);
    const dt = Math.min(0.1, (now - (last || now)) / 1000);
    last = now;
    if (frozen) return;
    if (looping) {
      offset += FLOW_SPEED * dt;
      if (offset >= loopH) offset -= loopH;               // not visible, because the copy is identical
    } else {
      const target = targetOffset();
      if (reduced) { offset = target; }
      else if (offset < target) {
        // Faster when many lines wait, but not so fast that they blur.
        const speed = FLOW_SPEED * (1 + Math.min(2, (target - offset) / 200));
        offset = Math.min(target, offset + speed * dt);
      } else if (offset > target) {
        // The loop ended with an offset that is larger than the column. Without this, all lines
        // stay above the window and it looks empty.
        offset = target;
      } else if (flow.dataset.state === 'live') {
        enterLoop();                                      // up to date, and the run continues
      }
    }
    lines.style.transform = ghost.style.transform = `translateY(${-offset}px)`;
  }
  raf = requestAnimationFrame(roll);

  const api = {
    node: flow,
    stop() { cancelAnimationFrame(raf); clearTimeout(pulseTimer); },
    command(text) { cmd.textContent = String(text); },
    open() { if (flow.dataset.state === 'init') flow.dataset.state = 'live'; },
    stats(tokens, cost, elapsedMs) {
      const parts = [];
      if (elapsedMs != null) parts.push(fmtElapsed(elapsedMs));
      if (tokens > 0) parts.push(`≈${tokens >= 1000 ? fmtTokens(tokens) : tokens} tokens of memory`);
      if (cost > 0.005) parts.push(`$${cost.toFixed(2)}`);
      if (parts.length) meter.textContent = parts.join(' · ');
    },
    push(text) {
      // New memory ends the loop. The offset is still a valid position in the real column, so the
      // roll continues from there.
      exitLoop();
      const line = el('div', 'flow-line', text);
      // The lines do not pulse at the same time.
      line.style.animationDelay = `0s, ${((lines.children.length % 6) * 0.35).toFixed(2)}s`;
      lines.append(line);
      // Only the newest lines keep the pulse. Each animated line costs work in every frame, also
      // when the mask hides it.
      const kids = lines.children;
      if (kids.length > 14) kids[kids.length - 15].style.animation = 'none';
      if (kids.length > 120) {                           // a limit for the DOM
        // All heights are read before the lines are removed. If the two alternate, each line forces
        // a layout.
        const excess = kids.length - 120;
        let drop = 0;
        for (let i = 0; i < excess; i++) drop += kids[i].offsetHeight + 3;
        for (let i = 0; i < excess; i++) lines.firstElementChild.remove();
        // Not below 0, or the column moves below the window.
        offset = Math.max(0, offset - drop);
      }
      flow.dataset.pulse = '1';                          // a short glow on the edge
      clearTimeout(pulseTimer);
      pulseTimer = setTimeout(() => { flow.dataset.pulse = '0'; }, 400);
    },
    // `count` gives the label at progress t from 0 to 1, so that the numbers count up.
    settle(label, count) {
      cancelAnimationFrame(raf);
      exitLoop();
      offset = targetOffset();                           // the newest lines stay visible
      lines.style.transform = `translateY(${-offset}px)`;
      ghost.style.transform = lines.style.transform;
      flow.dataset.state = 'idle';
      flow.dataset.frozen = '0';
      body.querySelector('.flow-frozen-hint')?.remove();
      for (const a of ['tabindex', 'role', 'aria-label']) body.removeAttribute(a);
      flow.dataset.pulse = '0';
      if (!count || reduced) { cmd.textContent = label; return; }
      const t0 = performance.now();
      // A timer sets the final text, because requestAnimationFrame does not run in a background
      // tab.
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

  // A click pauses the window, so that a line can be read.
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

// ── Dashboards ──

const SPLIT_MS = 540;   // --duration-slow (500 ms) and some time to settle
let paneReadyT = null;

// Opens a dashboard in a tab of its own. A model wrote its HTML and a blob URL has this page's
// origin, so the tab holds a sandboxed frame, as the pane does.
function openInTab({ title, html }) {
  const quoted = (text) => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const page = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${quoted(title)}</title><style>html,body,iframe{margin:0;width:100%;height:100%;border:0;display:block}</style>
<iframe sandbox="allow-scripts" srcdoc="${quoted(html)}"></iframe>`;
  const url = URL.createObjectURL(new Blob([page], { type: 'text/html' }));
  window.open(url, '_blank', 'noopener');
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

// A dashboard as a card in the conversation: on narrow screens, and on wide screens after its pane
// is closed.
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
  // CSS hides this button on narrow screens, which have no side panel.
  const dock = el('button', 'pane-btn msg-dash-dock', 'side panel ⇥');
  dock.addEventListener('click', () => dockDashboards(state.dashboards.indexOf(d)));
  const open = el('button', 'pane-btn', 'open ⤢');
  open.addEventListener('click', () => openInTab(d));
  foot.append(el('span', null, d.title), el('span', 'sep'), dock, open);
  card.append(frame, foot);
  $('#thread-inner').append(card);
  // The suggested questions stay last in the thread. append() moves the existing node.
  const chips = $('#thread-inner .chips-again');
  if (chips) $('#thread-inner').append(chips);
}

// Moves all dashboards from the conversation back into the pane and selects one.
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
  // Narrow screens have no side pane.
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

// Opens the side pane on state.active. The column widens while the dashboard fades in.
function openPane() {
  const pane = $('#pane');
  const wasOpen = !pane.hidden;
  clearTimeout(paneReadyT);
  pane.hidden = false;
  $('#main').dataset.split = '1';
  paintPane();
  if (wasOpen) return;                     // only the content changes

  // The pane needs one frame at opacity 0 for the transition to start. This is a timer because
  // requestAnimationFrame does not run in a background tab.
  pane.classList.remove('ready');
  paneReadyT = setTimeout(() => pane.classList.add('ready'), reduced ? 0 : 20);
}

// The reverse of openPane. The pane leaves the layout when both transitions are finished.
function closePane() {
  const pane = $('#pane');
  if (pane.hidden) return;
  clearTimeout(paneReadyT);
  // The dashboards move into the conversation. `inlined` prevents duplicates.
  for (const d of state.dashboards) inlineDashboard(d);
  scroll();

  pane.classList.remove('ready');
  $('#main').dataset.split = '0';
  if (reduced) { pane.hidden = true; return; }
  paneReadyT = setTimeout(() => { pane.hidden = true; }, SPLIT_MS);
}

function paintPane() {
  const tabs = $('#pane-tabs');
  // The indicator element stays, so that it can slide to the new tab.
  tabs.querySelectorAll('.tab').forEach((t) => t.remove());
  let ind = tabs.querySelector('.tab-ind');
  // Offsets are 0 while the row is hidden, so the first time that it shows also counts as fresh.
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
  tabs.append(ind);                       // append() moves the element
  tabs.hidden = state.dashboards.length < 2;

  const active = tabs.children[state.active];
  if (active) {
    if (fresh) {                          // no slide from x=0 the first time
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

// ── The run ──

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

  // The meter shows the clock and the cost of the original run, not of the replay.
  let runMs = 0;
  let flowStats = { tokens: 0, cost: 0 };
  const paintFlowMeter = () => flow.stats(flowStats.tokens, flowStats.cost, runMs);

  let bubble = null;
  let text = '';          // all text so far
  let segmentEnded = false; // the agent did other work since its last text
  let shown = 0;          // characters on the screen; this stays behind `text`
  let blockCache = [];    // the block strings that are now in the DOM
  let paceRaf = 0;
  let paceT = 0;
  let streamEnded = false;
  let cursor = null;

  let toolCount = 0;
  let lastMemSplat = 0;

  // Only the last block changes while text is added, so only that block is replaced. To build the
  // whole bubble again in each frame is too slow on phones. The cursor goes inside the last block
  // (in a list, the last item), because after a <p> it would start a new line.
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
    // A list marker that is only half there ("4", "-") is a paragraph first and then joins the list
    // above it. The block count drops, so the extra paragraph must go.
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
    // At most about 30 paints per second, also on a 120 Hz screen. dt includes the skipped frames,
    // so the typing speed stays the same.
    if (backlog > 0 && now - paceT < 30) {
      paceRaf = requestAnimationFrame(paceStep);
      return;
    }
    const dt = Math.min(0.05, (now - (paceT || now)) / 1000) || 0.016;
    paceT = now;
    if (backlog > 0) {
      // Shows the waiting text in about a third of a second, and at least 60 characters per second.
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
    bubble?.classList.remove('streaming');   // removes the fade at the end of the text
  }

  ticket.stop = () => flow.stop();

  const emit = (ev) => {
    runMs = ev.t;
    if (ev.type !== 'token') segmentEnded = true;
    switch (ev.type) {
      case 'tool':
        flow.open();                       // the window opens at the first use of engram
        flow.command(ev.command);
        toolCount++;
        scroll();
        break;
      case 'memory': {
        flow.push(ev.text);
        // Each memory line moves the background behind the window, but at most once in 400 ms.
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
        flowStats = { tokens: ev.tokens ?? 0, cost: ev.cost ?? 0 };
        paintFlowMeter();
        break;
      case 'reading-done': {
        // The label leaves out what is zero. `t` goes from 0 to 1 while the numbers count up.
        const count = (t) => {
          const n = (v) => Math.round(v * t);
          const parts = [];
          if (ev.days > 0) parts.push(`read ${n(ev.days)} day${ev.days === 1 ? '' : 's'}`);
          if (ev.searches > 0) {
            parts.push(`${n(ev.searches)} search${ev.searches === 1 ? '' : 'es'}`);
          }
          let label = parts.length ? parts.join(' · ')
            : `${n(toolCount)} memory read${toolCount === 1 ? '' : 's'}`;
          // Memory tokens are characters / 4, as on the cards. The label leaves them out when the
          // meter already shows them.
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
          bubble = el('div', 'msg-agent g2 streaming');   // adds the fade at the end of the text
          cursor = el('span', 'cursor');
          bubble.append(el('span'), cursor);
          inner.append(bubble);
        }
        if (segmentEnded && text && !/\n\s*$/.test(text) && !ev.text.startsWith('\n')) text += '\n\n';
        segmentEnded = false;
        text += ev.text;
        // Text arrives in bursts. The pacer shows it at a steady rate, so that half sentences do
        // not jump in. With reduced motion it appears at once.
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
        paintFlowMeter();                 // the final time and cost
        // A run that did not read memory needs no window.
        if (flow.node.dataset.state === 'init') { flow.stop(); flow.node.remove(); }
        // The pacer shows the remaining characters and then calls endStream(). The timer is for
        // background tabs, where requestAnimationFrame does not run.
        streamEnded = true;
        if (!paceRaf || reduced) endStream();
        else setTimeout(() => { if (ticket.cancelled) return; if (shown < text.length) { shown = text.length; paintStream(); } endStream(); }, 1600);
        state.busy = false;
        current = null;
        {
          const chips = el('div', 'chips chips-again');
          state.char.recordings.filter((r) => r !== recording).forEach((r, i) => {
            const chip = el('button', 'chip g3', r.question);
            chip.style.animationDelay = `${120 + i * 80}ms`;
            chip.addEventListener('click', () => ask(r));
            chips.append(chip);
          });
          if (chips.children.length) inner.append(chips);
          const a = document.activeElement;   // "skip" is about to be hidden; keep the focus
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

// ── Embedding ──
// ethangabis.com shows this demo inside a painted computer. It starts with ?bare=1 (only the
// background) and calls reveal() when the visitor goes through the screen.
window.__demo = {
  reveal() {
    const app = $('#app');
    app.style.opacity = '0';
    document.documentElement.classList.remove('bare');
    // Applies opacity 0 first. This is not requestAnimationFrame, which a hidden tab does not run.
    void app.offsetWidth;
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
