// fluid-background.js: the moving background, one WebGL fluid simulation behind a CSS blur.

// The palette of the gallery.
export const BASE_PALETTE =
  ['#00CCB1', '#48CAE4', '#7DD3E8', '#B8A9FF', '#D4BBFF', '#E8F0FF'];

const FLUID_CONFIG = {
  simResolution: 256,
  // The layer is blurred by at least 16px, so a higher resolution is not visible and only costs
  // time.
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

// On iOS, an animated filter:blur() on a layer of this size flickers. Touch devices use the final
// blur from the start.
const COARSE = matchMedia('(pointer: coarse)').matches;
const FADE_MS = 2500;        // fade-in at the start
const REFRESH_MS = 5000;     // time between ambient splats
const INITIAL_DELAY_MS = 400; // WebGL needs this time to start
const SPLAT_RAMP_MS = 650;   // how long a splat() takes to pour in
const AMBIENT_SPLATS = 4;    // per REFRESH_MS; about as much dye as fades in that time
const AMBIENT_RAMP_MS = 2000; // how long ambient dye takes to pour in

// A hex colour in the units of the simulation: 0 to `brightness`, times 10, the same as
// multipleSplats uses. The library's own splatAtLocation reads a hex as 0 to 255 and is far too
// bright.
function splatColor(hex, brightness) {
  const n = parseInt(hex.replace('#', ''), 16);
  const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  const k = (brightness * 10) / (Math.max(...c) || 255);
  return { r: c[0] * k, g: c[1] * k, b: c[2] * k };
}

// Without WebGL2 the page gets a gradient, not a white background.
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

  let paused = false;
  let FluidClass = null;
  const layers = [];

  async function createLayer(splatDelay) {
    const layerEl = document.createElement('div');
    layerEl.style.cssText =
      'position:absolute;top:0;left:0;width:100%;height:100%;opacity:0;' +
      (COARSE ? 'filter:blur(16px);' : 'filter:blur(28px);');
    root.appendChild(layerEl);

    // Half resolution, scaled up by CSS. A quarter looks pixelated through the glass, which shows
    // this canvas with less blur.
    const innerEl = document.createElement('div');
    innerEl.style.cssText = 'width:50%;height:50%;transform:scale(2);transform-origin:0 0;';
    layerEl.appendChild(innerEl);

    if (!FluidClass) {
      const mod = await import('./vendor/webgl-fluid-enhanced.js');
      FluidClass = mod.default ?? mod;
    }

    let fluid;
    // The glass reads this canvas after it is drawn. Without preserveDrawingBuffer the canvas is
    // then already empty. The library has no option for it, so getContext is replaced while the
    // library creates its canvas.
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
      // 0.2 of the normal speed.
      const sim = fluid.simulation;
      const origCalcDt = sim.calcDeltaTime.bind(sim);
      sim.calcDeltaTime = () => origCalcDt() * 0.2;
      // At most about 60 updates per second. The library runs at the rate of the display, which on
      // a 120 Hz screen doubles the work and changes nothing visible. At 60 Hz, frames are at least
      // 16 ms apart, so the limit of 14 ms has no effect.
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

    layers.push({ fluid });

    // Timers, because requestAnimationFrame does not run in a background tab and the layer would
    // stay invisible. The 60 ms let the browser paint opacity 0 first, so that the transition runs.
    setTimeout(() => {
      fluid.multipleSplats(15);
      setTimeout(() => {
        layerEl.style.transition = COARSE
          ? `opacity ${FADE_MS}ms ease-out`
          : `opacity ${FADE_MS}ms ease-out, filter ${FADE_MS}ms ease-out`;
        layerEl.style.opacity = '0.60';
        layerEl.style.filter = 'blur(16px)';
      }, 60);
    }, splatDelay);
  }

  // A splat that pours in. The full velocity goes in at the start, where it is not visible, and the
  // dye follows along a sine curve. Together they equal one direct splat. Each frame adds the dye
  // that is due at that time, so a late frame does not change the curve.
  const blooms = new Set();
  let bloomRaf = 0;
  function pumpBlooms(now) {
    bloomRaf = 0;
    for (const b of blooms) {
      const t = Math.min(1, (now - b.t0) / b.rampMs);
      const cdf = (1 - Math.cos(Math.PI * t)) / 2;   // the integral of a half sine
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
    // A limit for the work per frame. Above it, a splat lands at once.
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
      await createLayer(INITIAL_DELAY_MS);
    } catch {
      installFallback(root);   // no WebGL2
      return;
    }
    if (reduced) return;   // the first splats stay and fade

    // The same positions, speeds and colours as the library's multipleSplats, with its factor of
    // 0.15 for the colour. Splats from splat() are stronger.
    setInterval(() => {
      if (paused || document.hidden) return;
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
    // x and y are fractions of the viewport, with y down. The canvas covers the viewport exactly,
    // so they are also fractions of the canvas. The y axis of the simulation points up.
    splat(fx, fy, hex,
          dx = (Math.random() - 0.5) * 600,
          dy = (Math.random() - 0.5) * 600) {
      if (reduced || document.hidden) return;
      bloomSplat(fx, fy, splatColor(hex || '#7B61FF', config.brightness), dx, dy, SPLAT_RAMP_MS);
    },

    // Stops the simulation while something covers the page that embeds the demo.
    pause(on) {
      if (on === paused) return;
      paused = on;
      if (!on) for (const l of layers) requestAnimationFrame(l.fluid.simulation.update);
    },

    // Changes the colour of new splats. The dye that is already there keeps its colour and fades
    // out.
    setPalette(colors) {
      config.colorPalette = colors;
      for (const l of layers) {
        try { l.fluid.setConfig({ colorPalette: colors }); } catch {}
      }
    },
  };
}
