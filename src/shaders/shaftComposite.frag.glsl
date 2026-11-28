// Adds the low-resolution light shafts to the picture.

uniform sampler2D tDiffuse;
uniform sampler2D tShafts;
uniform vec2 uTexel;
uniform float uStrength;
uniform float uDark;
varying vec2 vUv;
void main() {
  vec4 base = texture2D(tDiffuse, vUv);
  // Average a 3x3 block of the low-resolution shafts: that removes the
  // per-pixel sample offsets.
  float s = 0.0;
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      s += texture2D(tShafts, vUv + vec2(float(i), float(j)) * uTexel).r;
    }
  }
  float amount = uStrength * 0.035 * s / 9.0;
  vec3 lit = base.rgb + vec3(1.0, 0.82, 0.7) * amount * 1.6;
  vec3 tinted = mix(base.rgb, vec3(1.0, 0.42, 0.36), 1.0 - exp(-1.4 * amount));
  gl_FragColor = vec4(mix(tinted, lit, uDark), base.a);
}
