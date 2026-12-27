// glass-frames.js: the glass panels. A WebGL2 shader draws the page's own background, refracted,
// inside rounded rectangles.
// The canvas and the scroll: a fixed canvas follows a scroll at least one frame late, because the
// compositor moves the content before JavaScript runs. So there is one canvas per scroll context:
// - #glass-layer, fixed, for panels that do not scroll.
// - a strip above the content, for the header.
// - one "glued" canvas inside each scroller, as part of its content, so that the compositor moves
//   glass and text together. It covers the viewport and GLUE_MARGIN on each side, and is moved and
//   drawn again only near its edge. Panel positions are relative to the canvas; only the origin for
//   the background texture changes with the scroll.
// The background texture: white, plus the fluid canvas at its live opacity, made smaller and
// blurred. This runs on the GPU, or with the 2D canvas filter when the GPU path fails. Both use the
// same blur.
// The glass is drawn only when the texture, a panel or the scroll origin changed.

const MAX = 24;
// A fling on a touch screen can scroll hundreds of pixels between two frames. With the desktop
// margins the edge of the canvas becomes visible, so touch devices get a larger window.
const COARSE = matchMedia('(pointer: coarse)').matches;
const GLUE_MARGIN = COARSE ? 1400 : 600;  // CSS px on each side of the viewport
const GLUE_SLACK = COARSE ? 700 : 150;    // CSS px from the edge at which the window moves
const GRAIN_TILE = 100;    // CSS px, the background-size of #grain-root
const GRAIN_ALPHA = 0.12;  // the opacity of #grain-root
const NAV_STRIP_H = 110;   // CSS px, without --embed-safe-top
const NAV_PANE_ALPHA = 0.35; // low, so that the header does not hide the blurred content below it

// Lengths are in CSS px. The upload multiplies them by the pixel ratio.
const FRAME = {
  bevel: 26,        // width of the curved edge
  refract: 22,      // shift of the background at the edge
  dispersion: 3.5,  // distance between red and blue at the edge
  lens: 0.027,      // magnification of the interior
  veil: 0,          // extra white wash; the shader always adds 0.10 to keep text readable
  saturation: 2,
  edgeLight: 0,
  fresnel: 0.15,
  gleam: 0.08,
  blurCss: 13,      // the page itself uses 16px
  alphaBoost: 2.5,
  lightDir: [0.921, 0.391],  // towards the light, with y down
  // Lower values look pixelated through the glass.
  texScale: 0.3,
  // The texture is updated every 2 * texEveryNFrames frames at 60 Hz. A higher value costs less.
  texEveryNFrames: 1,

  // Hover tilt, for elements with [data-tilt].
  // The tilt must fit in the gap of the grid. A card may move at most half of the gap (12px) past
  // its own box, or it covers its neighbour. At 11 degrees without lift the near edge moves 7.8px:
  // x·cos(θ) / (1 − (x·cos(θ)·sin(θ) + z) / P). A larger tiltDeg or tiltLift needs a larger gap in
  // `.grid`.
  tiltDeg: 11,         // degrees at the corners
  tiltPersp: 620,      // CSS px, also used in the CSS transform
  tiltLift: 0,         // translateZ; a positive value makes the card larger
  // Hover adds no light. It only changes the direction of the light, towards the cursor.
  tiltShade: 0.34,     // how much the edge away from the cursor darkens
  tiltEase: 14,        // approach rate per second while the cursor is on the card
  tiltEaseOut: 4,      // the same after the cursor leaves
};

const VERT = `#version 300 es
in vec2 p; void main(){ gl_Position = vec4(p,0.,1.); }`;

// p is in pixels of the canvas, from the top left. uOrigin is the position of the canvas in the
// viewport: (0,0) for a fixed canvas, the scroll position for a glued one. The texture covers the
// whole viewport.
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

// ── Hover tilt ──
// uTiltH is the projection that CSS applies to the element, so glass and text agree. uTiltInvH maps
// a fragment back to the plane of the panel, and uTiltRot turns the normals. There are two slots:
// [0] is the panel under the cursor, [1] the one that the cursor left, which moves back to flat. An
// unused slot must be -1, because an unset uniform is 0 and would select panel 0.
uniform int uTiltIdx[2];
uniform mat3 uTiltH[2], uTiltInvH[2], uTiltRot[2];
uniform vec2 uTiltDir[2];  // from the centre of the panel to the cursor
uniform float uTiltAmt[2];
uniform float uTiltShade;

float sdBox(vec2 p, vec2 b, float r){
  vec2 q = abs(p) - b + r;
  return min(max(q.x,q.y),0.0) + length(max(q,0.0)) - r;
}
vec3 bg(vec2 px){ return texture(uTex, clamp((px + uOrigin)/uViewRes, 0.0, 1.0)).rgb; }

// The tilt slot of a panel, or -1.
int tiltSlot(int i){
  if (i == uTiltIdx[0]) return 0;
  if (i == uTiltIdx[1]) return 1;
  return -1;
}
vec2 toLocal(int s, vec2 rel, out bool ok){
  ok = true;
  if (s >= 0){
    vec3 q = uTiltInvH[s] * vec3(rel, 1.0);
    if (q.z < 1e-4){ ok = false; return rel; }   // behind the camera
    return q.xy / q.z;
  }
  return rel;
}
// From the plane of the panel back to the screen.
vec2 toScreen(int s, vec2 loc){
  if (s >= 0){
    vec3 q = uTiltH[s] * vec3(loc, 1.0);
    return q.xy / max(q.z, 1e-4);
  }
  return loc;
}

void main(){
  vec2 p = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y);   // from the top left, y down

  // The nearest panel wins, but a tilted panel is in front: it can cover its neighbours.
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
    // Only slot 0 is in front. The panel that moves back must not cover the one under the cursor.
    if (i == uTiltIdx[0] && d <= 1.0){ best = d; hit = i; hitFront = true; }
    else if (!hitFront && d < best){ best = d; hit = i; }
  }
  if (hit < 0 || best > 1.0) discard;

  vec4 r = uRect[hit];
  vec2 c = r.xy + r.zw*0.5;
  vec2 rel = p - c;
  int hs = tiltSlot(hit);
  bool okHit;
  vec2 loc = toLocal(hs, rel, okHit);    // the fragment in the plane of the panel
  float rad = uRad[hit];
  float d = best;

  // The outward direction, from the gradient of the distance.
  float e = 1.0;
  float gx = sdBox(loc+vec2(e,0.), r.zw*0.5, rad) - sdBox(loc-vec2(e,0.), r.zw*0.5, rad);
  float gy = sdBox(loc+vec2(0.,e), r.zw*0.5, rad) - sdBox(loc-vec2(0.,e), r.zw*0.5, rad);
  vec2 g = normalize(vec2(gx,gy) + 1e-5);

  float t = clamp(-d / uBevel, 0.0, 1.0);   // 0 at the edge, 1 in the interior
  float s = 1.0 - t;                        // 1 at the edge
  float slope = s*s;

  // The edge samples the background outwards, and the interior magnifies it a little. The offset is
  // computed in the plane of the panel and then projected, so it tilts with the panel.
  vec2 offL = g * (slope * uRefr) - loc * (uLens * t);

  // Dispersion: red and blue separate at the edge.
  vec2 daL = g * (uDisp * slope);
  vec3 col;
  col.r = bg(c + toScreen(hs, loc + offL + daL)).r;
  col.g = bg(c + toScreen(hs, loc + offL)).g;
  col.b = bg(c + toScreen(hs, loc + offL - daL)).b;

  // More saturation, then a light wash to keep text readable.
  float lum = dot(col, vec3(0.299, 0.587, 0.114));
  col = mix(vec3(lum), col, uSat);
  col = mix(col, vec3(0.93, 0.945, 1.0), uVeil * t + 0.10);

  // The normal points outwards at the edge and to the viewer in the interior. A tilted panel turns
  // it.
  vec3 nL = normalize(vec3(g * slope, mix(0.35, 1.0, t)));
  vec3 n = nL;
  vec3 L = normalize(vec3(uLight, 0.62));
  vec2 ldir = normalize(uLight);
  float tAmt = (hs >= 0) ? uTiltAmt[hs] : 0.0;
  if (tAmt > 0.0){
    n = normalize(mix(nL, uTiltRot[hs] * nL, tAmt));
    // The light comes from the cursor.
    vec2 cl = normalize(uTiltDir[hs] + 1e-5);
    ldir = normalize(mix(ldir, cl, tAmt));
    L = normalize(vec3(ldir, 0.62));
  }
  float facing = dot(normalize(g), ldir) * slope;
  col += max(facing, 0.0) * uEdge;                      // lit edge
  col -= max(-facing, 0.0) * uEdge * 0.17;              // dark edge
  col += pow(s, 3.0) * uFres;                           // the edge gets lighter
  vec3 H = normalize(L + vec3(0.,0.,1.));
  col += pow(max(dot(n,H),0.0), 28.0) * uGleam * (0.15 + 0.85*slope); // gleam
  // A thin line at the edge, brightest on the lit side.
  float rim = smoothstep(2.2, 0.4, abs(d + 1.2));
  float lambert = dot(normalize(g), ldir);
  col += rim * (0.08 + 0.22 * max(lambert, 0.0));

  // The background is almost white, so more light is not visible. The edge away from the cursor
  // gets darker instead.
  if (tAmt > 0.0){
    col -= rim * tAmt * uTiltShade * max(-lambert, 0.0);
  }

  // This canvas is above #grain-root, so the shader adds the grain: the same as mix-blend-mode:
  // multiply. uGrainAmt is 0 on the fixed canvas, which is below it.
  if (uGrainAmt > 0.0) {
    vec3 gr = texture(uGrainTex, (p + uOrigin) / uGrainDiv).rgb;
    col *= (1.0 - uGrainAmt) + uGrainAmt * gr;
  }

  // The panel's own opacity, so that the glass can fade with its text.
  float a = (1.0 - smoothstep(-0.8, 0.8, d)) * uAlpha[hit];
  o = vec4(col * a, a);                                 // premultiplied
}`;

// ── Shaders for the background texture ──
const QUAD_VERT = `#version 300 es
in vec2 p; out vec2 vUv;
void main(){ vUv = p * 0.5 + 0.5; gl_Position = vec4(p, 0., 1.); }`;

// One bilinear sample.
const COPY_FRAG = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o; uniform sampler2D uSrc;
void main(){ o = texture(uSrc, vUv); }`;

// A Gaussian blur in two passes, the same as the blur() filter of a 2D canvas: samples outside the
// image are transparent but count in the sum. uGain is the opacity of the layer.
const BLUR_FRAG = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D uSrc;
uniform vec2 uDir;
uniform float uSigma;
uniform int uTaps;
uniform float uGain;
// 1 in the last pass of the shared producer: a WebGL canvas is upside down compared with these textures.
uniform float uFlipY;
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
 * @returns {{pause:(on:boolean)=>void}|null}  null without WebGL2; the page keeps its CSS glass
 */
export function startGlassFrames(fixedCanvas, getSources) {
  let W = 0, H = 0, dpr = 1;
  const viewRect = { left: 0, top: 0, right: 0, bottom: 0 };

  const grainImg = new Image();
  grainImg.src = 'grain.png';
  grainImg.onload = () => { for (const c of ctxs) c.loadGrain(); };

  // One canvas with its GL context, textures and panels.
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
    const tex = makeTex();          // for the CPU path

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

    // The CPU path.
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

    // The GPU path.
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
      gl.disable(gl.SCISSOR_TEST);   // draw() turns it on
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
      // An unset uniform is 0 and would select panel 0.
      uIdx[0] = ctx.tiltIdx0; uIdx[1] = ctx.tiltIdx1;
      gl.uniform1iv(u.tiltIdx, uIdx);
      if (ctx.tiltIdx0 >= 0 || ctx.tiltIdx1 >= 0) {
        packLean(lean, 0); packLean(fading, 1);
        gl.uniformMatrix3fv(u.tiltH, false, uH);
        gl.uniformMatrix3fv(u.tiltInvH, false, uInvH);
        gl.uniformMatrix3fv(u.tiltRot, false, uRot);
        gl.uniform2fv(u.tiltDir, uDir);    // only the direction matters
        gl.uniform1fv(u.tiltAmt, uAmt);
        gl.uniform1f(u.tiltShade, FRAME.tiltShade);
      } else {
        uAmt[0] = 0; uAmt[1] = 0;
        gl.uniform1fv(u.tiltAmt, uAmt);
      }
      // These canvases are above #grain-root.
      gl.uniform1f(u.grainAmt, (ctx.glued || ctx.strip) && ctx.grainTex ? GRAIN_ALPHA : 0);
      gl.uniform1f(u.grainDiv, GRAIN_TILE * dpr);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, ctx.grainTex || tex);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, ctx.backdropTex);
      gl.bindVertexArray(vao);
      // One draw per panel, cut to its box. A single full-screen draw spends most of its time on
      // pixels outside the panels. A tilted panel reaches outside its box, so it gets more room.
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

    // Copies the shared background into this context.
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

    return ctx;
  }

  // ── Contexts ──
  const ctxs = [];
  const fixedCtx = makeCtx(fixedCanvas, null);
  // The strip for the header: a fixed canvas above the content (z-index 29) and below the text of
  // the header (30).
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
        // #nav-frost blurs the content below this strip, so the glass must let it through.
        navCtx.paneAlpha = NAV_PANE_ALPHA;
        ctxs.push(navCtx);
      }
      else el.remove();
    }
  }
  if (!fixedCtx) return null;              // no WebGL2; the page keeps its CSS glass
  ctxs.push(fixedCtx);

  const gluedByScroller = new Map();       // scroller → its context, or fixedCtx when that failed
  function gluedCtxFor(scroller) {
    let c = gluedByScroller.get(scroller);
    if (c) return c;
    const el = document.createElement('canvas');
    el.className = 'glass-glued';
    el.setAttribute('aria-hidden', 'true');
    scroller.prepend(el);
    c = makeCtx(el, scroller);
    if (!c) { el.remove(); c = fixedCtx; }  // for example, too many contexts
    else {
      c.padB = parseFloat(getComputedStyle(scroller).paddingBottom) || 0;
      ctxs.push(c);
      // collect() creates this context after the canvases were sized in this frame. Without these
      // two lines the panels are missing for one frame, which shows as a flash.
      maintainWindow(c);
      c.paintTexture();
    }
    gluedByScroller.set(scroller, c);
    return c;
  }

  // ── Shared background ──
  // GL contexts cannot share textures, but they can share an ImageBitmap. One offscreen context
  // computes the background once, and each canvas copies it. When that is not possible, each
  // context computes its own.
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

  // Sizes and places a glued canvas. The style writes come before the reads of this frame.
  function maintainWindow(ctx) {
    const s = ctx.scroller;
    const cw = s.clientWidth, ch = s.clientHeight;
    if (!cw || !ch) return;                        // the view is hidden
    // The height of the content without this canvas. scrollHeight includes the canvas, so the empty
    // space below a shorter thread would stay.
    let sh = 0;
    for (const k of s.children) {
      if (k === ctx.canvas) continue;
      const b = k.offsetTop + k.offsetHeight;
      if (b > sh) sh = b;
    }
    sh += ctx.padB || 0;
    const top = s.scrollTop;
    // The height does not shrink while the content stays the same. On iOS, clientHeight changes
    // with the browser bars, and each new size clears the canvas.
    const winH = Math.min(sh, Math.max(ctx.cssH, ch + 2 * GLUE_MARGIN));
    if (ctx.cssW !== cw || ctx.cssH !== winH) {
      // At most one new size in 50 ms. The split animates the width for 500 ms, and each new size
      // allocates the whole canvas again. A later frame sets the final size.
      const nowR = performance.now();
      if (nowR - (ctx.lastRealloc || 0) < 50) return;
      ctx.lastRealloc = nowR;
      ctx.cssW = cw; ctx.cssH = winH;
      // A write to canvas.width clears the canvas, even with the same value.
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

  // The height of the viewport without the browser bars. On iOS, innerHeight changes while the bars
  // move, and each change would clear the canvases and the dye. 100lvh changes only with the
  // window. Without lvh, the largest height so far is used.
  const lvhProbe = document.createElement('div');
  lvhProbe.style.cssText =
    'position:fixed;top:0;left:0;width:1px;height:100lvh;visibility:hidden;pointer-events:none;';
  document.documentElement.appendChild(lvhProbe);
  let maxInnerH = 0;
  function viewportH() {
    if (window.parent !== window) return window.innerHeight;   // a frame has no browser bars, and lvh is not its height
    maxInnerH = Math.max(maxInnerH, window.innerHeight, document.documentElement.clientHeight);
    return lvhProbe.offsetHeight || maxInnerH;
  }

  const navStripH = () => NAV_STRIP_H + (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--embed-safe-top')) || 0);
  let lastW = -1, lastH = -1, lastNavH = -1;
  function resize() {
    W = window.innerWidth;
    H = viewportH();
    const nextDpr = Math.min(window.devicePixelRatio || 1, 2);
    // The movement of the browser bars ends here, because it does not change these values.
    const navH = navStripH();
    if (W === lastW && H === lastH && navH === lastNavH && nextDpr === dpr) return;
    const dprChanged = nextDpr !== dpr;
    lastW = W; lastH = H; lastNavH = navH;
    dpr = nextDpr;
    // The fluid layer, the grain and this canvas must have exactly the same height. If not, the
    // glass shows the wrong part of the background.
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
    // maintainWindow handles a new width or height. Only a new pixel ratio needs a reset.
    for (const c of ctxs) {
      c.sizeScratch(); if (dprChanged) c.cssW = 0; c.dirty = true;
      if (c.glued) c.padB = parseFloat(getComputedStyle(c.scroller).paddingBottom) || 0;
    }
    styleCache = new WeakMap();   // media queries can change the radii
    glassNodes = null;
  }

  // ── Hover tilt ──
  // The CSS transform and the matrices for the shader come from the same angles, so that text and
  // glass agree.
  // The transform is `perspective(P) translateZ(z) rotateX(a) rotateY(b)` about the centre.
  // With M = Rx(a)·Ry(b), a point (x,y,0) goes to x·m0 + y·m1, where
  //   m0 = (cb, sa·sb, -ca·sb),  m1 = (0, ca, sa)
  // and CSS divides by w = 1 - (Z+z)/P. As a homography:
  //   H = [ cb,       0,      0       ]
  //       [ sa·sb,    ca,     0       ]
  //       [ ca·sb/P, -sa/P,   1 - z/P ]
  // `lean` is the panel under the cursor. `fading` is the one that the cursor left.
  const makeLean = () => ({
    node: null, a: 0, b: 0, amt: 0, lx: 0, ly: 0,
    H: new Float32Array(9), invH: new Float32Array(9), rot: new Float32Array(9),
  });
  const lean = makeLean();
  const fading = makeLean();
  const target = { a: 0, b: 0, amt: 0, lx: 0, ly: 0 };
  let tiltMoved = true;        // since the last draw
  // Both slots, one after the other.
  const uH = new Float32Array(18), uInvH = new Float32Array(18), uRot = new Float32Array(18);
  const uDir = new Float32Array(4), uAmt = new Float32Array(2), uIdx = new Int32Array(2);
  const borderCache = new WeakMap();

  // The box without the tilt. getBoundingClientRect() returns the bounds of the tilted shape, and
  // the tilt would then add to itself in each frame. The offset properties ignore transforms.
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
    // From -1 to 1 across the panel.
    const nx = Math.max(-1, Math.min(1, (clientX - (r.left + r.width / 2)) / (r.width / 2)));
    const ny = Math.max(-1, Math.min(1, (clientY - (r.top + r.height / 2)) / (r.height / 2)));
    // The corner under the cursor comes forward.
    target.a = ny * FRAME.tiltDeg;       // cursor at the top: the top edge comes forward
    target.b = -nx * FRAME.tiltDeg;      // cursor at the right: the right edge comes forward
    target.lx = clientX - (r.left + r.width / 2);   // the light, relative to the panel
    target.ly = clientY - (r.top + r.height / 2);
    target.amt = 1;
  }

  // Room for rounding at the edge.
  const HYST = 1.5;
  const inBox = (r, x, y) =>
    x >= r.left - HYST && x <= r.right + HYST && y >= r.top - HYST && y <= r.bottom + HYST;

  // Some mobile browsers send pointer events of type "mouse", so the check is on the device and not
  // on each event.
  const HAS_POINTER = matchMedia('(hover: hover) and (pointer: fine)').matches;
  if (HAS_POINTER && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    document.addEventListener('pointermove', (e) => {
      if (e.pointerType !== 'mouse') return;

      // Tests the box without the tilt. With the tilted shape, the tilt can move the card away from
      // the cursor, the hover ends, the card moves back, and the edge jitters.
      let node = null, rect = null;
      if (lean.node) {
        const r = baseRect(lean.node);
        if (inBox(r, e.clientX, e.clientY)) { node = lean.node; rect = r; }
      }
      if (!node) {
        // The DOM finds the candidate, but the cursor must also be inside its flat box.
        const cand = e.target?.closest?.('[data-tilt]');
        if (cand) {
          const r = baseRect(cand);
          if (inBox(r, e.clientX, e.clientY)) { node = cand; rect = r; }
        }
      }
      if (!node) { target.amt = 0; return; }

      if (node !== lean.node) {
        // The old card moves back to flat in the second slot. If that slot is in use, its card is
        // dropped.
        if (lean.node) {
          if (fading.node && fading.node !== lean.node) releaseLean(fading);
          Object.assign(fading, {
            node: lean.node, a: lean.a, b: lean.b, amt: lean.amt, lx: lean.lx, ly: lean.ly,
          });
        }
        lean.node = node;
        lean.a = 0; lean.b = 0; lean.amt = 0;          // starts flat
        aimTilt(rect, e.clientX, e.clientY);
        lean.lx = target.lx; lean.ly = target.ly;      // the light starts at the cursor
        return;
      }
      aimTilt(rect, e.clientX, e.clientY);
    }, { passive: true });
    document.addEventListener('pointerleave', () => { target.amt = 0; });
    window.addEventListener('blur', () => { target.amt = 0; });
  }

  function releaseLean(L) {
    if (!L.node) return;
    L.node.style.transform = '';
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

  // Writes the CSS transform and the three matrices. The angles are not multiplied by `amt`: they
  // already go to 0 by themselves, and the product would move back twice as fast.
  function writeLean(L, front) {
    const z = FRAME.tiltLift * L.amt;
    // Cards paint in document order, so a later card would cover the tilted one.
    L.node.style.zIndex = front ? '5' : '4';
    L.node.style.transform =
      `perspective(${FRAME.tiltPersp}px) translateZ(${z.toFixed(2)}px) ` +
      `rotateX(${L.a.toFixed(3)}deg) rotateY(${L.b.toFixed(3)}deg)`;

    // P is in device px here, as the panels in the shader are. The CSS above uses CSS px.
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
    // GLSL matrices are column-major.
    for (let r = 0; r < 3; r++) for (let cI = 0; cI < 3; cI++) {
      L.H[cI * 3 + r] = h[r * 3 + cI];
      L.invH[cI * 3 + r] = inv[r * 3 + cI];
      L.rot[cI * 3 + r] = R3[r * 3 + cI];
    }
  }

  const ZERO = { a: 0, b: 0, amt: 0, lx: 0, ly: 0 };

  // Copies the matrices into the arrays for both slots.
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

  // ── Panel geometry ──
  // Radius and clip ancestor come from getComputedStyle. They are cached and read again every
  // STYLE_TTL frames and after a resize.
  const STYLE_TTL = 30;
  let styleTick = 0;
  let styleCache = new WeakMap();       // node → { rad, clipEl, scrollable, nav }
  let glassNodes = null;
  const clipRects = new Map();          // clipEl → rect, for this frame

  // Only added or removed panels reset the list. Streamed text changes the DOM all the time.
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

    for (const node of glassNodes) {
      // A tilted panel is measured without its transform, see baseRect().
      const r = (node === lean0 || node === lean1)
        ? baseRect(node) : node.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      let st = styleCache.get(node);
      if (!st || refresh) { st = classify(node); styleCache.set(node, st); }
      const ctx = st.nav && navCtx ? navCtx
        : st.scrollable ? gluedCtxFor(st.clipEl) : fixedCtx;
      if (ctx.n >= MAX) continue;

      // The position of the canvas in the viewport, once per frame.
      if (ctx.glued && !ctx.rectDone) {
        const cr = ctx.canvas.getBoundingClientRect();
        ctx.originX = cr.left * dpr; ctx.originY = cr.top * dpr;
        ctx.ox = cr.left; ctx.oy = cr.top;
        ctx.rectDone = true;
      }
      const ox = ctx.glued ? ctx.ox : 0, oy = ctx.glued ? ctx.oy : 0;

      if (ctx.glued) {
        // Compared with the canvas, not with the viewport: panels outside the viewport must be
        // drawn before a scroll shows them.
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
        // No clip: the browser already clips this canvas. A clip at the current edge of the
        // viewport would leave the panels below it empty, and a fast scroll shows that.
        put(ctx.clips, n*4,   -1e8);
        put(ctx.clips, n*4+1, -1e8);
        put(ctx.clips, n*4+2,  1e8);
        put(ctx.clips, n*4+3,  1e8);
      } else if (ctx.glued) {
        // A clip ancestor inside the scroller.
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
      if (node === lean0 || node === lean1) {
        if (node === lean0) ctx.tiltIdx0 = n; else ctx.tiltIdx1 = n;
        if (tiltMoved) ctx.dirty = true;
      }
      // 1, or the live opacity while the node has `data-fade`. The attribute check is free;
      // getComputedStyle in each frame is not.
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
    if (paused) return;
    requestAnimationFrame(loop);
    const dt = Math.min(0.05, ((now || 0) - lastLoopT) / 1000) || 0.016;
    lastLoopT = now || 0;
    stepTilt(dt);                                           // writes styles,
    for (const c of ctxs) if (c.glued) maintainWindow(c);   // writes styles,
    collect();                                              // then reads the geometry
    // By time and not by frame count, so that a 120 Hz screen does not do the work twice. The 2 ms
    // of slack keep a 60 Hz screen on every second frame.
    const texMs = 16.6 * FRAME.texEveryNFrames * 2 - 2;
    const texTick = (now || 0) - lastTexT >= texMs;
    if (texTick) { lastTexT = now || 0; updateTextures(getSources()); }
    for (const c of ctxs) {
      if (c.geomChanged) c.dirty = true;
      // A scroll moves the canvas over the background.
      if (c.glued && (c.originX !== c.lastOx || c.originY !== c.lastOy)) c.dirty = true;
      if (c.dirty) { c.dirty = false; c.draw(); }
    }
  }

  for (const c of ctxs) c.paintTexture();   // white, until the first texture is ready
  loop();
  document.documentElement.classList.add('glass-3d');

  return {
    pause(on) {
      if (on === paused) return;
      paused = on;
      if (!on) requestAnimationFrame(loop);
    },
  };
}
