// WebGL2 renderer for the rain scene. Each frame: the wet mask (recovered, then stamped with the
// wipes and the sliding drops' paths; skipped once it is all fogged and nothing clears it), the pane
// as one full-screen triangle, and every drop as one instanced quad.
import { MAX_INSTANCES, MAX_WIPES, REFILL_MS, SLIDE, type RainSim } from './sim';
import { BACKGROUND_FS, DROPS_FS, DROPS_VS, FULLSCREEN_VS, RECOVER_FS, STAMP_FS, STAMP_VS } from './shaders';

/** Images painted once by the scene: the city sharp and blurred (screen-shaped) and the condensation tile. */
export interface RainImages { sharp: TexImageSource; blur: TexImageSource; micro: TexImageSource }
/** width/height in CSS px; microTile is the condensation tile's side in CSS px. */
export interface RainGlSize { width: number; height: number; microTile: number }
export interface RainGl {
  draw(sim: RainSim, dtMs: number): void;
  dispose(): void; // deletes the GL objects; the context itself stays
}

const UNIT_BLUR = 0, UNIT_MICRO = 1, UNIT_MASK = 2, UNIT_SHARP = 3;
const STAMP_FLOATS = 6; // x, y, r, len, value, step
/** Time without clearings after which every mask texel is back at 1 (the random rounding needs a margin). */
const SETTLE_MS = REFILL_MS * 1.5;

function program(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const p = gl.createProgram()!;
  const shaders = [[gl.VERTEX_SHADER, vsSrc], [gl.FRAGMENT_SHADER, fsSrc]] as const;
  for (const [type, src] of shaders) {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    gl.attachShader(p, s);
    gl.deleteShader(s); // freed together with the program
  }
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) {
    const logs = gl.getAttachedShaders(p)?.map((s) => gl.getShaderInfoLog(s)).join('\n');
    throw new Error(`rain shader: ${gl.getProgramInfoLog(p)}\n${logs}`);
  }
  return p;
}

export function createRainGl(gl: WebGL2RenderingContext, size: RainGlSize, images: RainImages): RainGl {
  const { width: W, height: H } = size;
  const cw = gl.drawingBufferWidth, ch = gl.drawingBufferHeight;
  const mw = Math.max(1, Math.ceil(cw / 4)), mh = Math.max(1, Math.ceil(ch / 4));

  const texture = (unit: number, wrap: number, mips: boolean): WebGLTexture => {
    const t = gl.createTexture()!;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mips ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    return t;
  };
  const upload = (unit: number, src: TexImageSource, wrap: number, mips: boolean): WebGLTexture => {
    const t = texture(unit, wrap, mips);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
    if (mips) gl.generateMipmap(gl.TEXTURE_2D);
    return t;
  };
  // The images keep their own units for the scene's lifetime; only the mask unit is rebound.
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  const blurTex = upload(UNIT_BLUR, images.blur, gl.CLAMP_TO_EDGE, false);
  const microTex = upload(UNIT_MICRO, images.micro, gl.REPEAT, false);
  // Drops show the sharp city shrunk five times; mipmaps keep its lights from shimmering.
  const sharpTex = upload(UNIT_SHARP, images.sharp, gl.CLAMP_TO_EDGE, true);
  const maskTex: WebGLTexture[] = [];
  const maskFbo: WebGLFramebuffer[] = [];
  for (let i = 0; i < 2; i++) {
    maskTex.push(texture(UNIT_MASK, gl.CLAMP_TO_EDGE, false));
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R8, mw, mh);
    maskFbo.push(gl.createFramebuffer()!);
    gl.bindFramebuffer(gl.FRAMEBUFFER, maskFbo[i]);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, maskTex[i], 0);
    gl.clearColor(1, 1, 1, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  let cur = 1; // the mask texture pass 1 reads; still bound to UNIT_MASK from the loop above

  const buffer = (data: Float32Array | number, usage: number): WebGLBuffer => {
    const b = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, b);
    if (typeof data === 'number') gl.bufferData(gl.ARRAY_BUFFER, data, usage);
    else gl.bufferData(gl.ARRAY_BUFFER, data, usage);
    return b;
  };
  const triBuf = buffer(new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const quadBuf = buffer(new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const dropBuf = buffer(MAX_INSTANCES * 4 * 4, gl.DYNAMIC_DRAW);
  const maxStamps = MAX_WIPES + MAX_INSTANCES;
  const stampBuf = buffer(maxStamps * STAMP_FLOATS * 4, gl.DYNAMIC_DRAW);

  const triVao = gl.createVertexArray()!;
  gl.bindVertexArray(triVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, triBuf);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  const quadVao = (inst: WebGLBuffer, layout: [loc: number, size: number, offset: number][], stride: number): WebGLVertexArrayObject => {
    const v = gl.createVertexArray()!;
    gl.bindVertexArray(v);
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, inst);
    for (const [loc, n, offset] of layout) {
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, n, gl.FLOAT, false, stride, offset);
      gl.vertexAttribDivisor(loc, 1);
    }
    return v;
  };
  const dropVao = quadVao(dropBuf, [[1, 4, 0]], 16);
  const stampVao = quadVao(stampBuf, [[1, 4, 0], [2, 2, 16]], STAMP_FLOATS * 4);
  gl.bindVertexArray(null);

  const recoverProg = program(gl, FULLSCREEN_VS, RECOVER_FS);
  const stampProg = program(gl, STAMP_VS, STAMP_FS);
  const bgProg = program(gl, FULLSCREEN_VS, BACKGROUND_FS);
  const dropProg = program(gl, DROPS_VS, DROPS_FS);
  const loc = (p: WebGLProgram, name: string) => gl.getUniformLocation(p, name);
  gl.useProgram(recoverProg);
  gl.uniform1i(loc(recoverProg, 'u_prev'), UNIT_MASK);
  const uGain = loc(recoverProg, 'u_gain'), uSeed = loc(recoverProg, 'u_seed');
  gl.useProgram(stampProg);
  gl.uniform2f(loc(stampProg, 'u_size'), W, H);
  gl.uniform1f(loc(stampProg, 'u_texel'), W / mw);
  gl.useProgram(bgProg);
  gl.uniform2f(loc(bgProg, 'u_size'), W, H);
  gl.uniform1f(loc(bgProg, 'u_microTile'), size.microTile);
  gl.uniform1i(loc(bgProg, 'u_blur'), UNIT_BLUR);
  gl.uniform1i(loc(bgProg, 'u_micro'), UNIT_MICRO);
  gl.uniform1i(loc(bgProg, 'u_mask'), UNIT_MASK);
  const uFlash = loc(bgProg, 'u_flash');
  gl.useProgram(dropProg);
  gl.uniform2f(loc(dropProg, 'u_size'), W, H);
  gl.uniform1f(loc(dropProg, 'u_px'), W / cw);
  gl.uniform1i(loc(dropProg, 'u_sharp'), UNIT_SHARP);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

  const stamps = new Float32Array(maxStamps * STAMP_FLOATS);
  let quietMs = SETTLE_MS; // time since the last clearing; the mask starts all fogged
  let frame = 0;

  let n = 0; // stamps this frame
  const stamp = (x: number, y: number, r: number, len: number, value: number, step: number): void => {
    const o = n++ * STAMP_FLOATS;
    stamps[o] = x; stamps[o + 1] = y; stamps[o + 2] = r; stamps[o + 3] = len; stamps[o + 4] = value; stamps[o + 5] = step;
  };

  const updateMask = (sim: RainSim, dtMs: number): void => {
    n = 0;
    for (let i = 0; i < Math.min(sim.wipes.length, MAX_WIPES); i++) {
      const w = sim.wipes[i];
      stamp(w.x, w.y, w.r, 0, Math.min(1, w.age / REFILL_MS), 0);
    }
    // A sliding drop clears its path since the last frame, like the 2D scene's per-frame erase.
    for (let i = 0; i < sim.count; i++) {
      if (!(sim.flags[i] & SLIDE)) continue;
      const o = i * 4, r = sim.drops[o + 2];
      stamp(sim.drops[o], sim.drops[o + 1], r * 0.95, sim.vy[i] * dtMs / 1000, 0, (70 + r * 10) / 60);
    }
    quietMs = n > 0 ? 0 : quietMs + dtMs;
    if (quietMs >= SETTLE_MS) return;
    const src = cur, dst = 1 - cur;
    gl.disable(gl.BLEND);
    gl.bindFramebuffer(gl.FRAMEBUFFER, maskFbo[dst]);
    gl.viewport(0, 0, mw, mh);
    gl.activeTexture(gl.TEXTURE0 + UNIT_MASK);
    gl.bindTexture(gl.TEXTURE_2D, maskTex[src]);
    gl.useProgram(recoverProg);
    gl.uniform1f(uGain, dtMs / REFILL_MS);
    gl.uniform1ui(uSeed, frame++ & 0xffff);
    gl.bindVertexArray(triVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (n > 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, stampBuf);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, stamps, 0, n * STAMP_FLOATS);
      gl.enable(gl.BLEND);
      gl.blendEquation(gl.MIN);
      gl.useProgram(stampProg);
      gl.bindVertexArray(stampVao);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, n);
      gl.blendEquation(gl.FUNC_ADD);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, maskTex[dst]);
    cur = dst;
  };

  return {
    draw(sim, dtMs) {
      updateMask(sim, dtMs);
      gl.viewport(0, 0, cw, ch);
      gl.disable(gl.BLEND);
      gl.useProgram(bgProg);
      gl.uniform1f(uFlash, sim.flash);
      gl.bindVertexArray(triVao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (sim.count > 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, dropBuf);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, sim.drops, 0, sim.count * 4);
        gl.enable(gl.BLEND);
        gl.useProgram(dropProg);
        gl.bindVertexArray(dropVao);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, sim.count);
      }
    },
    dispose() {
      for (const p of [recoverProg, stampProg, bgProg, dropProg]) gl.deleteProgram(p);
      for (const t of [blurTex, microTex, sharpTex, ...maskTex]) gl.deleteTexture(t);
      for (const b of [triBuf, quadBuf, dropBuf, stampBuf]) gl.deleteBuffer(b);
      for (const v of [triVao, dropVao, stampVao]) gl.deleteVertexArray(v);
      for (const f of maskFbo) gl.deleteFramebuffer(f);
    },
  };
}
