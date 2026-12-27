// glass-frames.js — the panel material: WebGL2 refraction through rounded-rect SDFs.
//
// WHY THIS AND NOT A 3D SCENE: canvasui's Glass Object is built to float ONE hero object in
// a studio (perspective camera, orbit controls, PMREM room, model auto-fit). Bending it into
// a 2D panel material meant supplying pixel-aligned camera math, per-panel geometry, clipping
// planes and scroll sync — each of which produced its own bug. Panels are rectangles; the
// honest tool is a shader that refracts the page's own backdrop through rounded-rect SDFs.
// (Glass Object stays in demo/glass-object.js for the gallery hero mark, its actual use case.)
//
// What makes it read as GLASS and not a blur:
//   • the bevel bends the backdrop outward (real ior-style displacement, ~22px at the rim)
//   • chromatic dispersion — R and B split apart along the bevel
//   • the interior is a subtle lens: slightly magnified, sharper and more saturated than the
//     page shows the same fluid, as if the pane focuses what's behind it
//   • fresnel rim + a directional bevel light from the upper-left + a specular gleam
//   • a cool-white veil toward the centre so text stays legible
//
// ── GLUED ARCHITECTURE (v32) ─────────────────────────────────────────────────
// A fixed fullscreen canvas can never track a compositor-threaded scroll: the DOM moves the
// same vsync, the canvas repaints from getBoundingClientRect one BeginMainFrame later (a hard
// ≥1-frame offset at momentum speed), and the macOS rubber-band translation is INVISIBLE to
// JS entirely — panes floating 90px off their frames mid-bounce.
// So the glass is split by scroll context:
//   • #glass-layer (fixed, z1, under the grain): panels with no scrollable ancestor —
//     header, composer, dashboard pane. These can't lag; behavior identical to before.
//   • one GLUED canvas injected INSIDE each scroller (.gallery, #thread): absolutely
//     positioned in content space, z-index:-1 (paints in #app's negative layer: above the
//     page background, below all content), sized to the viewport + GLUE_MARGIN each side,
//     repositioned+repainted only when the scroll leaves that window. The COMPOSITOR moves
//     it with the content — zero offset at any scroll speed, and the rubber-band bounce
//     carries it too. Panel geometry is measured RELATIVE to the canvas, which makes it
//     scroll-invariant; only the texture-sampling origin (uOrigin) changes with scroll.
//   • Glued canvases sit above the fixed #grain-root, so the shader reapplies the grain
//     film itself (same multiply math as the DOM layer) to keep panes identical.
//
// THE TEXTURE PATH (what the panes refract): white base + each fluid layer at its live
// crossfade opacity, downscaled to texScale and gaussian-blurred. Two implementations of the
// SAME math per context:
//   • GPU (default): upload fluid canvases → downsample → separable two-pass gaussian →
//     source-over composite, all in that context. Same σ (blurCss·scratch/W, same rounding),
//     same transparent-outside edge falloff as ctx.filter, same min(1, opacity·alphaBoost).
//   • CPU (fallback + A/B reference): the original canvas-filter path, verbatim. Any GL
//     failure drops to it silently — a white page is the one unacceptable failure.
// The SDF pass renders only when inputs changed: texture tick (~15fps), panel geometry, or
// scroll origin. The check runs every rAF, so nothing ever trails.

const MAX = 24;
// iOS momentum scroll runs on the COMPOSITOR: JS sees the scroll position late and in
// big steps, so a fling can cross hundreds of px between rAF ticks. The desktop numbers
// (600/150) assume per-frame tracking via the wheel glide; on touch they let the canvas
// edge creep into view mid-fling — a grey band cutting across the cards. Touch gets
// a window deep enough that a late update still recenters before the edge shows; on a
// phone the whole gallery usually FITS in one canvas (ch + 2800), where no edge exists.
const COARSE = matchMedia('(pointer: coarse)').matches;
const GLUE_MARGIN = COARSE ? 1400 : 600;  // CSS px painted beyond the viewport each side
const GLUE_SLACK = COARSE ? 700 : 150;    // recenter when scroll gets this close to an edge
const GRAIN_TILE = 100;    // CSS px — matches #grain-root background-size
const GRAIN_ALPHA = 0.12;  // matches #grain-root opacity (multiply blend)
const NAV_STRIP_H = 110;   // CSS px, plus --embed-safe-top — the above-content canvas strip the navbar pane lives on
const NAV_PANE_ALPHA = 0.35; // navbar pane transparency. At 0.65 a dark headline kept only
                             // ~1/3 contrast under the bright refraction — mathematically
                             // ghosting, perceptually invisible. The pane is the TINT over
                             // the frost, not the body.

// All lengths in CSS px (multiplied by devicePixelRatio at upload).
// Values were tuned live by eye: pure refraction —
// wide bevel, no veil, no rim lighting, colour turned all the way up so the pane
// visibly condenses the fluid behind it. (A 0.10 base wash in the shader still keeps
// text legible; `veil` only adds on top of it.)
export const FRAME = {
  bevel: 26,        // px band where the surface curves away
  refract: 22,      // px the backdrop shifts at the very edge
  dispersion: 3.5,  // px of R/B separation at the rim
  lens: 0.027,      // interior magnification (fraction toward panel centre)
  veil: 0,          // no extra wash — the glass stays vivid
  saturation: 2,    // interior colour boost — the pane "condenses" what's behind it
  edgeLight: 0,     // no lit bevel
  fresnel: 0.15,    // slight rim lift
  gleam: 0.08,      // the faintest specular breath
  blurCss: 13,      // backdrop blur inside the glass; the page shows 16 — slightly clearer
  alphaBoost: 2.5,  // fluid fully present through the pane
  lightDir: [0.921, 0.391],  // to-light, y-down screen space (barely used at these settings)
  // VISUAL BASELINE: this texScale + the paintBackdrop look is
  // what he approved. Two "cheap blur" replacements (single down→up resample; mip chain)
  // both read pixelated through the glass and were reverted. The GPU gaussian reproduces
  // the exact same math — do NOT swap in approximations that change σ or resolution.
  texScale: 0.3,
  // Texture repaints every texEveryNFrames·2 rAFs. 1 ≈ 30fps pane interiors at 60Hz —
  // retried 2026-07-29 AFTER the crossfade retirement + scissored draws bought the
  // headroom (the first 30fps attempt, before those, made the page laggy: every tick
  // also redraws every canvas, then still fullscreen passes). If it chokes again, 2.
  texEveryNFrames: 1,

  // ── Hover tilt (elements marked [data-tilt]) ──
  // The slab leans back INTO the wallpaper under the cursor, and the cursor becomes the
  // light source. Every term is gated on the hover ramp, so the resting look — the locked
  // values above — is untouched. Tune these; they are the whole feel.
  // Geometry has to be STRONG or the two halves stop reading as one object: tilted text
  // shows a few degrees instantly (fine detail), while the same few degrees move a big
  // rounded rect's silhouette about 4px, which nobody sees — the frame then looks static
  // under moving content. A tighter perspective is what buys the silhouette real travel
  // (12°/620px ≈ 19px at the leading edge, ~5× the old 7°/900px).
  // THE LEAN MUST FIT IN THE GUTTER. The grid gap is 16px, so a card may travel at most
  // ~8px past its own box before it collides with its neighbour — and a rounded pane
  // intruding into a flat one reads as a rendering fault, not as depth. Near-edge travel is
  // x·cos(θ)/(1 − (x·cos(θ)·sin(θ) + z)/P): at 11° with NO lift that is 7.8px, just inside.
  // The forward `translateZ` was the expensive part (it grows the whole card, ~13px of
  // travel at 12°/+14) — dropped to 0. The corner under the cursor still comes toward you;
  // it is a see-saw about the centre now rather than the whole slab advancing. Raising
  // tiltDeg or tiltLift again means widening `.grid { gap }` to match.
  tiltDeg: 11,         // lean at the corners, degrees
  tiltPersp: 620,      // CSS px; written verbatim into the DOM transform so both agree
  tiltLift: 0,         // translateZ while hovered — POSITIVE grows the slab into its
                       // neighbours' gutters; negative sinks it into the wallpaper
  // NO extra lighting terms: the hovered pane keeps exactly the fresnel/gleam/rim
  // above, and the only thing hover changes is the DIRECTION they are lit from, which swings
  // to the cursor. An added specular layer read as a lamp switching on and was cut.
  tiltShade: 0.34,     // how hard the edge turned AWAY from the cursor darkens
  tiltEase: 14,        // approach rate /s while hovering — how fast it follows the cursor
  tiltEaseOut: 4,      // approach rate /s on RELEASE — lower = gentler settle (τ = 1/rate,
                       // so 4 ≈ 250ms per e-fold, ~0.9s to visually flat)
};

const VERT = `#version 300 es
in vec2 p; void main(){ gl_Position = vec4(p,0.,1.); }`;

// p is CANVAS-LOCAL top-left px. uOrigin = the canvas's viewport position (device px) —
// (0,0) for the fixed canvas, live scroll position for glued ones. The backdrop texture
// always represents the full viewport (uViewRes), so sampling adds the origin back.
const FRAG = `#version 300 es
precision highp float;
out vec4 o;
uniform vec2 uRes;
uniform vec2 uOrigin;
uniform vec2 uViewRes;
uniform sampler2D uTex;
uniform sampler2D uGrainTex;
uniform float uGrainAmt;
uniform float uGrainDiv;
uniform int uCount;
uniform vec4 uRect[${MAX}];
uniform vec4 uClip[${MAX}];
uniform float uRad[${MAX}];
uniform float uAlpha[${MAX}];
uniform float uBevel, uRefr, uDisp, uLens, uVeil, uSat;
uniform float uEdge, uFres, uGleam;
uniform vec2 uLight;

// ── Hover tilt ───────────────────────────────────────────────────────────────
// ONE panel at a time leans back into the wallpaper. uTiltH is the same projective
// transform CSS is applying to that element's DOM box (perspective → translateZ →
// rotateX → rotateY), so the pane's silhouette and the text on top of it agree exactly
// instead of drifting apart. uTiltInvH inverse-projects each fragment back onto the
// tilted plane, which is what makes the SDF, the bevel and the refraction all tilt.
// uTiltRot is the rotation alone, for normals. Every term is gated by uTiltAmt, so at
// rest (uTiltIdx = -1) this shader is byte-identical to the untilted one.
// TWO slots, not one: [0] is the pane under the cursor, [1] is the pane you just left,
// still easing back to flat. With a single slot, moving between two cards in the grid
// snapped the old one from 11° to 0 in one frame — the only abrupt thing left in the
// interaction. Unused slots MUST be uploaded as -1; an unset int uniform reads 0 and
// would claim panel 0.
uniform int uTiltIdx[2];
uniform mat3 uTiltH[2], uTiltInvH[2], uTiltRot[2];
uniform vec2 uTiltDir[2];  // cursor offset from the panel centre = where the light comes from
uniform float uTiltAmt[2];
uniform float uTiltShade;

float sdBox(vec2 p, vec2 b, float r){
  vec2 q = abs(p) - b + r;
  return min(max(q.x,q.y),0.0) + length(max(q,0.0)) - r;
}
vec3 bg(vec2 px){ return texture(uTex, clamp((px + uOrigin)/uViewRes, 0.0, 1.0)).rgb; }

// Screen offset (from the panel centre) → the point on the panel's own plane.
// Which tilt slot owns this panel, or -1 for a flat one.
int tiltSlot(int i){
  if (i == uTiltIdx[0]) return 0;
  if (i == uTiltIdx[1]) return 1;
  return -1;
}
vec2 toLocal(int s, vec2 rel, out bool ok){
  ok = true;
  if (s >= 0){
    vec3 q = uTiltInvH[s] * vec3(rel, 1.0);
    if (q.z < 1e-4){ ok = false; return rel; }   // behind the camera at absurd angles
    return q.xy / q.z;
  }
  return rel;
}
// …and back again, so a refraction computed in the glass's own space lands in the right
// place on the backdrop.
vec2 toScreen(int s, vec2 loc){
  if (s >= 0){
    vec3 q = uTiltH[s] * vec3(loc, 1.0);
    return q.xy / max(q.z, 1e-4);
  }
  return loc;
}

void main(){
  vec2 p = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y);   // top-left origin, y down

  // Nearest-silhouette wins, EXCEPT the tilted pane, which is physically in front: the
  // hover pulls it toward the viewer and grows it, so it overlaps its neighbours' boxes.
  // Without this the shader would keep picking whichever rounded rect happened to be
  // closer and a neighbour would paint straight over the card under the cursor.
  float best = 1e9; int hit = -1;
  bool hitFront = false;
  for (int i=0;i<${MAX};i++){
    if (i>=uCount) break;
    vec4 cl = uClip[i];
    if (p.x<cl.x || p.y<cl.y || p.x>cl.z || p.y>cl.w) continue;
    vec4 r = uRect[i];
    bool ok;
    vec2 lp = toLocal(tiltSlot(i), p - (r.xy + r.zw*0.5), ok);
    if (!ok) continue;
    float d = sdBox(lp, r.zw*0.5, uRad[i]);
    // Only the ACTIVE lean (slot 0) claims front position; the one easing out must not
    // occlude the card the cursor has moved on to.
    if (i == uTiltIdx[0] && d <= 1.0){ best = d; hit = i; hitFront = true; }
    else if (!hitFront && d < best){ best = d; hit = i; }
  }
  if (hit < 0 || best > 1.0) discard;

  vec4 r = uRect[hit];
  vec2 c = r.xy + r.zw*0.5;
  vec2 rel = p - c;
  int hs = tiltSlot(hit);                // which lean owns the panel we landed on
  bool okHit;
  vec2 loc = toLocal(hs, rel, okHit);    // the fragment, in the panel's own plane
  float rad = uRad[hit];
  float d = best;

  // Outward direction from the SDF gradient, in panel space.
  float e = 1.0;
  float gx = sdBox(loc+vec2(e,0.), r.zw*0.5, rad) - sdBox(loc-vec2(e,0.), r.zw*0.5, rad);
  float gy = sdBox(loc+vec2(0.,e), r.zw*0.5, rad) - sdBox(loc-vec2(0.,e), r.zw*0.5, rad);
  vec2 g = normalize(vec2(gx,gy) + 1e-5);

  float t = clamp(-d / uBevel, 0.0, 1.0);   // 0 at the edge → 1 in the interior
  float s = 1.0 - t;                        // 1 at the edge
  float slope = s*s;                        // quadratic bevel profile — reads as a ground edge

  // Refraction: the bevel samples outward (light bends toward the normal through the tilt),
  // the interior is a gentle lens toward the centre (magnification). Computed in panel
  // space, then projected — so on a tilted pane the whole optical field tilts with it.
  vec2 offL = g * (slope * uRefr) - loc * (uLens * t);

  // Dispersion: R bends least, B most — only where the bevel curves.
  vec2 daL = g * (uDisp * slope);
  vec3 col;
  col.r = bg(c + toScreen(hs, loc + offL + daL)).r;
  col.g = bg(c + toScreen(hs, loc + offL)).g;
  col.b = bg(c + toScreen(hs, loc + offL - daL)).b;

  // The pane condenses colour, then a cool veil keeps text legible over it.
  float lum = dot(col, vec3(0.299, 0.587, 0.114));
  col = mix(vec3(lum), col, uSat);
  col = mix(col, vec3(0.93, 0.945, 1.0), uVeil * t + 0.10);

  // Lighting. n leans outward on the bevel, faces the viewer in the interior — and on the
  // tilted pane it is carried round by the panel's own rotation, which is what makes the
  // highlight sweep as the slab turns rather than sitting painted on the surface.
  vec3 nL = normalize(vec3(g * slope, mix(0.35, 1.0, t)));
  vec3 n = nL;
  vec3 L = normalize(vec3(uLight, 0.62));
  vec2 ldir = normalize(uLight);
  float tAmt = (hs >= 0) ? uTiltAmt[hs] : 0.0;
  if (tAmt > 0.0){
    n = normalize(mix(nL, uTiltRot[hs] * nL, tAmt));
    // THE LIGHT COMES FROM THE CURSOR. Nothing else is added — the pane keeps the same
    // fresnel, gleam and rim it always had; only the direction they are lit from swings
    // round to the cursor. Tilt and light are both functions of the same cursor vector,
    // which is what makes them agree instead of drifting apart.
    vec2 cl = normalize(uTiltDir[hs] + 1e-5);
    ldir = normalize(mix(ldir, cl, tAmt));
    L = normalize(vec3(ldir, 0.62));
  }
  float facing = dot(normalize(g), ldir) * slope;
  col += max(facing, 0.0) * uEdge;                      // lit bevel (upper-left)
  col -= max(-facing, 0.0) * uEdge * 0.17;              // shadow bevel (lower-right), subtle
  col += pow(s, 3.0) * uFres;                           // fresnel — rim lifts toward white
  vec3 H = normalize(L + vec3(0.,0.,1.));
  col += pow(max(dot(n,H),0.0), 28.0) * uGleam * (0.15 + 0.85*slope); // gleam
  // Hairline highlight right at the edge, brightest on the lit side.
  float rim = smoothstep(2.2, 0.4, abs(d + 1.2));
  float lambert = dot(normalize(g), ldir);
  col += rim * (0.08 + 0.22 * max(lambert, 0.0));

  // The lit edge cannot be seen by ADDING light here: the backdrop is near-white and the
  // rim already clips at 1.0, so swinging the direction changed nothing on screen (probed:
  // 255,255,255 either way). So on the hovered pane the far side is taken DOWN instead —
  // the edge turned away from the cursor darkens, and the lit edge reads by contrast.
  // Same single light direction, still nothing added; gated on the hover ramp, so the
  // resting look is byte-for-byte what it was.
  if (tAmt > 0.0){
    col -= rim * tAmt * uTiltShade * max(-lambert, 0.0);
  }

  // Glued canvases paint ABOVE the fixed #grain-root, so reapply its film here with the
  // same math as mix-blend-mode:multiply at 0.12: out = below·(0.88 + 0.12·grain).
  // uGrainAmt is 0 on the fixed canvas (the DOM grain still covers it).
  if (uGrainAmt > 0.0) {
    vec3 gr = texture(uGrainTex, (p + uOrigin) / uGrainDiv).rgb;
    col *= (1.0 - uGrainAmt) + uGrainAmt * gr;
  }

  // Anti-aliased outer boundary, scaled by the panel's OWN alpha so a shader pane can
  // dissolve with its DOM instead of popping in at full strength (see collect()).
  float a = (1.0 - smoothstep(-0.8, 0.8, d)) * uAlpha[hit];
  o = vec4(col * a, a);                                 // premultiplied
}`;

// ── Backdrop pipeline shaders (GPU path) ────────────────────────────────────
const QUAD_VERT = `#version 300 es
in vec2 p; out vec2 vUv;
void main(){ vUv = p * 0.5 + 0.5; gl_Position = vec4(p, 0., 1.); }`;

// Downsample: one bilinear tap, same as drawImage's default 'low' smoothing.
const COPY_FRAG = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o; uniform sampler2D uSrc;
void main(){ o = texture(uSrc, vUv); }`;

// Separable gaussian, canvas-filter semantics: taps outside the image are transparent
// black but still count in the normalization — that's what fades the edges, exactly like
// ctx.filter = blur(). Taps land on whole texels, so LINEAR sampling reads exact texels.
// uGain applies the layer's globalAlpha on the V pass (premultiplied scale), letting the
// pass blend straight into the composite target with ONE / ONE_MINUS_SRC_ALPHA.
const BLUR_FRAG = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D uSrc;
uniform vec2 uDir;
uniform float uSigma;
uniform int uTaps;
uniform float uGain;
uniform float uFlipY;   // 1 only on the shared producer's final pass — a WebGL canvas
                        // presents y-flipped vs our top-left texture convention, and the
                        // vertical gaussian is symmetric, so flipping the sample = flipping
                        // the output, exactly.
void main(){
  vec2 uv0 = vec2(vUv.x, mix(vUv.y, 1.0 - vUv.y, uFlipY));
  float twoS2 = 2.0 * uSigma * uSigma;
  vec4 acc = vec4(0.0); float wsum = 0.0;
  for (int i = -uTaps; i <= uTaps; i++) {
    float x = float(i);
    float w = exp(-x * x / twoS2);
    wsum += w;
    vec2 uv = uv0 + uDir * x;
    if (all(greaterThanEqual(uv, vec2(0.0))) && all(lessThanEqual(uv, vec2(1.0))))
      acc += w * texture(uSrc, uv);
  }
  o = (acc / wsum) * uGain;
}`;

/**
 * @param {HTMLCanvasElement} fixedCanvas   the existing #glass-layer
 * @param {() => Array<{canvas: HTMLCanvasElement, opacity: number}>} getSources
 * @returns {{stop:()=>void}|null}  null when WebGL2 is missing — caller keeps CSS glass
 */
export function startGlassFrames(fixedCanvas, getSources) {
  let W = 0, H = 0, dpr = 1, frame = 0, raf = 0, stopped = false, testMode = false;
  const viewRect = { left: 0, top: 0, right: 0, bottom: 0 };

  const grainImg = new Image();
  grainImg.src = 'grain.png';
  grainImg.onload = () => { for (const c of ctxs) c.loadGrain(); };

  // ── One rendering context (canvas + GL + texture pipeline + panel slots) ──
  function makeCtx(canvasEl, scroller) {
    const gl = canvasEl.getContext('webgl2', {
      alpha: true, premultipliedAlpha: true, antialias: false, preserveDrawingBuffer: true,
    });
    if (!gl) return null;

    function compileShader(type, src) {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        throw new Error(gl.getShaderInfoLog(s) || 'compile failed');
      }
      return s;
    }
    function link(vertSrc, fragSrc) {
      const p = gl.createProgram();
      gl.attachShader(p, compileShader(gl.VERTEX_SHADER, vertSrc));
      gl.attachShader(p, compileShader(gl.FRAGMENT_SHADER, fragSrc));
      gl.bindAttribLocation(p, 0, 'p');
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
        throw new Error(gl.getProgramInfoLog(p) || 'link failed');
      }
      return p;
    }

    let prog;
    try { prog = link(VERT, FRAG); }
    catch (err) {
      console.warn('[glass-frames] shader failed:', err.message);
      return null;
    }
    gl.useProgram(prog);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 3,-1, -1,3]), gl.STATIC_DRAW);
    function makeVao() {
      const v = gl.createVertexArray();
      gl.bindVertexArray(v);
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      return v;
    }
    const vao = makeVao();

    function makeTex(wrap) {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap || gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap || gl.CLAMP_TO_EDGE);
      return t;
    }
    const tex = makeTex();          // CPU-path texture (scratch canvas uploads)

    const U = (n) => gl.getUniformLocation(prog, n);
    const u = {
      res: U('uRes'), origin: U('uOrigin'), viewRes: U('uViewRes'),
      tex: U('uTex'), grainTex: U('uGrainTex'), grainAmt: U('uGrainAmt'),
      grainDiv: U('uGrainDiv'), count: U('uCount'),
      rect: U('uRect'), clip: U('uClip'), rad: U('uRad'), alpha: U('uAlpha'),
      bevel: U('uBevel'), refr: U('uRefr'), disp: U('uDisp'),
      lens: U('uLens'), veil: U('uVeil'), sat: U('uSat'), light: U('uLight'),
      edge: U('uEdge'), fres: U('uFres'), gleam: U('uGleam'),
      tiltIdx: U('uTiltIdx[0]'), tiltH: U('uTiltH[0]'), tiltInvH: U('uTiltInvH[0]'),
      tiltRot: U('uTiltRot[0]'), tiltDir: U('uTiltDir[0]'), tiltAmt: U('uTiltAmt[0]'),
      tiltShade: U('uTiltShade'),
    };
    gl.uniform1i(u.tex, 0);
    gl.uniform1i(u.grainTex, 1);

    const scratch = document.createElement('canvas');
    const sctx = scratch.getContext('2d');

    const ctx = {
      canvas: canvasEl, gl, scroller, glued: !!scroller,
      rects: new Float32Array(MAX * 4),
      clips: new Float32Array(MAX * 4),
      rads: new Float32Array(MAX),
      alphas: new Float32Array(MAX).fill(1),
      n: 0, prevCount: -1, geomChanged: false, dirty: true, tiltIdx0: -1, tiltIdx1: -1,
      originX: 0, originY: 0, lastOx: -1, lastOy: -1,
      winTop: -1, cssW: 0, cssH: 0,
      backdropTex: tex, gpuPath: false, grainTex: null,
    };
    const put = (arr, i, v) => { if (arr[i] !== v) { arr[i] = v; ctx.geomChanged = true; } };
    ctx.put = put;

    ctx.loadGrain = () => {
      if (!grainImg.complete || !grainImg.naturalWidth || ctx.grainTex) return;
      ctx.grainTex = makeTex(gl.REPEAT);
      gl.bindTexture(gl.TEXTURE_2D, ctx.grainTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, grainImg);
      ctx.dirty = true;
    };
    ctx.loadGrain();

    ctx.sizeScratch = () => {
      const sw = Math.max(4, Math.round(W * dpr * FRAME.texScale));
      const sh = Math.max(4, Math.round(H * dpr * FRAME.texScale));
      if (scratch.width !== sw) scratch.width = sw;
      if (scratch.height !== sh) scratch.height = sh;
    };
    ctx.sizeScratch();

    // ── CPU texture path (fallback + A/B reference) — the original, verbatim ──
    ctx.paintBackdrop = (sources = getSources()) => {
      sctx.save();
      sctx.filter = 'none';
      sctx.globalAlpha = 1;
      sctx.fillStyle = '#ffffff';
      sctx.fillRect(0, 0, scratch.width, scratch.height);
      const blurPx = Math.max(1, Math.round(FRAME.blurCss * (scratch.width / W)));
      sctx.filter = `blur(${blurPx}px)`;
      for (const { canvas: src, opacity } of sources) {
        if (!src || !src.width || opacity <= 0.01) continue;
        sctx.globalAlpha = Math.min(1, opacity * FRAME.alphaBoost);
        try { sctx.drawImage(src, 0, 0, scratch.width, scratch.height); } catch { /* not ready */ }
      }
      sctx.restore();
    };
    ctx.upload = () => {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, scratch);
      ctx.backdropTex = tex;
    };

    // ── GPU texture path ──
    let progCopy, progBlur, quadVao, ub;
    let fboA, fboB, fboOut;
    const layerTex = new Map();
    function makeTarget() {
      const t = { tex: makeTex(), fb: gl.createFramebuffer(), w: 0, h: 0 };
      gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t.tex, 0);
      return t;
    }
    function allocTarget(t, w, h) {
      gl.bindTexture(gl.TEXTURE_2D, t.tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      t.w = w; t.h = h;
      gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        throw new Error('framebuffer incomplete');
      }
    }
    function ensureFbos() {
      if (fboOut.w === scratch.width && fboOut.h === scratch.height) return;
      for (const t of [fboA, fboB, fboOut]) allocTarget(t, scratch.width, scratch.height);
    }
    try {
      progCopy = link(QUAD_VERT, COPY_FRAG);
      progBlur = link(QUAD_VERT, BLUR_FRAG);
      quadVao = makeVao();
      gl.useProgram(progCopy);
      gl.uniform1i(gl.getUniformLocation(progCopy, 'uSrc'), 0);
      gl.useProgram(progBlur);
      ub = {
        src: gl.getUniformLocation(progBlur, 'uSrc'),
        dir: gl.getUniformLocation(progBlur, 'uDir'),
        sigma: gl.getUniformLocation(progBlur, 'uSigma'),
        taps: gl.getUniformLocation(progBlur, 'uTaps'),
        gain: gl.getUniformLocation(progBlur, 'uGain'),
      };
      gl.uniform1i(ub.src, 0);
      fboA = makeTarget(); fboB = makeTarget(); fboOut = makeTarget();
      ensureFbos();
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      ctx.gpuPath = true;
    } catch (err) {
      console.warn('[glass-frames] GPU backdrop unavailable, using canvas blur:', err.message);
      ctx.gpuPath = false;
    }

    function uploadLayer(src) {
      let st = layerTex.get(src);
      if (!st) { st = { tex: makeTex(), w: 0, h: 0 }; layerTex.set(src, st); }
      gl.bindTexture(gl.TEXTURE_2D, st.tex);
      if (st.w !== src.width || st.h !== src.height) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
        st.w = src.width; st.h = src.height;
      } else {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, src);
      }
      return st;
    }

    ctx.gpuPaint = (sources = getSources()) => {
      ctx.sizeScratch();
      ensureFbos();
      const sw = fboOut.w, sh = fboOut.h;
      const blurPx = Math.max(1, Math.round(FRAME.blurCss * (sw / W)));
      const taps = Math.min(64, Math.ceil(blurPx * 3));
      gl.disable(gl.BLEND);
      gl.disable(gl.SCISSOR_TEST);   // draw() scoping must never clip the texture passes
      gl.activeTexture(gl.TEXTURE0);
      gl.bindVertexArray(quadVao);
      gl.viewport(0, 0, sw, sh);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fboOut.fb);
      gl.clearColor(1, 1, 1, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      const seen = new Set();
      for (const { canvas: src, opacity } of sources) {
        if (!src || !src.width || opacity <= 0.01) continue;
        let st;
        try { st = uploadLayer(src); } catch { continue; /* not ready */ }
        seen.add(src);
        gl.useProgram(progCopy);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fboA.fb);
        gl.bindTexture(gl.TEXTURE_2D, st.tex);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.useProgram(progBlur);
        gl.uniform1f(ub.sigma, blurPx);
        gl.uniform1i(ub.taps, taps);
        gl.uniform2f(ub.dir, 1 / sw, 0);
        gl.uniform1f(ub.gain, 1);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fboB.fb);
        gl.bindTexture(gl.TEXTURE_2D, fboA.tex);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.uniform2f(ub.dir, 0, 1 / sh);
        gl.uniform1f(ub.gain, Math.min(1, opacity * FRAME.alphaBoost));
        gl.bindFramebuffer(gl.FRAMEBUFFER, fboOut.fb);
        gl.bindTexture(gl.TEXTURE_2D, fboB.tex);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.disable(gl.BLEND);
      }
      for (const [c, st] of layerTex) {
        if (!seen.has(c)) { gl.deleteTexture(st.tex); layerTex.delete(c); }
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      ctx.backdropTex = fboOut.tex;
    };

    ctx.paintTexture = (sources) => {
      if (ctx.gpuPath) {
        try { ctx.gpuPaint(sources); return; }
        catch (err) {
          console.warn('[glass-frames] GPU backdrop failed, falling back:', err.message);
          ctx.gpuPath = false;
        }
      }
      ctx.sizeScratch();
      ctx.paintBackdrop(sources);
      ctx.upload();
    };

    ctx.draw = () => {
      gl.useProgram(prog);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, canvasEl.width, canvasEl.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      ctx.lastOx = ctx.originX; ctx.lastOy = ctx.originY;
      if (!ctx.n) return;
      gl.uniform2f(u.res, canvasEl.width, canvasEl.height);
      gl.uniform2f(u.origin, ctx.originX, ctx.originY);
      gl.uniform2f(u.viewRes, Math.round(W * dpr), Math.round(H * dpr));
      gl.uniform1i(u.count, ctx.n);
      gl.uniform4fv(u.rect, ctx.rects);
      gl.uniform4fv(u.clip, ctx.clips);
      gl.uniform1fv(u.rad, ctx.rads);
      gl.uniform1fv(u.alpha, ctx.alphas);
      gl.uniform1f(u.bevel, FRAME.bevel * dpr);
      gl.uniform1f(u.refr, FRAME.refract * dpr);
      gl.uniform1f(u.disp, FRAME.dispersion * dpr);
      gl.uniform1f(u.lens, FRAME.lens);
      gl.uniform1f(u.veil, FRAME.veil);
      gl.uniform1f(u.sat, FRAME.saturation);
      gl.uniform2f(u.light, FRAME.lightDir[0], FRAME.lightDir[1]);
      gl.uniform1f(u.edge, FRAME.edgeLight);
      gl.uniform1f(u.fres, FRAME.fresnel);
      gl.uniform1f(u.gleam, FRAME.gleam);
      // Both slots every frame: an unset int uniform reads 0 and would claim panel 0.
      uIdx[0] = ctx.tiltIdx0; uIdx[1] = ctx.tiltIdx1;
      gl.uniform1iv(u.tiltIdx, uIdx);
      if (ctx.tiltIdx0 >= 0 || ctx.tiltIdx1 >= 0) {
        packLean(lean, 0); packLean(fading, 1);
        gl.uniformMatrix3fv(u.tiltH, false, uH);
        gl.uniformMatrix3fv(u.tiltInvH, false, uInvH);
        gl.uniformMatrix3fv(u.tiltRot, false, uRot);
        gl.uniform2fv(u.tiltDir, uDir);    // direction only — scale is irrelevant
        gl.uniform1fv(u.tiltAmt, uAmt);
        gl.uniform1f(u.tiltShade, FRAME.tiltShade);
      } else {
        uAmt[0] = 0; uAmt[1] = 0;
        gl.uniform1fv(u.tiltAmt, uAmt);
      }
      // Glued AND strip canvases paint above the fixed #grain-root — reapply the film.
      gl.uniform1f(u.grainAmt, (ctx.glued || ctx.strip) && ctx.grainTex ? GRAIN_ALPHA : 0);
      gl.uniform1f(u.grainDiv, GRAIN_TILE * dpr);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, ctx.grainTex || tex);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, ctx.backdropTex);
      gl.bindVertexArray(vao);
      // One scissored draw PER PANEL instead of one fullscreen pass: pixels outside every
      // panel used to run the whole 24-rect loop just to discard — on the glued gallery
      // canvas that was ~14M device px shaded to paint ~6M. The shader is untouched (the
      // in-shader nearest-panel select still resolves overlaps), so output is identical;
      // the scissor only skips pixels that would have discarded. The tilted panel gets a
      // generous pad — its projected silhouette leans outside the base rect.
      gl.enable(gl.SCISSOR_TEST);
      const ch = canvasEl.height, cw = canvasEl.width;
      for (let i = 0; i < ctx.n; i++) {
        const pad = (i === ctx.tiltIdx0 || i === ctx.tiltIdx1 ? 72 : 3) * dpr;
        const x = Math.max(0, Math.floor(ctx.rects[i*4] - pad));
        const yTop = ctx.rects[i*4+1] - pad;
        const w = Math.min(cw - x, Math.ceil(ctx.rects[i*4+2] + 2 * pad));
        const h = Math.min(ch, Math.ceil(ctx.rects[i*4+3] + 2 * pad));
        const y = Math.max(0, Math.floor(ch - yTop - h));
        const fh = Math.min(h, ch - y);
        if (w <= 0 || fh <= 0) continue;
        gl.scissor(x, y, w, fh);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
      gl.disable(gl.SCISSOR_TEST);
    };

    // Adopt the shared producer's ImageBitmap — one cheap GPU copy instead of running the
    // whole upload+blur chain in this context.
    let bmpTex = null, bmpW = 0, bmpH = 0;
    ctx.adoptBitmap = (bmp) => {
      if (!bmpTex) bmpTex = makeTex();
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, bmpTex);
      if (bmpW !== bmp.width || bmpH !== bmp.height) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bmp);
        bmpW = bmp.width; bmpH = bmp.height;
      } else {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, bmp);
      }
      ctx.backdropTex = bmpTex;
    };

    // Test-hook support: paint the synthetic scratch pattern into this ctx's texture.
    ctx.uploadScratchPattern = () => { ctx.upload(); };
    ctx.scratchInfo = () => ({ scratch, sctx });

    return ctx;
  }

  // ── Contexts ──────────────────────────────────────────────────────────────
  const ctxs = [];
  const fixedCtx = makeCtx(fixedCanvas, null);
  // The NAV STRIP: a thin fixed canvas ABOVE the page content (z29, under the header's
  // text at z30) so the floating navbar can be SHADER glass while content scrolls beneath
  // it — the main fixed canvas paints under the whole DOM, where a floating pane would be
  // walked over by passing messages. Panels route here via data-glass="nav". Aligned to
  // the viewport origin, so fixed-ctx coordinate math applies verbatim.
  let navCtx = null;
  {
    const app = document.getElementById('app');
    if (app) {
      const el = document.createElement('canvas');
      el.className = 'glass-nav';
      el.setAttribute('aria-hidden', 'true');
      app.append(el);
      navCtx = makeCtx(el, null);
      if (navCtx) {
        navCtx.strip = true;
        // Semi-transparent pane: the #nav-frost backdrop-blur layer sits UNDER this strip
        // and blurs passing content; the refraction renders over it at partial alpha so
        // the frosted ghosts show THROUGH the glass — blur and refraction at once.
        navCtx.paneAlpha = NAV_PANE_ALPHA;
        ctxs.push(navCtx);
      }
      else el.remove();
    }
  }
  if (!fixedCtx) return null;              // no WebGL2 at all — caller keeps CSS glass
  ctxs.push(fixedCtx);

  const gluedByScroller = new Map();       // scroller el → ctx (fixedCtx when creation failed)
  function gluedCtxFor(scroller) {
    let c = gluedByScroller.get(scroller);
    if (c) return c;
    // Phones glue too: without it, iOS momentum flicks (compositor-fast, no wheel glide)
    // spill the refraction outside the frames. A v36 gate routed mobile to the fixed
    // canvas fearing WebKit context eviction — but the dead-background mystery turned out
    // to be dye dissipation (v37), and all our contexts render actively, so LRU eviction
    // has nothing to reap. Peak count: 2 fluid (mid-fade) + fixed + 2 glued = 5.
    const el = document.createElement('canvas');
    el.className = 'glass-glued';
    el.setAttribute('aria-hidden', 'true');
    scroller.prepend(el);
    c = makeCtx(el, scroller);
    if (!c) { el.remove(); c = fixedCtx; }  // context limit etc. → old fixed behavior
    else {
      c.padB = parseFloat(getComputedStyle(scroller).paddingBottom) || 0;
      ctxs.push(c);
      // Size and seed it RIGHT NOW. This ctx is created from inside collect(), i.e. after
      // this frame's maintainWindow pass has already run, so without these two lines its
      // cssH is still 0 and every panel in the scroller gets culled for a frame — one
      // frame with the CSS material already stripped by .glass-3d and no pane drawn yet.
      // That empty frame is the flash on load, when the gallery first paints.
      maintainWindow(c);
      c.paintTexture();
    }
    gluedByScroller.set(scroller, c);
    return c;
  }

  // ── Shared backdrop producer ──────────────────────────────────────────────
  // Every context used to run the whole upload+blur chain itself — the same viewport
  // backdrop computed 3-4× per tick, because GL contexts cannot share textures. They CAN
  // share ImageBitmaps: ONE offscreen context computes the blurred composite once and
  // every canvas adopts it with a cheap GPU copy. Per-ctx pipelines remain as the
  // fallback (no OffscreenCanvas WebGL2, or a mid-life producer failure).
  function createProducer() {
    if (typeof OffscreenCanvas === 'undefined') return null;
    let osc, g;
    try {
      osc = new OffscreenCanvas(4, 4);
      g = osc.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false });
    } catch { return null; }
    if (!g) return null;
    try {
      const sh = (type, src) => {
        const s = g.createShader(type);
        g.shaderSource(s, src); g.compileShader(s);
        if (!g.getShaderParameter(s, g.COMPILE_STATUS)) throw new Error(g.getShaderInfoLog(s) || 'compile');
        return s;
      };
      const lk = (vs, fs) => {
        const p = g.createProgram();
        g.attachShader(p, sh(g.VERTEX_SHADER, vs));
        g.attachShader(p, sh(g.FRAGMENT_SHADER, fs));
        g.bindAttribLocation(p, 0, 'p');
        g.linkProgram(p);
        if (!g.getProgramParameter(p, g.LINK_STATUS)) throw new Error('link');
        return p;
      };
      const pc = lk(QUAD_VERT, COPY_FRAG);
      const pb = lk(QUAD_VERT, BLUR_FRAG);
      const vao = g.createVertexArray();
      g.bindVertexArray(vao);
      const buf = g.createBuffer();
      g.bindBuffer(g.ARRAY_BUFFER, buf);
      g.bufferData(g.ARRAY_BUFFER, new Float32Array([-1,-1, 3,-1, -1,3]), g.STATIC_DRAW);
      g.enableVertexAttribArray(0);
      g.vertexAttribPointer(0, 2, g.FLOAT, false, 0, 0);
      g.useProgram(pc);
      g.uniform1i(g.getUniformLocation(pc, 'uSrc'), 0);
      g.useProgram(pb);
      const ub2 = {
        src: g.getUniformLocation(pb, 'uSrc'), dir: g.getUniformLocation(pb, 'uDir'),
        sigma: g.getUniformLocation(pb, 'uSigma'), taps: g.getUniformLocation(pb, 'uTaps'),
        gain: g.getUniformLocation(pb, 'uGain'), flip: g.getUniformLocation(pb, 'uFlipY'),
      };
      g.uniform1i(ub2.src, 0);
      const mkTex = () => {
        const t = g.createTexture();
        g.bindTexture(g.TEXTURE_2D, t);
        g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR);
        g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.LINEAR);
        g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
        g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
        return t;
      };
      const mkTarget = () => {
        const t = { tex: mkTex(), fb: g.createFramebuffer(), w: 0, h: 0 };
        g.bindFramebuffer(g.FRAMEBUFFER, t.fb);
        g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, t.tex, 0);
        return t;
      };
      const A = mkTarget(), B = mkTarget();
      const srcTexes = new Map();
      const alloc = (t, w, h) => {
        g.bindTexture(g.TEXTURE_2D, t.tex);
        g.texImage2D(g.TEXTURE_2D, 0, g.RGBA8, w, h, 0, g.RGBA, g.UNSIGNED_BYTE, null);
        t.w = w; t.h = h;
        g.bindFramebuffer(g.FRAMEBUFFER, t.fb);
        if (g.checkFramebufferStatus(g.FRAMEBUFFER) !== g.FRAMEBUFFER_COMPLETE) throw new Error('fb');
      };
      return {
        paint(sources) {
          const sw = Math.max(4, Math.round(W * dpr * FRAME.texScale));
          const shh = Math.max(4, Math.round(H * dpr * FRAME.texScale));
          if (osc.width !== sw) osc.width = sw;
          if (osc.height !== shh) osc.height = shh;
          if (A.w !== sw || A.h !== shh) { alloc(A, sw, shh); alloc(B, sw, shh); }
          const blurPx = Math.max(1, Math.round(FRAME.blurCss * (sw / W)));
          const taps = Math.min(64, Math.ceil(blurPx * 3));
          g.disable(g.BLEND);
          g.activeTexture(g.TEXTURE0);
          g.bindVertexArray(vao);
          g.viewport(0, 0, sw, shh);
          g.bindFramebuffer(g.FRAMEBUFFER, null);
          g.clearColor(1, 1, 1, 1);
          g.clear(g.COLOR_BUFFER_BIT);
          const seen = new Set();
          for (const { canvas: src, opacity } of sources) {
            if (!src || !src.width || opacity <= 0.01) continue;
            let st = srcTexes.get(src);
            if (!st) { st = { tex: mkTex(), w: 0, h: 0 }; srcTexes.set(src, st); }
            g.bindTexture(g.TEXTURE_2D, st.tex);
            try {
              if (st.w !== src.width || st.h !== src.height) {
                g.texImage2D(g.TEXTURE_2D, 0, g.RGBA, g.RGBA, g.UNSIGNED_BYTE, src);
                st.w = src.width; st.h = src.height;
              } else {
                g.texSubImage2D(g.TEXTURE_2D, 0, 0, 0, g.RGBA, g.UNSIGNED_BYTE, src);
              }
            } catch { continue; }
            seen.add(src);
            g.useProgram(pc);
            g.bindFramebuffer(g.FRAMEBUFFER, A.fb);
            g.bindTexture(g.TEXTURE_2D, st.tex);
            g.drawArrays(g.TRIANGLES, 0, 3);
            g.useProgram(pb);
            g.uniform1f(ub2.sigma, blurPx);
            g.uniform1i(ub2.taps, taps);
            g.uniform2f(ub2.dir, 1 / sw, 0);
            g.uniform1f(ub2.gain, 1);
            g.uniform1f(ub2.flip, 0);
            g.bindFramebuffer(g.FRAMEBUFFER, B.fb);
            g.bindTexture(g.TEXTURE_2D, A.tex);
            g.drawArrays(g.TRIANGLES, 0, 3);
            g.uniform2f(ub2.dir, 0, 1 / shh);
            g.uniform1f(ub2.gain, Math.min(1, opacity * FRAME.alphaBoost));
            g.uniform1f(ub2.flip, 1);
            g.bindFramebuffer(g.FRAMEBUFFER, null);
            g.bindTexture(g.TEXTURE_2D, B.tex);
            g.enable(g.BLEND);
            g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA);
            g.drawArrays(g.TRIANGLES, 0, 3);
            g.disable(g.BLEND);
          }
          for (const [c, st] of srcTexes) {
            if (!seen.has(c)) { g.deleteTexture(st.tex); srcTexes.delete(c); }
          }
          return osc.transferToImageBitmap();
        },
      };
    } catch { return null; }
  }
  let producer = createProducer();

  // One texture pass for ALL contexts: the producer's bitmap when available, else each
  // context runs its own pipeline (exact same math either way).
  function updateTextures(sources) {
    let bmp = null;
    if (producer) {
      try { bmp = producer.paint(sources); }
      catch (err) {
        console.warn('[glass-frames] shared backdrop failed, per-ctx fallback:', err.message);
        producer = null;
      }
    }
    for (const c of ctxs) {
      if (!c.n) continue;
      if (bmp) c.adoptBitmap(bmp); else c.paintTexture(sources);
      c.dirty = true;
    }
    if (bmp) bmp.close();
  }

  // Size + reposition a glued canvas so it always covers the scroller viewport plus
  // GLUE_MARGIN each side. Style writes happen BEFORE the frame's geometry reads.
  function maintainWindow(ctx) {
    const s = ctx.scroller;
    const cw = s.clientWidth, ch = s.clientHeight;
    if (!cw || !ch) return;                        // hidden view — nothing to do
    // Content height EXCLUDING this canvas. The canvas is an abs-positioned child, so its
    // own box extends the scroller's scrollable range — and it feeds back: sizing off
    // scrollHeight (which the canvas inflates) meant a thread reset left the OLD range
    // scrollable, thousands of px of empty space past the new conversation.
    let sh = 0;
    for (const k of s.children) {
      if (k === ctx.canvas) continue;
      const b = k.offsetTop + k.offsetHeight;
      if (b > sh) sh = b;
    }
    sh += ctx.padB || 0;
    const top = s.scrollTop;
    // GROW-ONLY height (shrinks only when the content itself shrinks). ch tracks the
    // ICB, which iOS animates with the URL bar — sizing winH off live ch re-allocated
    // (= wiped) this canvas repeatedly during every bar transition. Keeping the max the
    // window has ever needed makes bar jitter a no-op; a slightly tall canvas inside the
    // scroll content is free.
    const winH = Math.min(sh, Math.max(ctx.cssH, ch + 2 * GLUE_MARGIN));
    if (ctx.cssW !== cw || ctx.cssH !== winH) {
      // ≥50ms between backing-store reallocations: the dashboard split animates grid
      // tracks for 500ms and this canvas re-allocated its whole ~50MB buffer EVERY frame
      // of it. Skipped frames self-heal — the next quiet frame still sees the mismatch
      // and lands the exact final size. Mid-animation the canvas is ≤50ms stale while
      // everything is morphing anyway; steady state is byte-identical.
      const nowR = performance.now();
      if (nowR - (ctx.lastRealloc || 0) < 50) return;
      ctx.lastRealloc = nowR;
      ctx.cssW = cw; ctx.cssH = winH;
      // Assigning canvas.width ALWAYS wipes the buffer, even to the same value — only
      // touch the backing store when the device-pixel size really changed.
      const bw = Math.round(cw * dpr), bh = Math.round(winH * dpr);
      if (ctx.canvas.width !== bw) ctx.canvas.width = bw;
      if (ctx.canvas.height !== bh) ctx.canvas.height = bh;
      ctx.canvas.style.width = cw + 'px';
      ctx.canvas.style.height = winH + 'px';
      ctx.dirty = true;
    }
    const maxTop = Math.max(0, sh - winH);
    const wt = ctx.winTop;
    const escaped = wt < 0 ||
      (top < wt + GLUE_SLACK && wt > 0) ||
      (top + ch > wt + winH - GLUE_SLACK && wt < maxTop);
    if (escaped) {
      const next = Math.round(Math.min(maxTop, Math.max(0, top - (winH - ch) / 2)));
      if (next !== wt) {
        ctx.winTop = next;
        ctx.canvas.style.top = next + 'px';
        ctx.dirty = true;
      } else if (wt < 0) { ctx.winTop = 0; ctx.canvas.style.top = '0px'; }
    }
  }

  // THE VIEWPORT HEIGHT IS THE LARGE VIEWPORT, MEASURED, AND FROZEN DURING SCROLL.
  // `max(innerHeight, clientHeight)` was NOT stable on iOS: both numbers animate with the
  // URL bar, in both directions, so every bar transition fired a cascade — fixed canvas
  // wiped, every glued canvas force-reallocated, and --vph resizing #fluid-root, which
  // makes the fluid lib rebuild its framebuffers and WIPES THE DYE (the full-screen
  // flash). A 1px probe with height:100lvh reads the bar-hidden viewport height, which
  // does not move while the chrome animates; it changes only on real window resizes and
  // rotation, where the resize path SHOULD run. Desktop: lvh === innerHeight, unchanged
  // behavior. No-lvh fallback: the largest innerHeight ever seen (grow-only).
  const lvhProbe = document.createElement('div');
  lvhProbe.style.cssText =
    'position:fixed;top:0;left:0;width:1px;height:100lvh;visibility:hidden;pointer-events:none;';
  document.documentElement.appendChild(lvhProbe);
  let maxInnerH = 0;
  function viewportH() {
    if (window.parent !== window) return window.innerHeight;   // in a frame there are no browser bars, and lvh is not the frame's height
    maxInnerH = Math.max(maxInnerH, window.innerHeight, document.documentElement.clientHeight);
    return lvhProbe.offsetHeight || maxInnerH;
  }

  const navStripH = () => NAV_STRIP_H + (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--embed-safe-top')) || 0);
  let lastW = -1, lastH = -1, lastNavH = -1;
  function resize() {
    W = window.innerWidth;
    H = viewportH();
    const nextDpr = Math.min(window.devicePixelRatio || 1, 2);
    // The bar-animation resize storm lands here and leaves as a no-op: W, H and dpr are
    // all invariant under browser-chrome movement now.
    const navH = navStripH();
    if (W === lastW && H === lastH && navH === lastNavH && nextDpr === dpr) return;
    const dprChanged = nextDpr !== dpr;
    lastW = W; lastH = H; lastNavH = navH;
    dpr = nextDpr;
    // ONE number for the viewport height, published to CSS. The fluid layer, the grain and
    // this canvas must all agree exactly: the shader samples the backdrop as
    // (px + uOrigin) / uViewRes, so if the fluid layer is even slightly taller or shorter
    // than H the refraction reads the wrong part of the background — which is what a CSS
    // `100lvh` next to a JS-measured H produced, a hard horizontal seam with the layers
    // missing below it.
    document.documentElement.style.setProperty('--vph', H + 'px');
    fixedCanvas.width = Math.round(W * dpr);
    fixedCanvas.height = Math.round(H * dpr);
    fixedCanvas.style.width = W + 'px';
    fixedCanvas.style.height = H + 'px';
    if (navCtx) {
      navCtx.canvas.width = Math.round(W * dpr);
      navCtx.canvas.height = Math.round(navH * dpr);
      navCtx.canvas.style.width = W + 'px';
      navCtx.canvas.style.height = navH + 'px';
    }
    viewRect.right = W; viewRect.bottom = H;
    // Only a dpr change forces glued backing stores to re-scale; W/H changes reach them
    // naturally through maintainWindow's own comparisons. The old blanket cssW=0 wiped
    // every glued canvas on every resize event — the other half of the mobile flicker.
    for (const c of ctxs) {
      c.sizeScratch(); if (dprChanged) c.cssW = 0; c.dirty = true;
      if (c.glued) c.padB = parseFloat(getComputedStyle(c.scroller).paddingBottom) || 0;
    }
    styleCache = new WeakMap();   // media queries can change radii — recompute
    glassNodes = null;
  }

  // ── Hover tilt ────────────────────────────────────────────────────────────
  // The slab leans back into the wallpaper under the cursor. Both halves of the illusion
  // live here on purpose: the CSS transform written onto the DOM node and the homography
  // handed to the shader are computed from the SAME angles, so the text and the glass can
  // never disagree. Only ONE element tilts at a time, so this costs three small matrices,
  // not per-panel state.
  //
  // The transform is `perspective(P) translateZ(z) rotateX(a) rotateY(b)` about the centre.
  // With M = Rx(a)·Ry(b), a local point (x,y,0) goes to x·m0 + y·m1 where
  //   m0 = (cb, sa·sb, -ca·sb),  m1 = (0, ca, sa)
  // and CSS then divides by w = 1 - (Z+z)/P. That is exactly a homography:
  //   H = [ cb,       0,      0       ]
  //       [ sa·sb,    ca,     0       ]
  //       [ ca·sb/P, -sa/P,   1 - z/P ]
  // TWO leans: `lean` is the pane under the cursor, `fading` is the one you just left,
  // still easing back to flat. One slot meant moving between grid cards snapped the old
  // card from 11° to 0 in a single frame.
  const makeLean = () => ({
    node: null, a: 0, b: 0, amt: 0, lx: 0, ly: 0,
    H: new Float32Array(9), invH: new Float32Array(9), rot: new Float32Array(9),
  });
  const lean = makeLean();
  const fading = makeLean();
  const target = { a: 0, b: 0, amt: 0, lx: 0, ly: 0 };
  let tiltMoved = true;        // did anything change since the last draw?
  // Packed uploads, allocated once: [slot0, slot1].
  const uH = new Float32Array(18), uInvH = new Float32Array(18), uRot = new Float32Array(18);
  const uDir = new Float32Array(4), uAmt = new Float32Array(2), uIdx = new Int32Array(2);
  const dbg = {};              // what collect() saw last frame (verification hook)
  const borderCache = new WeakMap();

  // The UNTRANSFORMED viewport box. getBoundingClientRect() on a 3D-transformed element
  // returns the axis-aligned bounds of the PROJECTED quad, which is not what the homography
  // takes as input — feeding it back in would compound the tilt every frame. offsetLeft/Top
  // and offsetWidth/Height are transform-independent, so they stay honest under any lean.
  const boxOf = (left, top, width, height) =>
    ({ left, top, width, height, right: left + width, bottom: top + height });

  function baseRect(node) {
    const op = node.offsetParent;
    if (!op) {
      const r = node.getBoundingClientRect();
      return boxOf(r.left, r.top, node.offsetWidth, node.offsetHeight);
    }
    let bd = borderCache.get(op);
    if (!bd) {
      const cs = getComputedStyle(op);
      bd = { l: parseFloat(cs.borderLeftWidth) || 0, t: parseFloat(cs.borderTopWidth) || 0 };
      borderCache.set(op, bd);
    }
    const opr = op.getBoundingClientRect();
    return boxOf(
      opr.left + bd.l + node.offsetLeft - op.scrollLeft,
      opr.top + bd.t + node.offsetTop - op.scrollTop,
      node.offsetWidth, node.offsetHeight,
    );
  }

  function aimTilt(r, clientX, clientY) {
    if (!r.width || !r.height) return;
    // -1 … 1 across the face. The side under the cursor is the side that goes AWAY.
    const nx = Math.max(-1, Math.min(1, (clientX - (r.left + r.width / 2)) / (r.width / 2)));
    const ny = Math.max(-1, Math.min(1, (clientY - (r.top + r.height / 2)) / (r.height / 2)));
    // The slab leans TOWARD the cursor: the corner you point at rises to meet you,
    // the opposite corner sinks. Flip both signs to send it away again.
    target.a = ny * FRAME.tiltDeg;       // cursor high → the top edge comes forward
    target.b = -nx * FRAME.tiltDeg;      // cursor right → the right edge comes forward
    target.lx = clientX - (r.left + r.width / 2);   // light position, panel-relative
    target.ly = clientY - (r.top + r.height / 2);
    target.amt = 1;
  }

  // Slack around the base box — absorbs sub-pixel noise at the boundary.
  const HYST = 1.5;
  const inBox = (r, x, y) =>
    x >= r.left - HYST && x <= r.right + HYST && y >= r.top - HYST && y <= r.bottom + HYST;

  // The whole tilt/cursor-light system only exists on a device with a real pointer. There
  // is no hover on a phone, so none of this should be installed there at all —
  // some mobile browsers synthesise mouse-type pointer events, and a per-event pointerType
  // check let those through as a tilt and a lighting change nobody asked for.
  const HAS_POINTER = matchMedia('(hover: hover) and (pointer: fine)').matches;
  if (HAS_POINTER && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    document.addEventListener('pointermove', (e) => {
      if (e.pointerType !== 'mouse') return;

      // Hit-test the UNTRANSFORMED box, never e.target's rendered shape. The tilt MOVES
      // the card, so testing the tilted silhouette feeds back into itself: near an edge the
      // lean carries the card out from under the cursor, the hover drops, the card returns
      // flat, the cursor is over it again — a stable oscillation, i.e. the border jitter.
      // The base box cannot move as a result of the tilt, so the loop cannot close.
      let node = null, rect = null;
      if (lean.node) {
        const r = baseRect(lean.node);
        if (inBox(r, e.clientX, e.clientY)) { node = lean.node; rect = r; }
      }
      if (!node) {
        // Acquiring still goes through the DOM (cheap, and it respects stacking), but the
        // candidate only counts if the cursor is inside its base box too — otherwise the
        // sliver between a tilted silhouette and its own layout box would re-acquire.
        const cand = e.target?.closest?.('[data-tilt]');
        if (cand) {
          const r = baseRect(cand);
          if (inBox(r, e.clientX, e.clientY)) { node = cand; rect = r; }
        }
      }
      if (!node) { target.amt = 0; return; }

      if (node !== lean.node) {
        // Hand the outgoing card to the fading slot so it can ease back instead of being
        // snapped flat the instant the cursor crosses the gutter. A third card arriving
        // while one is still fading drops the older one — two slots is all the shader has,
        // and by then it is nearly flat anyway.
        if (lean.node) {
          if (fading.node && fading.node !== lean.node) releaseLean(fading);
          Object.assign(fading, {
            node: lean.node, a: lean.a, b: lean.b, amt: lean.amt, lx: lean.lx, ly: lean.ly,
          });
        }
        lean.node = node;
        lean.a = 0; lean.b = 0; lean.amt = 0;          // start flat, lean in from there
        aimTilt(rect, e.clientX, e.clientY);
        lean.lx = target.lx; lean.ly = target.ly;      // light starts AT the cursor
        return;
      }
      aimTilt(rect, e.clientX, e.clientY);
    }, { passive: true });
    // A pane that stays tilted after the pointer has gone reads as a stuck animation.
    document.addEventListener('pointerleave', () => { target.amt = 0; });
    window.addEventListener('blur', () => { target.amt = 0; });
  }

  function releaseLean(L) {
    if (!L.node) return;
    L.node.style.transform = '';
    L.node.style.removeProperty('--tilt-amt');
    L.node.style.removeProperty('z-index');
    L.node = null;
  }

  const metric = (L) => L.a + L.b * 3 + L.amt * 7 + L.lx * 0.01 + L.ly * 0.013;

  function approach(L, to, rate, dt) {
    const k = 1 - Math.exp(-rate * dt);
    L.a += (to.a - L.a) * k;
    L.b += (to.b - L.b) * k;
    L.amt += (to.amt - L.amt) * k;
    L.lx += (to.lx - L.lx) * k;
    L.ly += (to.ly - L.ly) * k;
  }

  // Write one lean's CSS transform and fill its three matrices for the shader.
  // NOT `a * amt`: multiplying two decaying exponentials halves the effective time
  // constant, so the release ran at twice the rate tiltEase claimed and snapped back.
  // `a` already starts at 0 on acquire and targets 0 on release, so it carries the whole
  // ramp by itself; amt is only the light/lift gate.
  function writeLean(L, front) {
    const z = FRAME.tiltLift * L.amt;
    // The DOM half of the depth problem: cards paint in document order, so a later sibling
    // would draw over the one the cursor pulled forward. The fading card sits just under it.
    L.node.style.zIndex = front ? '5' : '4';
    L.node.style.transform =
      `perspective(${FRAME.tiltPersp}px) translateZ(${z.toFixed(2)}px) ` +
      `rotateX(${L.a.toFixed(3)}deg) rotateY(${L.b.toFixed(3)}deg)`;
    L.node.style.setProperty('--tilt-amt', L.amt.toFixed(3));

    // Same angles → the matrices the shader uses. P is in DEVICE px here because the
    // shader's panel space is device px; the DOM string above is CSS px. Same transform.
    const ar = L.a * Math.PI / 180, br = L.b * Math.PI / 180;
    const sa = Math.sin(ar), ca = Math.cos(ar), sb = Math.sin(br), cb = Math.cos(br);
    const P = FRAME.tiltPersp * dpr;
    const h = [cb, 0, 0,
               sa * sb, ca, 0,
               ca * sb / P, -sa / P, 1 - (z * dpr) / P];      // row-major
    const det =
      h[0] * (h[4] * h[8] - h[5] * h[7]) -
      h[1] * (h[3] * h[8] - h[5] * h[6]) +
      h[2] * (h[3] * h[7] - h[4] * h[6]);
    const id = 1 / (det || 1e-9);
    const inv = [
      (h[4] * h[8] - h[5] * h[7]) * id, (h[2] * h[7] - h[1] * h[8]) * id, (h[1] * h[5] - h[2] * h[4]) * id,
      (h[5] * h[6] - h[3] * h[8]) * id, (h[0] * h[8] - h[2] * h[6]) * id, (h[2] * h[3] - h[0] * h[5]) * id,
      (h[3] * h[7] - h[4] * h[6]) * id, (h[1] * h[6] - h[0] * h[7]) * id, (h[0] * h[4] - h[1] * h[3]) * id,
    ];
    const R3 = [cb, 0, sb,
                sa * sb, ca, -sa * cb,
                -ca * sb, sa, ca * cb];                       // Rx·Ry, row-major
    // GLSL mat3 is column-major: transpose on the way in.
    for (let r = 0; r < 3; r++) for (let cI = 0; cI < 3; cI++) {
      L.H[cI * 3 + r] = h[r * 3 + cI];
      L.invH[cI * 3 + r] = inv[r * 3 + cI];
      L.rot[cI * 3 + r] = R3[r * 3 + cI];
    }
  }

  const ZERO = { a: 0, b: 0, amt: 0, lx: 0, ly: 0 };

  // Copy one lean's matrices into the packed [slot0, slot1] uniform arrays.
  function packLean(L, slot) {
    const o = slot * 9;
    if (!L.node) { uAmt[slot] = 0; uDir[slot * 2] = 0; uDir[slot * 2 + 1] = 0; return; }
    uH.set(L.H, o); uInvH.set(L.invH, o); uRot.set(L.rot, o);
    uDir[slot * 2] = L.lx; uDir[slot * 2 + 1] = L.ly;
    uAmt[slot] = L.amt;
  }

  function stepTilt(dt) {
    const before = metric(lean) + metric(fading) * 31;
    if (lean.node) {
      // Leaving eases out on its own, slower rate — a hover that snaps back reads as a
      // cancelled animation rather than a slab settling.
      const held = target.amt > 0;
      approach(lean, held ? target : { ...ZERO, lx: lean.lx, ly: lean.ly },
               held ? FRAME.tiltEase : FRAME.tiltEaseOut, dt);
      if (!held && lean.amt < 0.01) releaseLean(lean);
      else writeLean(lean, true);
    }
    if (fading.node) {
      approach(fading, { ...ZERO, lx: fading.lx, ly: fading.ly }, FRAME.tiltEaseOut, dt);
      if (fading.amt < 0.01) releaseLean(fading);
      else writeLean(fading, false);
    }
    tiltMoved = Math.abs(before - (metric(lean) + metric(fading) * 31)) > 1e-4;
  }

  // ── Panel geometry, cached ────────────────────────────────────────────────
  // getComputedStyle (radius + the clip-ancestor walk) is cached per node, refreshed every
  // ~0.5s and on resize. Per frame only getBoundingClientRect runs, with change detection.
  const STYLE_TTL = 30;
  let styleTick = 0;
  let styleCache = new WeakMap();       // node → {rad, clipEl, scrollable}
  let glassNodes = null;
  const clipRects = new Map();          // per-frame memo: clipEl → rect

  // Only mutations that add/remove glass panels invalidate the list — streamed text and
  // flow-window lines mutate the DOM constantly and must not trigger re-queries.
  const mo = new MutationObserver((recs) => {
    for (const rec of recs) {
      if (rec.type === 'attributes') { glassNodes = null; return; }
      for (const list of [rec.addedNodes, rec.removedNodes]) {
        for (const n of list) {
          if (n.nodeType === 1 &&
              (n.matches?.('[data-glass]') || n.querySelector?.('[data-glass]'))) {
            glassNodes = null; return;
          }
        }
      }
    }
  });
  mo.observe(document.documentElement,
    { childList: true, subtree: true, attributeFilter: ['data-glass'] });

  function classify(node) {
    let p = node.parentElement, clipEl = null, scrollable = false;
    while (p && p !== document.body) {
      const oy = getComputedStyle(p).overflowY;
      if (oy === 'auto' || oy === 'scroll' || oy === 'hidden') {
        clipEl = p;
        scrollable = oy !== 'hidden';
        break;
      }
      p = p.parentElement;
    }
    return {
      rad: parseFloat(getComputedStyle(node).borderTopLeftRadius) || 16,
      clipEl, scrollable,
      nav: node.getAttribute('data-glass') === 'nav',
    };
  }

  function collect() {
    if (!glassNodes) glassNodes = [...document.querySelectorAll('[data-glass]')];
    const refresh = (styleTick++ % STYLE_TTL) === 0;
    clipRects.clear();
    for (const c of ctxs) {
      c.n = 0; c.geomChanged = false; c.rectDone = false; c.tiltIdx0 = -1; c.tiltIdx1 = -1;
    }
    const lean0 = lean.node && lean.amt > 0.002 ? lean.node : null;
    const lean1 = fading.node && fading.amt > 0.002 ? fading.node : null;
    dbg.leaning = !!lean0; dbg.node = lean0?.className || null; dbg.amt = lean.amt;
    dbg.fading = fading.node?.className || null; dbg.fadeAmt = fading.amt;
    dbg.seen = false;

    for (const node of glassNodes) {
      // The tilted node is measured WITHOUT its transform — see baseRect(). Feeding the
      // projected bounds back into the homography would compound the lean every frame.
      const r = (node === lean0 || node === lean1)
        ? baseRect(node) : node.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      let st = styleCache.get(node);
      if (!st || refresh) { st = classify(node); styleCache.set(node, st); }
      const ctx = st.nav && navCtx ? navCtx
        : st.scrollable ? gluedCtxFor(st.clipEl) : fixedCtx;
      if (ctx.n >= MAX) continue;

      // The canvas's own viewport rect: origin for local coords + texture sampling.
      // Measured once per frame per ctx (rubber-band moves neither this nor the panels —
      // they stay consistent, which is exactly why glued panes never detach).
      if (ctx.glued && !ctx.rectDone) {
        const cr = ctx.canvas.getBoundingClientRect();
        ctx.originX = cr.left * dpr; ctx.originY = cr.top * dpr;
        ctx.ox = cr.left; ctx.oy = cr.top;
        ctx.rectDone = true;
      }
      const ox = ctx.glued ? ctx.ox : 0, oy = ctx.glued ? ctx.oy : 0;

      if (ctx.glued) {
        // Cull against the painted window (NOT the viewport): the whole canvas must hold
        // correct glass so scrolls and bounces reveal painted panes, never blanks.
        const ly = r.top - oy;
        if (ly + r.height < -50 || ly > ctx.cssH + 50) continue;
      } else {
        if (r.bottom < 0 || r.top > H) continue;
      }

      let cb = viewRect;
      if (st.clipEl) {
        cb = clipRects.get(st.clipEl);
        if (!cb) { cb = st.clipEl.getBoundingClientRect(); clipRects.set(st.clipEl, cb); }
      }
      if (!ctx.glued && (r.bottom < cb.top || r.top > cb.bottom)) continue;

      const n = ctx.n, put = ctx.put;
      put(ctx.rects, n*4,   (r.left - ox) * dpr);
      put(ctx.rects, n*4+1, (r.top - oy) * dpr);
      put(ctx.rects, n*4+2, r.width * dpr);
      put(ctx.rects, n*4+3, r.height * dpr);
      if (ctx.glued && st.clipEl === ctx.scroller) {
        // NO uniform clip on glued panes — the browser already clips this canvas to the
        // scroller LIVE on the compositor. Mirroring the scroller's current viewport box
        // here (the old behavior) BAKED the fold into the pixels: everything below the
        // on-screen edge painted empty, so the moment the compositor scrolled ahead of a
        // repaint (iOS momentum, emulated touch drag) the baked guillotine slid into view
        // as a washed band creeping up from the bottom of the screen. Painting the panes
        // IN FULL is the entire point of the pre-painted window.
        put(ctx.clips, n*4,   -1e8);
        put(ctx.clips, n*4+1, -1e8);
        put(ctx.clips, n*4+2,  1e8);
        put(ctx.clips, n*4+3,  1e8);
      } else if (ctx.glued) {
        // A clip ancestor INSIDE the scroller is real geometry, not the fold — keep it.
        put(ctx.clips, n*4,   (cb.left - ox) * dpr);
        put(ctx.clips, n*4+1, (cb.top - oy) * dpr);
        put(ctx.clips, n*4+2, (cb.right - ox) * dpr);
        put(ctx.clips, n*4+3, (cb.bottom - oy) * dpr);
      } else {
        put(ctx.clips, n*4,   Math.max(0, cb.left) * dpr);
        put(ctx.clips, n*4+1, Math.max(0, cb.top) * dpr);
        put(ctx.clips, n*4+2, Math.min(W, cb.right) * dpr);
        put(ctx.clips, n*4+3, Math.min(H, cb.bottom) * dpr);
      }
      put(ctx.rads, n, st.rad * dpr);
      // Which slot is leaning, so the shader can inverse-project just that one.
      if (node === lean0 || node === lean1) {
        if (node === lean0) { ctx.tiltIdx0 = n; dbg.seen = true; } else ctx.tiltIdx1 = n;
        if (tiltMoved) ctx.dirty = true;
      }
      // Panel alpha: 1 unless the node is mid-fade. Gated on the `data-fade` attribute
      // (a free check) so the steady state never pays for getComputedStyle — the whole
      // point of the v31 collect() caching. Anything that wants its GLASS to dissolve
      // with its DOM sets data-fade for the duration of the animation; `put` marks the
      // ctx dirty on every change, so the fade drives full-rate redraw while it runs
      // and costs nothing once it's off.
      put(ctx.alphas, n,
        (node.hasAttribute('data-fade')
          ? (parseFloat(getComputedStyle(node).opacity) || 0)
          : 1) * (ctx.paneAlpha ?? 1));
      ctx.n++;
    }

    for (const c of ctxs) {
      if (c.n !== c.prevCount) { c.prevCount = c.n; c.geomChanged = true; }
    }
  }

  resize();
  window.addEventListener('resize', resize);

  let lastLoopT = 0;
  let lastTexT = 0;
  let paused = false;
  function loop(now) {
    if (stopped || paused) return;
    raf = requestAnimationFrame(loop);
    frame++;
    const dt = Math.min(0.05, ((now || 0) - lastLoopT) / 1000) || 0.016;
    lastLoopT = now || 0;
    stepTilt(dt);                                           // writes the DOM transform…
    for (const c of ctxs) if (c.glued) maintainWindow(c);   // …with the other style writes
    collect();                                              // then geometry reads
    // TIME-based texture cadence, not frame-count: frame%N doubles the work on a 120Hz
    // display for zero extra smoothness (the fluid itself is 60fps-gated). The −2ms slack
    // keeps 60Hz displays landing cleanly on alternate frames.
    const texMs = 16.6 * FRAME.texEveryNFrames * 2 - 2;
    const texTick = !testMode && (now || 0) - lastTexT >= texMs;
    if (texTick) { lastTexT = now || 0; updateTextures(getSources()); }
    for (const c of ctxs) {
      if (c.geomChanged) c.dirty = true;
      // Scroll moves the glued canvas through the viewport: the texture-sampling origin
      // shifts, so the interior tracks the fixed fluid exactly as it always did.
      if (c.glued && (c.originX !== c.lastOx || c.originY !== c.lastOy)) c.dirty = true;
      if (c.dirty) { c.dirty = false; c.draw(); }
    }
  }

  for (const c of ctxs) c.paintTexture();   // first frame refracts white, not an empty texture
  loop();
  document.documentElement.classList.add('glass-3d');

  // ── Verification / tuning hooks (remove before ship) ──────────────────────
  // rAF never fires in a backgrounded tab, so automated checks drive frames manually.
  // refBackdrop/readSample/bench pixel-diff and time the CPU vs GPU texture paths of the
  // FIXED context through the real refraction pass; setTestBackdrop patterns every ctx.
  window.__frames = {
    FRAME,
    ctxs,
    // The tilt damper normally rides the rAF loop, which is frozen in a background tab —
    // step it by hand to verify the lean end to end.
    stepTilt, tilt: lean, fading, tiltTarget: target,
    tiltNode: () => lean.node, tiltDbg: dbg,
    set(patch) { Object.assign(FRAME, patch); this.renderOnce(); },
    renderOnce() {
      for (const c of ctxs) if (c.glued) maintainWindow(c);
      collect();
      if (!testMode) updateTextures(getSources());
      for (const c of ctxs) { c.dirty = false; c.draw(); }
    },
    setTestBackdrop() {
      testMode = true;
      for (const c of ctxs) {
        const { scratch, sctx } = c.scratchInfo();
        const w = scratch.width, h = scratch.height;
        const grad = sctx.createLinearGradient(0, 0, w, h);
        ['#ff004c','#ff9a00','#ffe600','#00d97e','#00b3ff','#7b61ff'].forEach((col, i, a) =>
          grad.addColorStop(i / (a.length - 1), col));
        sctx.save(); sctx.filter = 'none'; sctx.globalAlpha = 1;
        sctx.fillStyle = grad; sctx.fillRect(0, 0, w, h);
        sctx.fillStyle = '#ffffff';
        for (let x = 0; x < w; x += Math.round(w / 14)) sctx.fillRect(x, 0, 2, h);
        for (let y = 0; y < h; y += Math.round(h / 10)) sctx.fillRect(0, y, w, 2);
        sctx.restore();
        c.uploadScratchPattern();
      }
      this.renderOnce();
    },
    clearTestBackdrop() { testMode = false; this.renderOnce(); },
    readStats(which = 0) {
      const c = ctxs[which] || fixedCtx;
      const gl = c.gl, cw = c.canvas.width;
      const px = new Uint8Array(cw * 4);
      gl.readPixels(0, Math.floor(c.canvas.height / 2), cw, 1,
        gl.RGBA, gl.UNSIGNED_BYTE, px);
      let covered = 0;
      for (let i = 3; i < px.length; i += 4) if (px[i] > 8) covered++;
      return { rowPx: cw, coveredPx: covered, gpuPath: c.gpuPath, glued: c.glued,
               ctxCount: ctxs.length };
    },
    refBackdrop(srcCanvas, opacity, cpu = false) {
      testMode = true;
      const s = [{ canvas: srcCanvas, opacity }];
      collect();
      if (cpu || !fixedCtx.gpuPath) { fixedCtx.paintBackdrop(s); fixedCtx.upload(); }
      else fixedCtx.gpuPaint(s);
      fixedCtx.draw();
    },
    readSample(rows = 24, cols = 32) {
      const gl = fixedCtx.gl, cv = fixedCtx.canvas;
      const out = new Array(rows * cols * 4);
      const line = new Uint8Array(cv.width * 4);
      for (let j = 0; j < rows; j++) {
        const y = Math.floor((j + 0.5) / rows * cv.height);
        gl.readPixels(0, y, cv.width, 1, gl.RGBA, gl.UNSIGNED_BYTE, line);
        for (let i = 0; i < cols; i++) {
          const x = Math.floor((i + 0.5) / cols * cv.width) * 4;
          const k = (j * cols + i) * 4;
          out[k] = line[x]; out[k+1] = line[x+1]; out[k+2] = line[x+2]; out[k+3] = line[x+3];
        }
      }
      return out;
    },
    bench(n = 40, cpu = false) {
      const t0 = performance.now();
      for (let i = 0; i < n; i++) {
        collect();
        if (cpu || !fixedCtx.gpuPath) { fixedCtx.paintBackdrop(); fixedCtx.upload(); }
        else fixedCtx.gpuPaint();
        fixedCtx.draw();
      }
      fixedCtx.gl.finish();
      return +(((performance.now() - t0) / n).toFixed(3));
    },
  };

  return {
    pause(on) {
      if (on === paused) return;
      paused = on;
      if (!on) raf = requestAnimationFrame(loop);
    },
    stop() {
      stopped = true;
      cancelAnimationFrame(raf);
      mo.disconnect();
      window.removeEventListener('resize', resize);
      for (const [, c] of gluedByScroller) {
        if (c !== fixedCtx) c.canvas.remove();
      }
      document.documentElement.classList.remove('glass-3d');
      delete window.__frames;
    },
  };
}
