// GLSL ES 3.00 sources for the rain renderer. Positions are CSS px with the origin at the top left.
// highp throughout: positions reach a few thousand px, beyond what half floats resolve.

/** One triangle covering the screen; v_pos is the CSS px position. */
export const FULLSCREEN_VS = `#version 300 es
layout(location = 0) in vec2 a_pos;
uniform vec2 u_size;
out vec2 v_pos;
void main() {
  v_pos = vec2(a_pos.x * 0.5 + 0.5, 0.5 - a_pos.y * 0.5) * u_size;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

// Wet mask: 1 where the pane is fogged, lower where a wipe or a sliding drop cleared it. It persists
// between frames in two textures: each frame copies the last one, recovered towards 1, into the other,
// then stamps the clearings with a MIN blend.

/** Recovery: a cleared texel refills linearly in REFILL_MS. */
export const RECOVER_FS = `#version 300 es
precision highp float;
uniform sampler2D u_prev;
uniform float u_gain; // dt / REFILL_MS
uniform uint u_seed;  // changes every frame
out vec4 o;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  // The texture has 8 bits: round the gain up or down at random so its average stays exact at any
  // frame rate (plain rounding would refill in 4.3 s at 60 Hz and 2.8 s at 30 Hz).
  uint h = uint(p.x) * 1973u + uint(p.y) * 9277u + u_seed * 26699u;
  h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
  h = (h ^ (h >> 12u)) * 0x297a2d39u;
  h ^= h >> 15u;
  float inc = floor(u_gain * 255.0 + float(h & 0xffffu) / 65536.0) / 255.0;
  o = vec4(min(1.0, texelFetch(u_prev, p, 0).r + inc), 0.0, 0.0, 1.0);
}`;

/** One quad per clearing: a capsule from (x, y - len) to (x, y) with radius r; a wipe has len 0. */
export const STAMP_VS = `#version 300 es
layout(location = 0) in vec2 a_corner; // -1..1
layout(location = 1) in vec4 a_seg;    // x, y, r, len (CSS px)
layout(location = 2) in vec2 a_val;    // wipe: (refill fraction, 0); sliding drop: (0, px moved per 60 Hz frame)
uniform vec2 u_size;
uniform float u_texel; // CSS px per mask texel
out vec2 v_p;          // CSS px from (x, y)
flat out vec4 v_seg;
flat out vec2 v_val;
void main() {
  float r = a_seg.z + 2.0 + u_texel;
  v_p = mix(vec2(-r, -a_seg.w - r), vec2(r), a_corner * 0.5 + 0.5);
  v_seg = a_seg;
  v_val = a_val;
  vec2 p = (a_seg.xy + v_p) / u_size;
  gl_Position = vec4(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
}`;

export const STAMP_FS = `#version 300 es
precision highp float;
uniform float u_texel;
in vec2 v_p;
flat in vec4 v_seg;
flat in vec2 v_val;
out vec4 o;
void main() {
  float r = v_seg.z;
  float d = length(vec2(v_p.x, v_p.y - clamp(v_p.y, -v_seg.w, 0.0)));
  float m;
  if (v_val.y > 0.0) {
    // The 2D scene erased a circle of the drop's 0.95 r at 38% on every 60 Hz frame, so a point at
    // distance d from the path lost 38% per frame for chord(d) / step frames. Half a texel is taken
    // off d so narrow paths still reach texel centres.
    float e = max(d - 0.5 * u_texel, 0.0);
    m = pow(0.62, 2.0 * sqrt(max(r * r - e * e, 0.0)) / v_val.y);
  } else {
    m = mix(1.0, v_val.x, 1.0 - smoothstep(r - 1.5, r + 1.5, d));
  }
  o = vec4(m, 0.0, 0.0, 1.0);
}`;

/** Pass 1: blurred city, lightning, condensation where the pane is wet, and a sheen at the top left. */
export const BACKGROUND_FS = `#version 300 es
precision highp float;
uniform sampler2D u_blur;
uniform sampler2D u_micro; // premultiplied, repeats every u_microTile CSS px
uniform sampler2D u_mask;  // rendered, so its rows run bottom-up
uniform vec2 u_size;
uniform float u_microTile;
uniform float u_flash;
in vec2 v_pos;
out vec4 o;
void main() {
  vec2 uv = v_pos / u_size;
  vec3 c = texture(u_blur, uv).rgb;
  c = mix(c, vec3(190.0, 200.0, 255.0) / 255.0, u_flash * 0.42);
  vec4 m = texture(u_micro, v_pos / u_microTile) * texture(u_mask, vec2(uv.x, 1.0 - uv.y)).r;
  c = m.rgb + c * (1.0 - m.a);
  // White at 7% in the top-left corner, gone halfway along (0, 0) -> (0.6 W, H).
  vec2 g = vec2(0.6, 1.0) * u_size;
  float t = dot(v_pos, g) / dot(g, g);
  c = mix(c, vec3(1.0), 0.07 * clamp(1.0 - t * 2.0, 0.0, 1.0));
  o = vec4(c, 1.0);
}`;

/** Pass 2: one quad per drop, sized for the drop, its shadow below and a pixel of antialiasing. */
export const DROPS_VS = `#version 300 es
layout(location = 0) in vec2 a_corner; // -1..1
layout(location = 1) in vec4 a_drop;   // x, y, r, kind
uniform vec2 u_size;
uniform float u_px; // CSS px per canvas pixel
out vec2 v_local;   // CSS px from the drop's centre
flat out vec4 v_drop;
void main() {
  vec2 h = vec2(1.05, 1.4) * a_drop.z + 0.5 + 2.0 * u_px;
  v_local = a_corner * h;
  v_drop = a_drop;
  vec2 p = (a_drop.xy + v_local) / u_size;
  gl_Position = vec4(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
}`;

export const DROPS_FS = `#version 300 es
precision highp float;
uniform sampler2D u_sharp;
uniform vec2 u_size;
uniform float u_px;
in vec2 v_local;
flat in vec4 v_drop;
out vec4 o; // premultiplied

vec4 over(vec4 dst, vec4 src) { return src + dst * (1.0 - src.a); }

// Coverage of an axis-aligned ellipse at p, antialiased over one canvas pixel.
float ellipse(vec2 p, vec2 c, vec2 rad) {
  vec2 q = (p - c) / rad;
  float k = length(q);
  float d = (k - 1.0) / max(length(q / rad) / max(k, 1e-4), 1e-4); // first-order distance to the edge
  return clamp(0.5 - d / u_px, 0.0, 1.0);
}

// Position 0..1 of p in a canvas radial gradient from circle (c0, r0) to circle (c1, r1),
// where the first circle lies inside the second.
float radial(vec2 p, vec2 c0, float r0, vec2 c1, float r1) {
  vec2 cd = c1 - c0, pd = p - c0;
  float dr = r1 - r0;
  float a = dot(cd, cd) - dr * dr;
  float b = dot(pd, cd) + r0 * dr;
  float c = dot(pd, pd) - r0 * r0;
  return clamp((b - sqrt(max(b * b - a * c, 0.0))) / a, 0.0, 1.0);
}

void main() {
  vec2 p = v_local;
  float r = v_drop.z;
  if (v_drop.w < 0.5) {
    // Tiny drop: a dark dot with a light dot up-left.
    vec4 c = vec4(0.0, 0.0, 10.0 / 255.0, 1.0) * 0.35 * ellipse(p, vec2(0.0, 0.3), vec2(r));
    o = over(c, vec4(230.0 / 255.0, 235.0 / 255.0, 1.0, 1.0) * 0.55 * ellipse(p, vec2(-0.2, -0.25), vec2(r * 0.55)));
    return;
  }
  float ry = r * 1.12;
  vec4 c = vec4(0.0, 0.0, 8.0 / 255.0, 1.0) * 0.32 * ellipse(p, vec2(0.0, r * 0.25), vec2(r * 1.02, ry));
  // The lens shows the sharp city from a square five radii wide around it, upside down.
  float s = min(r * 5.0, min(u_size.x, u_size.y) * 0.5);
  vec2 s0 = clamp(v_drop.xy - s, vec2(0.0), u_size - 2.0 * s);
  vec2 f = vec2((p.x + r) / (2.0 * r), (ry - p.y) / (2.0 * ry));
  vec3 lens = texture(u_sharp, (s0 + f * 2.0 * s) / u_size).rgb;
  float t = radial(p, vec2(-0.25 * r, -0.3 * r), 0.2 * r, vec2(0.0), 1.05 * r);
  float rim = t < 0.75 ? 0.08 * t / 0.75 : mix(0.08, 0.45, (t - 0.75) / 0.25);
  lens = mix(lens, vec3(0.0, 0.0, 20.0 / 255.0), rim);
  lens = mix(lens, vec3(1.0), 0.18 * ellipse(p, vec2(0.1 * r, 0.55 * ry), vec2(0.5 * r, 0.22 * ry)));
  c = over(c, vec4(lens, 1.0) * ellipse(p, vec2(0.0), vec2(r, ry)));
  // Glint up-left, its long axis turned by -0.5 rad.
  vec2 g = mat2(cos(0.5), sin(0.5), -sin(0.5), cos(0.5)) * (p - vec2(-0.35 * r, -0.42 * ry));
  o = over(c, vec4(0.85) * ellipse(g, vec2(0.0), vec2(0.2 * r, 0.14 * r)));
}`;
