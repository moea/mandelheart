// Depth of field.

uniform sampler2D tDiffuse;
uniform vec2 uPixel;
uniform float uFocus;
uniform float uAperture;
uniform float uMaxBlur;
varying vec2 vUv;

float blurSize(float depth) {
  return min(abs(depth - uFocus) / uFocus * uAperture, uMaxBlur);
}

void main() {
  vec4 centre = texture2D(tDiffuse, vUv);
  float centreSize = blurSize(centre.a);
  vec3 color = centre.rgb;
  float total = 1.0;
  float radius = 1.0;
  for (float angle = 0.0; radius < uMaxBlur; angle += 2.39996323) {
    vec4 s = texture2D(tDiffuse, vUv + vec2(cos(angle), sin(angle)) * uPixel * radius);
    float size = blurSize(s.a);
    // Something behind this pixel must not smear over it more than this
    // pixel is itself blurred.
    if (s.a > centre.a) size = min(size, centreSize * 2.0);
    color += mix(color / total, s.rgb, smoothstep(radius - 0.5, radius + 0.5, size));
    total += 1.0;
    radius += 1.5 / radius;
  }
  gl_FragColor = vec4(color / total, 1.0);
}
