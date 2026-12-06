// WebGL2 renderer for the rain scene. Three draws a frame: the wet mask (only while a wipe is
// refilling), the pane as one full-screen triangle, and every drop as one instanced quad.
import { MAX_INSTANCES, MAX_WIPES, REFILL_MS, type RainSim } from './sim';
import { BACKGROUND_FS, DROPS_FS, DROPS_VS, FULLSCREEN_VS, MASK_FS } from './shaders';

/** Images painted once by the scene: the city sharp and blurred (screen-sized) and the condensation tile. */
export interface RainImages { sharp: TexImageSource; blur: TexImageSource; micro: TexImageSource }
/** width/height in CSS px; scale is canvas px per CSS px; microTile is the tile's side in CSS px. */
export interface RainGlSize { width: number; height: number; scale: number; microTile: number }
export interface RainGl {
  draw(sim: RainSim): void;
  dispose(): void; // deletes the GL objects; the context itself stays
}

const UNIT_BLUR = 0, UNIT_MICRO = 1, UNIT_MASK = 2, UNIT_SHARP = 3;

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
  // Each texture keeps its own unit for the scene's lifetime, so frames never rebind.
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  const blurTex = upload(UNIT_BLUR, images.blur, gl.CLAMP_TO_EDGE, false);
  const microTex = upload(UNIT_MICRO, images.micro, gl.REPEAT, false);
  // Drops show the sharp city shrunk five times; mipmaps keep its lights from shimmering.
  const sharpTex = upload(UNIT_SHARP, images.sharp, gl.CLAMP_TO_EDGE, true);
  const maskTex = texture(UNIT_MASK, gl.CLAMP_TO_EDGE, false);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R8, mw, mh);
  const fbo = gl.createFramebuffer()!;
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, maskTex, 0);
  gl.clearColor(1, 1, 1, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);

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

  const triVao = gl.createVertexArray()!;
  gl.bindVertexArray(triVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, triBuf);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  const dropVao = gl.createVertexArray()!;
  gl.bindVertexArray(dropVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.bindBuffer(gl.ARRAY_BUFFER, dropBuf);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0);
  gl.vertexAttribDivisor(1, 1);
  gl.bindVertexArray(null);

  const maskProg = program(gl, FULLSCREEN_VS, MASK_FS);
  const bgProg = program(gl, FULLSCREEN_VS, BACKGROUND_FS);
  const dropProg = program(gl, DROPS_VS, DROPS_FS);
  const loc = (p: WebGLProgram, name: string) => gl.getUniformLocation(p, name);
  const px = W / cw;
  gl.useProgram(maskProg);
  gl.uniform2f(loc(maskProg, 'u_size'), W, H);
  const uWipes = loc(maskProg, 'u_wipes'), uCount = loc(maskProg, 'u_count');
  gl.useProgram(bgProg);
  gl.uniform2f(loc(bgProg, 'u_size'), W, H);
  gl.uniform1f(loc(bgProg, 'u_microTile'), size.microTile);
  gl.uniform1i(loc(bgProg, 'u_blur'), UNIT_BLUR);
  gl.uniform1i(loc(bgProg, 'u_micro'), UNIT_MICRO);
  gl.uniform1i(loc(bgProg, 'u_mask'), UNIT_MASK);
  const uFlash = loc(bgProg, 'u_flash');
  gl.useProgram(dropProg);
  gl.uniform2f(loc(dropProg, 'u_size'), W, H);
  gl.uniform1f(loc(dropProg, 'u_px'), px);
  gl.uniform1i(loc(dropProg, 'u_sharp'), UNIT_SHARP);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

  const wipeData = new Float32Array(MAX_WIPES * 4);
  let maskFogged = true; // the mask holds no wipe

  return {
    draw(sim) {
      const n = Math.min(sim.wipes.length, MAX_WIPES);
      if (n > 0 || !maskFogged) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.viewport(0, 0, mw, mh);
        if (n > 0) {
          for (let i = 0; i < n; i++) {
            const w = sim.wipes[i];
            wipeData[i * 4] = w.x; wipeData[i * 4 + 1] = w.y; wipeData[i * 4 + 2] = w.r;
            wipeData[i * 4 + 3] = Math.min(1, w.age / REFILL_MS);
          }
          gl.useProgram(maskProg);
          gl.uniform4fv(uWipes, wipeData);
          gl.uniform1i(uCount, n);
          gl.bindVertexArray(triVao);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
        } else {
          gl.clearColor(1, 1, 1, 1);
          gl.clear(gl.COLOR_BUFFER_BIT);
        }
        maskFogged = n === 0;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      }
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
      for (const p of [maskProg, bgProg, dropProg]) gl.deleteProgram(p);
      for (const t of [blurTex, microTex, sharpTex, maskTex]) gl.deleteTexture(t);
      for (const b of [triBuf, quadBuf, dropBuf]) gl.deleteBuffer(b);
      gl.deleteVertexArray(triVao);
      gl.deleteVertexArray(dropVao);
      gl.deleteFramebuffer(fbo);
    },
  };
}
