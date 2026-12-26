// fluid-background.js — vanilla port of liquid-glass-redesign's FluidBackground.tsx.
// Config values carried over verbatim. The original's two-layer crossfade cycle is GONE
// (2026-07-29): it existed only because periodic in-place splats used to enter abruptly,
// and it cost a fresh WebGL context + shader compile every 9s plus two live sims through
// every fade. One persistent sim now runs forever, refreshed by staggered ambient blooms
// through the same eased envelope the hover splash uses.

// The neutral background palette — what the gallery runs on, and what toGallery restores.
export const BASE_PALETTE =
  ['#00CCB1', '#48CAE4', '#7DD3E8', '#B8A9FF', '#D4BBFF', '#E8F0FF'];

const FLUID_CONFIG = {
  simResolution: 256,
  // Was 2048. The canvas sits under a 16-28px blur — dye detail above ~1024 physically
  // cannot reach the screen, and 2048 quadruples the advection work per frame.
  dyeResolution: 1024,
  densityDissipation: 0.25,
  velocityDissipation: 0.005,
  pressure: 0.3,
  pressureIterations: 20,
  curl: 1,
  splatRadius: 0.85,
  splatForce: 8,
  shading: true,
  colorful: false,
  backgroundColor: '#ffffff',
  transparent: false,
  bloom: false,
  sunrays: false,
  brightness: 0.9,
  hover: false,
  colorPalette: BASE_PALETTE,
};

// iOS: animating filter:blur() on a full-viewport fixed layer makes Safari re-rasterize
// it in tiles for the duration. With the crossfade retired this fires once at boot only,
// but on coarse pointers the blur is CONSTANT (16px, the settled value) anyway — one less
// giant-layer re-raster on the platform whose tiler is the flicker suspect.
const COARSE = matchMedia('(pointer: coarse)').matches;
const FADE_MS = 2500;        // reveal fade of the (single) layer at boot
const REFRESH_MS = 5000;     // the spill rhythm
const INITIAL_DELAY_MS = 400; // let WebGL init before seeding + revealing
const SPLAT_RAMP_MS = 650;   // how long a splat() blooms in (hover/enter/dashboard stains)
const AMBIENT_SPLATS = 4;    // splats per spill. 6 was tuned for the 9s cycle; at 5s the
                             // dye decays only ~22%/cycle, so 4 keeps the standing density
                             // faster rhythm, same brightness.
const AMBIENT_RAMP_MS = 2000; // how long the spill's dye pours in — the crossfade window

// Hex → the colour shape `multipleSplats` feeds the sim, at the SAME energy.
// The lib's own splatAtLocation is unusable with a hex: HEXtoRGB returns 0..255 and it
// then multiplies by 10, so a hex splat lands ~283× brighter than an ambient one and
// paints a flat slab. generateColor's real convention is "the palette colour's hue and
// saturation at V = brightness", i.e. rgb ∈ 0..brightness, ×10. Scaling by the max
// component reproduces that without an HSV round-trip.
function splatColor(hex, brightness) {
  const n = parseInt(hex.replace('#', ''), 16);
  const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  const k = (brightness * 10) / (Math.max(...c) || 255);
  return { r: c[0] * k, g: c[1] * k, b: c[2] * k };
}

// ponytail: static-gradient fallback, not a second sim. A white page is the one
// unacceptable failure — everything else about this effect is optional.
function installFallback(root) {
  root.style.background =
    'linear-gradient(120deg,#E8F0FF 0%,#D4BBFF 25%,#B8A9FF 45%,#7DD3E8 70%,#48CAE4 100%)';
  root.style.backgroundSize = '300% 300%';
  root.style.animation = 'mm-gradient-shift 24s ease-in-out infinite';
  root.style.filter = 'blur(28px)';
  root.style.opacity = '0.55';
}

export function startFluidBackground(root) {
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const config = { ...FLUID_CONFIG };

  let destroyed = false, paused = false;
  let FluidClass = null;
  const layers = [];
  let refreshInterval = null;

  async function createLayer(splatDelay) {
    if (destroyed) return null;

    const layerEl = document.createElement('div');
    layerEl.style.cssText =
      'position:absolute;top:0;left:0;width:100%;height:100%;opacity:0;' +
      (COARSE ? 'filter:blur(16px);' : 'filter:blur(28px);');
    root.appendChild(layerEl);

    // Half-resolution render, CSS-scaled back up — quarters per-pixel cost. (Quarter-res
    // was tried and read PIXELATED through the glass, which samples this canvas sharply
    // at alphaBoost 2.5 — half is the floor.)
    const innerEl = document.createElement('div');
    innerEl.style.cssText = 'width:50%;height:50%;transform:scale(2);transform-origin:0 0;';
    layerEl.appendChild(innerEl);

    if (!FluidClass) {
      const mod = await import('./vendor/webgl-fluid-enhanced.js');
      FluidClass = mod.default ?? mod;
    }
    if (destroyed) { layerEl.remove(); return null; }

    let fluid;
    // The glass layer copies this canvas with drawImage to refract it. A WebGL canvas
    // created without preserveDrawingBuffer is already cleared by the time anyone else
    // reads it — the copy comes back pure white. The library creates its own canvas and
    // exposes no options, so force the attribute for the duration of construction only.
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, attrs) {
      if (type === 'webgl2' || type === 'webgl') {
        attrs = { ...(attrs || {}), preserveDrawingBuffer: true };
      }
      return origGetContext.call(this, type, attrs);
    };
    try {
      fluid = new FluidClass(innerEl);
      fluid.setConfig(config);
      // Slow the simulation to 0.2x — the drift should read as ambient, not busy.
      const sim = fluid.simulation;
      const origCalcDt = sim.calcDeltaTime.bind(sim);
      sim.calcDeltaTime = () => origCalcDt() * 0.2;
      // ProMotion gate: the lib's loop runs at DISPLAY rate — 120fps on iPhones, DOUBLE
      // the sim cost — and its dt clamps at 16.6ms, so 120Hz doesn't even advance faster,
      // it just runs hotter. Skip to ~60fps; on a 60Hz display frames arrive ≥16ms apart
      // and the 14ms gate never triggers. 60fps fluid = exactly the desktop effect.
      const origUpdate = sim.update.bind(sim);
      let lastRun = 0;
      sim.update = (t = performance.now()) => {
        if (paused) return;                     // pause(false) starts the loop again
        if (t - lastRun < 14) {
          sim.animationFrameID = requestAnimationFrame(sim.update);
          return;
        }
        lastRun = t;
        origUpdate(t);
      };
      fluid.start();
    } catch (err) {
      layerEl.remove();
      throw err;
    } finally {
      HTMLCanvasElement.prototype.getContext = origGetContext;
    }

    const layer = { el: layerEl, fluid };
    layers.push(layer);

    // Reveal on a timer, NOT requestAnimationFrame. rAF does not fire while the tab
    // is backgrounded, which left the first layer stuck at opacity:0 on any load that
    // happened out of view — the page then looked permanently blank. Timers still fire
    // (throttled) in background tabs, so the reveal is deterministic either way.
    // The 60ms gap just lets the browser paint opacity:0 first so the transition runs.
    setTimeout(() => {
      if (destroyed) return;
      fluid.multipleSplats(15);
      setTimeout(() => {
        if (destroyed) return;
        layerEl.style.transition = COARSE
          ? `opacity ${FADE_MS}ms ease-out`
          : `opacity ${FADE_MS}ms ease-out, filter ${FADE_MS}ms ease-out`;
        layerEl.style.opacity = '0.60';
        layerEl.style.filter = 'blur(16px)';
      }, 60);
    }, splatDelay);

    return layer;
  }

  // The eased splat. CURRENTS FIRST, AT FULL STRENGTH — velocity is invisible on its own,
  // so injecting the whole impulse up front costs nothing visually but sets the water
  // moving. The dye then pours in at that spot under a sine envelope: it stretches and
  // marbles from the very first drop, flowing in instead of stamping. No position jitter —
  // the flow does the spreading. Total dye and impulse equal one instantaneous splat.
  //
  // All active blooms ride ONE shared rAF pump, delivered by ELAPSED TIME along the
  // envelope's integral — setInterval ticks got delayed and bunched whenever the main
  // thread was busy (tilt animating during a hover), so the dye arrived in irregular
  // chunks and the splash read as stuttery. A late frame now simply delivers the dye it
  // owes; the pour follows the intended curve no matter how the scheduler behaves.
  const blooms = new Set();
  let bloomRaf = 0;
  function pumpBlooms(now) {
    bloomRaf = 0;
    if (destroyed) { blooms.clear(); return; }
    for (const b of blooms) {
      const t = Math.min(1, (now - b.t0) / b.rampMs);
      const cdf = (1 - Math.cos(Math.PI * t)) / 2;   // ∫ sine envelope — smooth by design
      const w = cdf - b.delivered;
      if (w > 0.0005 || !b.vDone) {
        b.delivered = cdf;
        const vx = b.vDone ? 0 : b.dx, vy = b.vDone ? 0 : b.dy;
        b.vDone = true;
        for (const l of layers) {
          const sim = l.fluid.simulation;
          if (!sim?.hasStarted) continue;
          try {
            sim.splat(b.fx, 1 - b.fy, vx, vy,
              { r: b.col.r * w, g: b.col.g * w, b: b.col.b * w });
          } catch { /* context lost */ }
        }
      }
      if (t >= 1) blooms.delete(b);
    }
    if (blooms.size) bloomRaf = requestAnimationFrame(pumpBlooms);
  }
  function bloomSplat(fx, fy, col, dx, dy, rampMs) {
    // Overflow guard: bursts must not stack unbounded per-frame pump work. Beyond the
    // cap, land the splat whole — rare, and a moment that busy hides the stamp.
    if (blooms.size >= 14) {
      for (const l of layers) {
        const sim = l.fluid.simulation;
        if (sim?.hasStarted) { try { sim.splat(fx, 1 - fy, dx, dy, col); } catch {} }
      }
      return;
    }
    blooms.add({ fx, fy, col, dx, dy, rampMs, t0: performance.now(), delivered: 0, vDone: false });
    if (!bloomRaf) bloomRaf = requestAnimationFrame(pumpBlooms);
  }

  (async function init() {
    try {
      if (!(await createLayer(INITIAL_DELAY_MS))) return;
    } catch {
      installFallback(root);   // no WebGL2 / context creation failed
      return;
    }
    if (destroyed || reduced) return;   // reduced-motion: seed once, settle to calm

    // ONE persistent sim, refreshed by a rolling wave of ambient blooms. The two-wallpaper
    // crossfade (a fresh WebGL context + full shader compile every 9s, two sims live
    // through every 2.5s fade, double uploads in the glass texture path) existed only
    // because periodic in-place splats used to enter abruptly — the bloom envelope fixed
    // the entrance, so the whole cycle is retired. Dye dissipation is
    // the fade-out half of the old effect; these staggered blooms are the fade-in half,
    // in the palette the page is currently turned to.
    // ONE SPILL PER CYCLE — the same event as the page-load spill, never a drizzle.
    // Positions, velocities and
    // colour math match the lib's multipleSplats exactly — including its ×0.15 ambient
    // energy, which splatColor omits (the interactive stains deliberately run hotter) —
    // but every splat's dye POURS in over AMBIENT_RAMP_MS behind its instantly-injected
    // currents, so the whole spill blooms as one flowing event.
    refreshInterval = setInterval(() => {
      if (destroyed || paused || document.hidden) return;
      const pal = config.colorPalette;
      for (let i = 0; i < AMBIENT_SPLATS; i++) {
        const c = splatColor(pal[Math.floor(Math.random() * pal.length)], config.brightness);
        bloomSplat(Math.random(), Math.random(),
          { r: c.r * 0.15, g: c.g * 0.15, b: c.b * 0.15 },
          1000 * (Math.random() - 0.5), 1000 * (Math.random() - 0.5),
          AMBIENT_RAMP_MS);
      }
    }, REFRESH_MS);
  })();

  return {
    stop() {
      destroyed = true;
      if (refreshInterval) clearInterval(refreshInterval);
      if (bloomRaf) cancelAnimationFrame(bloomRaf);
      blooms.clear();
      for (const l of [...layers]) { try { l.fluid.stop(); } catch {} }
      root.innerHTML = '';
    },

    // Disturb the sim at a VIEWPORT fraction (x, y ∈ 0..1, y DOWN — the DOM's convention).
    // The mapping is exact and needs no canvas measurement: the sim canvas fills innerEl,
    // which is 50%×50% of the viewport scaled ×2 from origin 0 0, so it covers the viewport
    // one-to-one and viewport-fraction === canvas-fraction. The sim's y is up, hence 1-fy.
    // Delivered through the bloom envelope — see bloomSplat.
    splat(fx, fy, hex,
          dx = (Math.random() - 0.5) * 600,
          dy = (Math.random() - 0.5) * 600) {
      if (destroyed || reduced || document.hidden) return;
      bloomSplat(fx, fy, splatColor(hex || '#7B61FF', config.brightness), dx, dy, SPLAT_RAMP_MS);
    },

    // Stop the simulation while something covers the page that embeds the demo.
    pause(on) {
      if (on === paused) return;
      paused = on;
      if (!on) for (const l of layers) requestAnimationFrame(l.fluid.simulation.update);
    },

    // Recolour future splats. Existing dye keeps its colour and dissipates over the next
    // cycles while new ambient blooms arrive in the new palette — that gradual turn IS
    // the effect.
    setPalette(colors) {
      config.colorPalette = colors;
      for (const l of layers) {
        try { l.fluid.setConfig({ colorPalette: colors }); } catch {}
      }
    },
  };
}
