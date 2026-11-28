// Light shafts in the air around the bulb. Appended to common.glsl by
// main.ts, which also #defines MEDIUM (the radius of the lit air).

float lampVisible(vec3 q, vec3 l) {
  vec2 s = sphere(q, l, uHull);
  if (s.y < 0.0) return 1.0;            // the way to the lamp misses the bulb entirely
  float t = max(s.x, 0.0);
  for (int i = 0; i < 14; i++) {
    float d = bulb(q + l * t);
    if (d < 0.004) return 0.0;
    t += d;
    if (t > s.y) break;
  }
  return 1.0;
}

void main() {
  vec2 uv;
  vec3 ro, rd;
  float pixel;
  cameraRay(gl_FragCoord.xy, uv, ro, rd, pixel);

  vec2 air = sphere(ro, rd, MEDIUM);
  if (air.y < 0.0) { gl_FragColor = vec4(0.0); return; }
  vec4 trap;
  float vein, steps;
  float surface = march(ro, rd, pixel, trap, vein, steps);
  float t0 = max(air.x, 0.0);
  float t1 = surface > 0.0 ? min(air.y, surface) : air.y;
  if (t1 <= t0) { gl_FragColor = vec4(0.0); return; }

  const int N = 14;
  vec3 key = normalize(uCamRot * uLightDir);
  // Offset each pixel's samples differently, so the steps do not show as bands.
  float jitter = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  float dt = (t1 - t0) / float(N);
  float sum = 0.0;
  for (int i = 0; i < N; i++) {
    vec3 q = ro + rd * (t0 + (float(i) + jitter) * dt);
    // The air thins out towards the edge of its sphere.
    float thickness = 1.0 - smoothstep(1.0, 0.92 * MEDIUM, length(q));
    if (thickness > 0.0) sum += lampVisible(q, key) * thickness * dt;
  }
  // Scattering is strongest when looking towards the lamp.
  float g = 0.55;
  float phase = (1.0 - g * g) / pow(1.0 + g * g - 2.0 * g * dot(rd, key), 1.5);
  float amount = sum * phase;
  gl_FragColor = vec4(amount == amount ? min(amount, 100.0) : 0.0, 0.0, 0.0, 1.0);
}
