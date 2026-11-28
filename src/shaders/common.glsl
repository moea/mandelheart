// Shared by the bulb and light-shaft passes: the distance estimate, the
// heartbeat warp, the ray march and the camera ray.
// BAILOUT is #defined by main.ts.

precision highp float;

uniform vec2 uResolution;
uniform vec3 uCamPos;
uniform mat3 uCamRot;
uniform float uTanHalfFov;
uniform float uPower;
uniform int uIterations;
uniform float uDetail;
uniform vec2 uBreath;
uniform vec3 uLightDir;   // towards the lamp, in camera space
uniform float uHull;      // radius of a sphere that contains the bulb
uniform float uMinEps;    // smallest surface threshold
uniform float uBeat;      // heartbeat clock, in beats
uniform float uThrob;     // how far the bulb squeezes on each beat

// The motion of a heartbeat: a sharp strong contraction ("lub"), a smaller
// one just after ("dub"), then rest. "phase" is in beats.
float throb(float phase) {
  float x = fract(phase);
  float a = (x - 0.10) / 0.07;
  float b = (x - 0.30) / 0.08;
  return exp(-a * a) + 0.5 * exp(-b * b);
}

// Moves a query point to where it would be in the relaxed bulb, and returns
// the factor by which distances there must be scaled back. On each beat the
// bulb squeezes towards its centre, the outer parts a moment after the
// core, and wrings slightly about its axis, as a heart does.
float beatWarp(inout vec3 pos) {
  if (uThrob <= 0.0) return 1.0;
  float squeeze = throb(uBeat - 0.15 * length(pos));
  float scale = 1.0 - uThrob * squeeze;
  pos /= scale;
  float angle = -1.5 * uThrob * squeeze * pos.z;
  float c = cos(angle), s = sin(angle);
  pos.xy = vec2(c * pos.x - s * pos.y, s * pos.x + c * pos.y);
  return scale * 0.92;   // the warp is not rigid, so step a little short
}

const int MAX_STEPS = 220;

// Distance estimate: iterate z -> z^p + c in spherical coordinates, where c
// is the point itself, tracking the running derivative dr.
//   trap: how close the orbit came to the axis planes and the origin (colour)
//   vein: how close it came to two of the axes. The points whose orbits
//         touch an axis form thin branching curves on the surface.
// uBreath nudges the angles, which makes the whole surface undulate.
float bulbCore(vec3 pos, float p, out vec4 trap, out float vein) {
  vec3 c = pos;
  vec3 z = pos;
  float dr = 1.0;
  float r = length(z);
  trap = vec4(abs(z), dot(z, z));
  vein = 1e9;
  bool escaped = false;
  for (int i = 0; i < uIterations; i++) {
    if (r > BAILOUT) { escaped = true; break; }
    float theta = acos(clamp(z.z / max(r, 1e-12), -1.0, 1.0)) * p + uBreath.x;
    float phi = atan(z.y, z.x) * p + uBreath.y;
    float rp = pow(r, p - 1.0);
    dr = rp * p * dr + 1.0;
    z = rp * r * vec3(sin(theta) * cos(phi), sin(theta) * sin(phi), cos(theta)) + c;
    r = length(z);
    trap = min(trap, vec4(abs(z), dot(z, z)));
    vein = min(vein, min(length(z.xz), length(z.yz)));
  }
  // Deep inside, r and dr can both collapse to zero, which would make this
  // 0/0 or infinite; one such value poisons the normal and then, through the
  // blur passes, whole blocks of the picture. Keep it finite.
  float d = 0.5 * log(max(r, 1e-20)) * r / max(dr, 1e-20);
  if (!(d == d)) d = 0.0;
  // Points that never escaped are inside: report that as slightly negative.
  return escaped || r > BAILOUT ? d : clamp(d, -0.01, 0.0);
}

// The same without the colour bookkeeping, for the many queries that only
// need a distance (normals, shadows, scattering, shafts).
float bulbCore(vec3 pos, float p) {
  vec3 c = pos;
  vec3 z = pos;
  float dr = 1.0;
  float r = length(z);
  bool escaped = false;
  for (int i = 0; i < uIterations; i++) {
    if (r > BAILOUT) { escaped = true; break; }
    float theta = acos(clamp(z.z / max(r, 1e-12), -1.0, 1.0)) * p + uBreath.x;
    float phi = atan(z.y, z.x) * p + uBreath.y;
    float rp = pow(r, p - 1.0);
    dr = rp * p * dr + 1.0;
    z = rp * r * vec3(sin(theta) * cos(phi), sin(theta) * sin(phi), cos(theta)) + c;
    r = length(z);
  }
  float d = 0.5 * log(max(r, 1e-20)) * r / max(dr, 1e-20);
  if (!(d == d)) d = 0.0;
  return escaped || r > BAILOUT ? d : clamp(d, -0.01, 0.0);
}

// The bulb. Note that between whole powers the surface has a seam down one
// side (the half-plane y = 0, x < 0): around the axis a power-6 map winds six
// times and a power-7 map seven, and nothing in between can close up. It is
// the price of sweeping the power smoothly.
float bulb(vec3 pos, out vec4 trap, out float vein) {
  float beatScale = beatWarp(pos);
  return bulbCore(pos, uPower, trap, vein) * beatScale;
}

float bulb(vec3 pos) {
  float beatScale = beatWarp(pos);
  return bulbCore(pos, uPower) * beatScale;
}

// True once a ray from p along dir has left the sphere containing the bulb
// for good, so marching it further is pointless.
bool leftHull(vec3 p, vec3 dir) {
  return dot(p, p) > uHull * uHull && dot(p, dir) > 0.0;
}

// Distances along the ray at which it enters and leaves a sphere at the origin.
vec2 sphere(vec3 ro, vec3 rd, float radius) {
  float b = dot(ro, rd);
  float h = b * b - dot(ro, ro) + radius * radius;
  if (h < 0.0) return vec2(-1.0);
  h = sqrt(h);
  return vec2(-b - h, -b + h);
}

// Returns the distance to the surface, or -1 for a miss. A hit is declared
// once the surface is closer than about a pixel at that distance, so the
// level of detail follows the camera.
float march(vec3 ro, vec3 rd, float pixel, out vec4 trap, out float vein, out float steps) {
  vec2 span = sphere(ro, rd, uHull);
  if (span.y < 0.0) return -1.0;
  float t = max(span.x, 0.0);
  for (int i = 0; i < MAX_STEPS; i++) {
    float d = bulb(ro + rd * t, trap, vein);
    if (d < max(pixel * t * uDetail, uMinEps)) {
      steps = float(i);
      return t;
    }
    t += d;
    if (t > span.y) break;
  }
  return -1.0;
}

void cameraRay(vec2 fragCoord, out vec2 uv, out vec3 ro, out vec3 rd, out float pixel) {
  uv = (fragCoord - 0.5 * uResolution) / uResolution.y;
  rd = normalize(uCamRot * vec3(uv * 2.0 * uTanHalfFov, -1.0));
  ro = uCamPos;
  pixel = 2.0 * uTanHalfFov / uResolution.y;
}
