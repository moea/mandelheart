// The bulb itself: shading for the surface found by the ray march.
// Appended to common.glsl by main.ts.

uniform float uShadows;
uniform float uSubsurface;
uniform float uDensity;
uniform float uGlow;
uniform float uTone;
uniform float uVeins;
uniform float uHaze;
uniform float uOrbit;     // distance from the camera to the point it orbits
uniform float uFocus;     // distance that is in focus
uniform float uWet;
uniform float uPulse;
uniform float uDark;
uniform int uAA;

vec3 normalAt(vec3 p, float h) {
  const vec2 k = vec2(1.0, -1.0);
  return normalize(k.xyy * bulb(p + k.xyy * h) + k.yyx * bulb(p + k.yyx * h) +
                   k.yxy * bulb(p + k.yxy * h) + k.xxx * bulb(p + k.xxx * h));
}

// How much of the light reaches p: march towards it and note how nearly the
// ray grazes the surface on the way.
float shadow(vec3 p, vec3 l, float start) {
  float lit = 1.0;
  float t = start;
  for (int i = 0; i < 32; i++) {
    vec3 q = p + l * t;
    if (leftHull(q, l)) break;   // nothing more can be in the way
    float d = bulb(q);
    lit = min(lit, 6.0 * d / t);
    if (lit < 0.01) break;
    t += clamp(d, start * 0.5, 0.25);
  }
  return clamp(lit, 0.0, 1.0);
}

// Subsurface scattering, approximately. Step from p towards the light and
// measure what fraction of the way is inside the solid. Light is absorbed
// along that stretch, green and blue faster than red, so thin parts glow
// pale and thicker parts deep red, as wax or a petal does.
vec3 transmit(vec3 p, vec3 l, float range) {
  const int N = 14;
  float h = range / float(N);
  float inside = 0.0;
  for (int i = 0; i < N; i++) {
    vec3 q = p + l * (float(i) + 0.5) * h;
    if (leftHull(q, l)) break;   // the rest of the way is open air
    float d = bulb(q);
    inside += 1.0 - smoothstep(0.0, 0.5 * h, d);   // the estimate is <= 0 inside
  }
  return exp(-uDensity * vec3(0.3, 1.0, 0.8) * inside / float(N));
}

// How open the surroundings of p are, sampled a few steps out along the normal.
float occlusion(vec3 p, vec3 n, float scale) {
  float occ = 0.0;
  float weight = 1.0;
  for (int i = 0; i < 5; i++) {
    float h = scale * (0.3 + 3.0 * float(i));
    occ += (h - bulb(p + n * h)) * weight / scale;
    weight *= 0.75;
  }
  return clamp(1.0 - 0.12 * occ, 0.0, 1.0);
}

vec3 background(vec2 uv) {
  float t = smoothstep(0.0, 0.95, length(uv));
  vec3 light = pow(mix(vec3(0.9), vec3(0.72), t), vec3(2.2));
  vec3 dark = pow(mix(vec3(0.165, 0.11, 0.18), vec3(0.03, 0.022, 0.04), t), vec3(2.2));
  return mix(light, dark, uDark);
}

// How much of a rectangular light, centred on "towards" (camera space) with
// the given half-width and half-height, the direction r points at.
float softbox(vec3 r, vec3 towards, float halfW, float halfH) {
  float along = dot(r, towards);
  if (along <= 0.0) return 0.0;
  vec3 right = normalize(cross(vec3(0.0, 1.0, 0.0), towards));
  vec3 up = cross(towards, right);
  vec2 q = vec2(dot(r, right), dot(r, up)) / along;
  return smoothstep(halfW, 0.85 * halfW, abs(q.x)) * smoothstep(halfH, 0.85 * halfH, abs(q.y));
}

// The glow that goes with each beat: the same rhythm as throb(), but softer
// and slightly later, like a flush after the squeeze.
float heartbeat(float phase) {
  float x = fract(phase);
  float a = (x - 0.14) / 0.10;
  float b = (x - 0.36) / 0.11;
  return exp(-a * a) + 0.55 * exp(-b * b);
}

// Linear colour, with distance from the camera in alpha.
vec4 render(vec2 fragCoord) {
  vec2 uv;
  vec3 ro, rd;
  float pixel;
  cameraRay(fragCoord, uv, ro, rd, pixel);

  vec4 trap;
  float vein = 1e9;
  float steps = 0.0;
  float t = march(ro, rd, pixel, trap, vein, steps);
  vec3 bg = background(uv);
  if (t < 0.0) return vec4(bg, uFocus);

  float eps = max(pixel * t * uDetail, uMinEps);   // never finer than floats can resolve
  vec3 p = ro + rd * t;
  vec3 n = normalAt(p, eps * 0.5);
  if (!(dot(n, n) > 0.5)) n = -rd;   // no usable gradient here
  float radius = length(p);

  // Colour from the orbit: pale pink on the open lobes, deeper rose and
  // plum in the folds, a little warm cream where the orbit hugged an axis.
  vec3 albedo = mix(vec3(0.86, 0.10, 0.34), vec3(1.0, 0.70, 0.76), smoothstep(0.25, 1.0, sqrt(trap.w)));
  albedo = mix(albedo, vec3(1.0, 0.84, 0.70), 0.4 * smoothstep(0.15, 0.7, trap.y));
  albedo = mix(albedo, vec3(0.45, 0.04, 0.30), 0.3 * (1.0 - smoothstep(0.0, 0.25, trap.x)));
  albedo = pow(albedo, vec3(2.2));   // the colours above are as seen on screen

  vec3 key = normalize(uCamRot * uLightDir);   // fixed relative to the camera
  vec3 lightColor = vec3(1.0, 0.95, 0.9) * 2.4;
  float nl = dot(n, key);
  float diff = max(nl, 0.0);
  float lit = uShadows > 0.5 && diff > 0.0 ? shadow(p, key, eps * 4.0) : 1.0;
  float occ = occlusion(p, n, eps * 3.0);
  // Rays that needed many steps were skimming through crevices.
  occ *= mix(1.0, 0.6, smoothstep(30.0, 180.0, steps));

  // Tonal variation with depth. Colour runs from deep plum near the centre
  // of the bulb, through rose, to pale peach at the outermost tips; the
  // orbit colouring above survives as lighter and darker detail on top.
  // Folds, where the surroundings are closed in, shift towards violet.
  float radial = smoothstep(0.45, 1.15, radius);
  vec3 tone = radial < 0.5
    ? mix(vec3(0.36, 0.05, 0.24), vec3(0.92, 0.24, 0.42), radial * 2.0)
    : mix(vec3(0.92, 0.24, 0.42), vec3(1.0, 0.84, 0.78), radial * 2.0 - 1.0);
  float detail = clamp(dot(albedo, vec3(1.0 / 3.0)) / 0.42, 0.6, 1.3);
  albedo = mix(albedo, pow(tone, vec3(2.2)) * detail, uTone);
  albedo = mix(albedo, pow(vec3(0.34, 0.07, 0.38), vec3(2.2)), 0.55 * uTone * (1.0 - occ));

  // Veins: thin dark branching lines.
  float veinMask = (1.0 - smoothstep(0.0, 0.035, vein)) * uVeins;
  albedo = mix(albedo, pow(vec3(0.40, 0.02, 0.15), vec3(2.2)), 0.8 * veinMask);

  // Wet things are darker and more saturated than dry ones.
  albedo = mix(albedo, pow(albedo, vec3(1.35)), 0.8 * clamp(uWet, 0.0, 1.0));

  occ = mix(0.12, 1.0, occ);   // keep some light in the deepest folds

  // The pulse travels outward from the centre, so it reaches the tips late.
  float beat = heartbeat(uBeat - 0.3 * radius) * uPulse;
  vec3 inner = pow(vec3(1.0, 0.32, 0.4), vec3(2.2));

  vec3 direct = albedo * lightColor * diff * lit;
  vec3 glow = vec3(0.0);
  if (uSubsurface > 0.5) {
    // The depth light can travel is tied to how close the camera is, so
    // thin features glow at every zoom level, not only from far away.
    float range = min(0.6, 0.35 * t);
    // Lit side: start just outside, to see what nearby material the light
    // came through. Far side: start just inside, to measure this part.
    // A point squarely facing the lamp and not in shadow needs neither.
    vec3 through = nl > 0.4 && lit > 0.97
      ? vec3(1.0)
      : transmit(p + n * eps * (nl > 0.0 ? 2.0 : -2.0), key, range);
    // In shadow, what arrives is the light that made it through.
    direct = albedo * lightColor * diff * mix(through, vec3(1.0), lit);
    // Light leaving on the side away from the lamp, wrapping a little past
    // the terminator, and strongest when looking towards the lamp.
    float away = clamp(0.4 - nl, 0.0, 1.0);
    float towardsLamp = pow(max(dot(rd, key), 0.0), 3.0);
    glow = inner * lightColor * through * away * (0.5 + 1.5 * towardsLamp) * uGlow;
    glow *= 1.0 + 0.5 * beat;   // thin parts flush with each beat
  }

  // Light from inside: it wells up in the deep folds near the core and runs
  // along the veins.
  float core = pow(1.0 - smoothstep(0.25, 1.05, radius), 1.5);
  glow += inner * (1.6 * core + 0.9 * veinMask) * beat;

  float sky = 0.5 + 0.5 * dot(n, uCamRot[1]);
  float facing = max(dot(n, -rd), 0.0);
  float rim = pow(1.0 - facing, 3.0);

  // Ambient light from the sky, plus a soft fill from the camera so the
  // near side keeps its form when the lamp is behind the bulb.
  vec3 color = direct + glow + albedo * (0.2 + 0.36 * sky + 0.3 * facing) * occ;
  color += albedo * rim * 0.35 * occ;

  // Wet surface. Water lies over the fine texture as a smooth film, so its
  // reflections come from a smoother normal than the shading underneath and
  // stay crisp. What it reflects: two studio softboxes (their sharp-edged
  // shapes are what reads as "wet"), the lamp as a hard glint, and a bright
  // sky over a dark floor. Like any water surface it reflects weakly face
  // on and strongly at grazing angles.
  vec3 film = normalAt(p, eps * 5.0);
  film = dot(film, film) > 0.5 ? normalize(mix(n, film, 0.75)) : n;
  vec3 refl = reflect(rd, film);
  vec3 r = refl * uCamRot;   // the reflected direction in camera space
  float fresnel = 0.03 + 0.97 * pow(1.0 - max(dot(film, -rd), 0.0), 5.0);
  vec3 reflection = mix(vec3(0.16, 0.12, 0.14), vec3(0.95, 0.93, 0.96), smoothstep(-0.3, 0.8, r.y)) * 0.6
                  + vec3(3.5) * softbox(r, normalize(vec3(0.5, 0.65, 0.6)), 0.26, 0.16)
                  + vec3(2.0, 1.9, 2.1) * softbox(r, normalize(vec3(-0.7, 0.2, 0.5)), 0.10, 0.30)
                  + vec3(12.0) * pow(max(dot(refl, key), 0.0), 600.0) * lit;
  color += uWet * reflection * (fresnel + 0.1) * mix(0.5, 1.0, occ);

  // Haze: surfaces well beyond the point the camera orbits fade towards the
  // background, which separates near layers from far ones.
  color = mix(color, bg, 0.6 * uHaze * smoothstep(0.75 * uOrbit, 1.5 * uOrbit, t));
  // Last line of defence against invalid values reaching the blur passes.
  if (any(isnan(color)) || any(isinf(color))) color = bg;
  return vec4(clamp(color, 0.0, 40.0), t);
}

void main() {
  vec4 result = vec4(0.0);
  for (int j = 0; j < uAA; j++) {
    for (int i = 0; i < uAA; i++) {
      vec2 o = (vec2(float(i), float(j)) + 0.5) / float(uAA) - 0.5;
      result += render(gl_FragCoord.xy + o);
    }
  }
  gl_FragColor = result / float(uAA * uAA);
}
