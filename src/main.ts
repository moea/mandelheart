import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { ShaderPass } from "three/examples/jsm/postprocessing/ShaderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import GUI from "lil-gui";
import commonGLSL from "./shaders/common.glsl?raw";
import bulbBody from "./shaders/bulb.frag.glsl?raw";
import shaftBody from "./shaders/shafts.frag.glsl?raw";
import fullscreenVertex from "./shaders/fullscreen.vert.glsl?raw";
import passVertex from "./shaders/pass.vert.glsl?raw";
import shaftCompositeFragment from "./shaders/shaftComposite.frag.glsl?raw";
import dofFragment from "./shaders/dof.frag.glsl?raw";

// mandelheart: a beating Mandelbulb, drawn by ray marching: there is no mesh. For every pixel a ray
// steps through space, each step as long as a distance estimate says is safe,
// until it lands on the fractal. Because the surface is computed per pixel,
// detail keeps appearing as the camera gets closer.
//
// Frame pipeline:
//   1. light shafts, at a quarter of the resolution
//   2. the bulb itself (colour, with distance from the camera in alpha)
//   3. shafts composited, depth of field, bloom, tone mapping

const settings = {
  // shape
  power: 8,
  animatePower: true, // sweep the power smoothly between powerMin and powerMax
  powerMin: 5,
  powerMax: 9,
  powerSeconds: 90, // one sweep from min to max and back
  breathing: 0.6, // slow undulation of the whole surface
  iterations: 12,
  detail: 1.0, // surface threshold in pixels; smaller is finer and slower
  // light
  shadows: true,
  subsurface: true, // let light pass through thin parts
  density: 14, // how quickly the material absorbs light inside it
  glow: 1.5, // strength of the light that comes out the far side
  lightAngle: 150, // degrees around from the camera; 0 is behind you, 180 is behind the bulb
  lightHeight: 0.5,
  wetness: 1.0, // a film of water: darker, glossier, with crisp reflections
  heartbeat: 0.025, // how far the whole bulb squeezes on each beat (fraction of its size)
  pulse: 0.1, // light from inside, in time with the beat
  pulseSeconds: 1.1, // one heartbeat
  shafts: 0.8, // beams of light in the air around the bulb
  // colour
  tone: 1.0, // colour by depth into the bulb: plum core, rose, pale peach tips
  veins: 0.7,
  haze: 0.5, // fade far surfaces towards the background
  darkBackground: false,
  // finish
  blur: 4, // depth of field strength
  bloom: 0.3,
  quality: Math.min(window.devicePixelRatio, 1.5), // rendered pixels per screen pixel
  autoQuality: true, // lower or raise quality to hold the target frame rate
  targetFps: 50,
  antialias: false, // 4 rays per pixel
  autoRotate: true,
  // testing
  minEps: 1e-4, // smallest surface threshold, in world units
  clearance: 0.08, // how close the camera may get to the surface
  distance: 1.4, // starting camera distance from the centre
  azimuth: 0, // degrees to turn the starting camera position about the vertical axis
  time: -1, // fix the animation clock at this many seconds (for screenshots)
  gui: true,
};

const query = new URLSearchParams(location.search);
for (const key of Object.keys(settings) as (keyof typeof settings)[]) {
  const raw = query.get(key);
  if (raw === null) continue;
  const target = settings as Record<string, number | boolean>;
  if (typeof settings[key] === "boolean") target[key] = raw !== "false" && raw !== "0";
  else if (Number.isFinite(Number(raw))) target[key] = Number(raw);
}

const BAILOUT = 4;
const BOUND = 2; // everything interesting is inside this radius
const HULL = 1.45; // the bulb itself is inside this radius
// Closer to the surface than this, 32-bit floats can no longer tell points
// apart reliably and the distance estimate turns to noise.
const MEDIUM = 2.6; // the lit air around it extends this far
const SHAFT_SCALE = 4; // light shafts are rendered at 1/4 resolution

// ---------------------------------------------------------- shared shader ---
// The distance estimate and ray march, used by both the bulb and shaft passes.
// Constants the shaders share with the CPU-side copy of the maths.
const defines = `#define BAILOUT ${BAILOUT.toFixed(1)}\n#define MEDIUM ${MEDIUM.toFixed(1)}\n`;

// ------------------------------------------------------------- bulb pass ---
const bulbFragment = defines + commonGLSL + bulbBody;

// ------------------------------------------------------------ shaft pass ---
// Light shafts. The air in a sphere around the bulb scatters lamp light towards
// the camera wherever the lamp can see it, so the bulb's shadow shows as dark
// volumes and the gaps in it as beams. Each pixel samples the air along its
// ray, up to the surface, and asks at each sample whether the lamp is visible.
const shaftFragment = defines + commonGLSL + shaftBody;


// ------------------------------------------------------------------ setup ---
const renderer = new THREE.WebGLRenderer({ antialias: false });
renderer.toneMapping = THREE.NeutralToneMapping;
document.body.appendChild(renderer.domElement);
const canvas = renderer.domElement;

const camera = new THREE.PerspectiveCamera(40, 1, 0.01, 100);
camera.position.set(1.6, 1.1, 2.4).setLength(settings.distance)
  .applyAxisAngle(new THREE.Vector3(0, 1, 0), THREE.MathUtils.degToRad(settings.azimuth));
const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.minDistance = 0.002;
controls.maxDistance = 12;
controls.autoRotateSpeed = 0.7;

// Uniforms shared by both ray-marching passes (each has its own resolution).
const shared = {
  uCamPos: { value: new THREE.Vector3() },
  uCamRot: { value: new THREE.Matrix3() },
  uTanHalfFov: { value: 1 },
  uPower: { value: settings.power },
  uIterations: { value: settings.iterations },
  uDetail: { value: settings.detail },
  uBreath: { value: new THREE.Vector2() },
  uLightDir: { value: new THREE.Vector3() },
  uHull: { value: HULL },
  uMinEps: { value: settings.minEps },
  uBeat: { value: 0 },
  uThrob: { value: settings.heartbeat },
};

const bulbMaterial = new THREE.ShaderMaterial({
  depthTest: false,
  depthWrite: false,
  uniforms: {
    ...shared,
    uResolution: { value: new THREE.Vector2(1, 1) },
    uShadows: { value: 1 },
    uSubsurface: { value: 1 },
    uDensity: { value: settings.density },
    uGlow: { value: settings.glow },
    uTone: { value: settings.tone },
    uVeins: { value: settings.veins },
    uHaze: { value: settings.haze },
    uOrbit: { value: 3 },
    uFocus: { value: 3 },
    uWet: { value: settings.wetness },
    uPulse: { value: settings.pulse },
    uDark: { value: 0 },
    uAA: { value: 1 },
  },
  vertexShader: fullscreenVertex,
  fragmentShader: bulbFragment,
});
const shaftMaterial = new THREE.ShaderMaterial({
  depthTest: false,
  depthWrite: false,
  uniforms: { ...shared, uResolution: { value: new THREE.Vector2(1, 1) } },
  vertexShader: fullscreenVertex,
  fragmentShader: shaftFragment,
});

const quadGeometry = new THREE.PlaneGeometry(2, 2);
const makeScene = (material: THREE.Material) => {
  const scene = new THREE.Scene();
  const quad = new THREE.Mesh(quadGeometry, material);
  quad.frustumCulled = false;
  scene.add(quad);
  return scene;
};
const bulbScene = makeScene(bulbMaterial);
const shaftScene = makeScene(shaftMaterial);
const u = bulbMaterial.uniforms;

const shaftTarget = new THREE.WebGLRenderTarget(1, 1, {
  type: THREE.HalfFloatType,
  minFilter: THREE.LinearFilter,
  magFilter: THREE.LinearFilter,
});

// Adds the shafts to the picture. On a dark background they are added light;
// on a light one, where added light hardly shows, they tint the air coral.
const shaftComposite = new ShaderPass({
  uniforms: {
    tDiffuse: { value: null },
    tShafts: { value: shaftTarget.texture },
    uTexel: { value: new THREE.Vector2() },
    uStrength: { value: settings.shafts },
    uDark: { value: 0 },
  },
  vertexShader: passVertex,
  fragmentShader: shaftCompositeFragment,
});

// ShaderPass copies its uniforms and drops render-target textures while doing
// so, so the shaft texture has to be attached afterwards.
shaftComposite.uniforms.tShafts.value = shaftTarget.texture;

// Depth of field: each pixel gathers from a disc of neighbours, taking a
// neighbour only if that neighbour is blurred enough to reach this far. Blur
// grows with distance from the focus relative to the focus distance, so it
// behaves the same in a wide view and a close-up.
const dofPass = new ShaderPass({
  uniforms: {
    tDiffuse: { value: null },
    uPixel: { value: new THREE.Vector2() },
    uFocus: { value: 3 },
    uAperture: { value: 0 },
    uMaxBlur: { value: 10 },
  },
  vertexShader: passVertex,
  fragmentShader: dofFragment,
});

const composer = new EffectComposer(renderer, new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType }));
composer.addPass(new RenderPass(bulbScene, camera));
composer.addPass(shaftComposite);
composer.addPass(dofPass);
const bloomPass = new UnrealBloomPass(new THREE.Vector2(1, 1), settings.bloom, 0.5, 1.0);
composer.addPass(bloomPass);
composer.addPass(new OutputPass());

function resize() {
  const w = window.innerWidth, h = window.innerHeight, q = settings.quality;
  renderer.setPixelRatio(q);
  renderer.setSize(w, h);
  composer.setPixelRatio(q);
  composer.setSize(w, h);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  const pw = Math.floor(w * q), ph = Math.floor(h * q);
  u.uResolution.value.set(pw, ph);
  dofPass.uniforms.uPixel.value.set(1 / pw, 1 / ph);
  dofPass.uniforms.uMaxBlur.value = 7 * q;
  const sw = Math.max(1, Math.ceil(pw / SHAFT_SCALE)), sh = Math.max(1, Math.ceil(ph / SHAFT_SCALE));
  shaftTarget.setSize(sw, sh);
  shaftMaterial.uniforms.uResolution.value.set(sw, sh);
  shaftComposite.uniforms.uTexel.value.set(1 / sw, 1 / sh);
}
resize();
window.addEventListener("resize", resize);

// ------------------------------------------------ the same maths on the CPU ---
// Used to find the surface under the cursor (double-click to focus) and under
// the centre of the view (autofocus).
function bulbCore(px: number, py: number, pz: number, power: number) {
  const breath = shared.uBreath.value;
  const cx = px, cy = py, cz = pz;
  let x = px, y = py, z = pz, dr = 1, r = Math.hypot(x, y, z);
  let escaped = false;
  for (let i = 0; i < settings.iterations; i++) {
    if (r > BAILOUT) { escaped = true; break; }
    const theta = Math.acos(Math.min(Math.max(z / Math.max(r, 1e-12), -1), 1)) * power + breath.x;
    const phi = Math.atan2(y, x) * power + breath.y;
    const rp = Math.pow(r, power - 1);
    dr = rp * power * dr + 1;
    const zr = rp * r;
    x = zr * Math.sin(theta) * Math.cos(phi) + cx;
    y = zr * Math.sin(theta) * Math.sin(phi) + cy;
    z = zr * Math.cos(theta) + cz;
    r = Math.hypot(x, y, z);
  }
  let d = (0.5 * Math.log(Math.max(r, 1e-20)) * r) / Math.max(dr, 1e-20);
  if (Number.isNaN(d)) d = 0;
  return escaped || r > BAILOUT ? d : Math.min(Math.max(d, -0.01), 0);
}

function bulbDistance(px: number, py: number, pz: number) {
  // The heartbeat warp, as in the shader.
  let beatScale = 1;
  const throbAmount = shared.uThrob.value;
  if (throbAmount > 0) {
    const x = (((shared.uBeat.value - 0.15 * Math.hypot(px, py, pz)) % 1) + 1) % 1;
    const squeeze = Math.exp(-(((x - 0.1) / 0.07) ** 2)) + 0.5 * Math.exp(-(((x - 0.3) / 0.08) ** 2));
    const scale = 1 - throbAmount * squeeze;
    px /= scale; py /= scale; pz /= scale;
    const angle = -1.5 * throbAmount * squeeze * pz;
    const ca = Math.cos(angle), sa = Math.sin(angle);
    [px, py] = [ca * px - sa * py, sa * px + ca * py];
    beatScale = scale * 0.92;
  }
  return bulbCore(px, py, pz, shared.uPower.value) * beatScale;
}

const probe = new THREE.Vector3();
/** Distance along a ray to the surface, or -1. */
function surfaceDistance(origin: THREE.Vector3, direction: THREE.Vector3) {
  const pixel = (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))) / window.innerHeight;
  let t = 0;
  for (let i = 0; i < 200; i++) {
    probe.copy(origin).addScaledVector(direction, t);
    if (t > 0 && probe.length() > BOUND + 0.5 && probe.dot(direction) > 0) return -1; // left the scene
    const d = bulbDistance(probe.x, probe.y, probe.z);
    if (d < Math.max(pixel * t, settings.minEps)) return t;
    t += d;
  }
  return -1;
}

const raycaster = new THREE.Raycaster();
canvas.addEventListener("dblclick", (event: MouseEvent) => {
  const ndc = new THREE.Vector2(
    (event.clientX / window.innerWidth) * 2 - 1,
    -(event.clientY / window.innerHeight) * 2 + 1,
  );
  raycaster.setFromCamera(ndc, camera);
  const t = surfaceDistance(raycaster.ray.origin, raycaster.ray.direction);
  if (t > 0) controls.target.copy(raycaster.ray.origin).addScaledVector(raycaster.ray.direction, t);
});

// -------------------------------------------------------------------- gui ---
const hint = document.createElement("div");
hint.style.cssText =
  "position:fixed;left:12px;bottom:10px;color:#f2f2f2;font:12px/1.5 ui-monospace,monospace;" +
  // Light text on its own dark, blurred panel reads over any part of the picture.
  "background:rgba(0,0,0,.55);padding:6px 10px;border-radius:6px;" +
  "backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);" +
  "pointer-events:none;white-space:pre";
document.body.appendChild(hint);

const gui = new GUI({ title: "mandelheart" });
// A taller, larger title bar, so the pane is easy to open and close.
Object.assign(gui.$title.style, { height: "44px", lineHeight: "44px", fontSize: "14px", padding: "0 14px" });
const shape = gui.addFolder("shape");
shape.add(settings, "heartbeat", 0, 0.2, 0.005);
shape.add(settings, "pulseSeconds", 0.4, 4, 0.05).name("seconds per beat");
shape.add(settings, "breathing", 0, 2, 0.01);
shape.add(settings, "animatePower").name("animate power");
shape.add(settings, "power", 2, 16, 0.01).listen();
shape.add(settings, "powerMin", 2, 16, 0.1).name("sweep from");
shape.add(settings, "powerMax", 2, 16, 0.1).name("sweep to");
shape.add(settings, "powerSeconds", 5, 300, 1).name("sweep seconds");
shape.add(settings, "iterations", 2, 30, 1);
shape.add(settings, "detail", 0.25, 4, 0.05);

const light = gui.addFolder("light");
light.add(settings, "lightAngle", 0, 360, 1).name("light angle");
light.add(settings, "lightHeight", -1, 1.5, 0.01).name("light height");
light.add(settings, "shadows");
light.add(settings, "subsurface");
light.add(settings, "density", 0.5, 30, 0.1);
light.add(settings, "glow", 0, 4, 0.05);
light.add(settings, "wetness", 0, 2.5, 0.01);
light.add(settings, "pulse", 0, 3, 0.01).name("pulse glow");
light.add(settings, "shafts", 0, 3, 0.01).name("light shafts");

const colour = gui.addFolder("colour");
colour.add(settings, "tone", 0, 1, 0.01).name("depth tone");
colour.add(settings, "veins", 0, 1, 0.01);
colour.add(settings, "haze", 0, 1, 0.01);
colour.add(settings, "darkBackground").name("dark background");

const finish = gui.addFolder("finish");
finish.add(settings, "blur", 0, 20, 0.5).name("depth of field");
finish.add(settings, "bloom", 0, 1.5, 0.01);
finish.add(settings, "autoQuality").name("auto quality");
finish.add(settings, "targetFps", 20, 60, 1).name("target fps");
finish.add(settings, "quality", 0.25, 2, 0.05).listen().onChange(resize);
finish.add(settings, "antialias");
finish.add(settings, "autoRotate").name("auto-rotate");
finish.add({
  reset: () => {
    controls.target.set(0, 0, 0);
    camera.position.set(1.6, 1.1, 2.4).setLength(settings.distance);
  },
}, "reset").name("reset view");
gui.close(); // start collapsed; click the title to open
if (!settings.gui) gui.hide();

// ------------------------------------------------------------------- loop ---
const clock = new THREE.Clock();
let time = 0; // animation clock
let beats = 0;
let focus = settings.distance;
const forward = new THREE.Vector3();
const retreat = new THREE.Vector3();
let lastHint = "";
// Frames per second, averaged over half-second windows so the number is readable.
let fps = 0;
let fpsFrames = 0;
let fpsSeconds = 0;
function renderFrame(dt: number) {
  if (settings.time >= 0) {
    time = settings.time;
    beats = settings.time / settings.pulseSeconds;
  } else {
    time += dt;
    beats += dt / settings.pulseSeconds;
  }

  // Shape: the power sweep, breathing and the heartbeat.
  if (settings.animatePower) {
    const phase = 0.5 - 0.5 * Math.cos((2 * Math.PI * time) / settings.powerSeconds);
    settings.power = settings.powerMin + (settings.powerMax - settings.powerMin) * phase;
  }
  shared.uPower.value = settings.power;
  // Low powers of the plain Mandelbulb spread further out.
  shared.uHull.value = settings.power < 3.2 ? BOUND : HULL;
  shared.uIterations.value = settings.iterations;
  shared.uMinEps.value = settings.minEps;
  shared.uDetail.value = settings.detail;
  shared.uBreath.value.set(
    0.3 * settings.breathing * Math.sin(0.37 * time),
    0.25 * settings.breathing * Math.sin(0.29 * time + 1.3),
  );
  shared.uBeat.value = beats;
  shared.uThrob.value = settings.heartbeat;

  controls.autoRotate = settings.autoRotate;
  // Slow the controls down near the surface so close-up moves stay precise.
  const distance = camera.position.distanceTo(controls.target);
  controls.rotateSpeed = Math.min(1, 0.25 + distance);
  controls.update();
  camera.updateMatrixWorld();

  // Keep the camera out of the solid. Inside it every ray "hits" at once and
  // the picture is garbage, so if a zoom or the moving surface would put the
  // camera within CLEARANCE of the bulb, back it off: first along the line
  // from the orbit point, and if that does not get clear, straight outward.
  if (bulbDistance(camera.position.x, camera.position.y, camera.position.z) < settings.clearance) {
    retreat.copy(camera.position).sub(controls.target);
    if (retreat.lengthSq() < 1e-12) retreat.copy(camera.position);
    retreat.normalize();
    let clear = false;
    for (let i = 0; i < 40 && !clear; i++) {
      camera.position.addScaledVector(retreat, 0.004);
      clear = bulbDistance(camera.position.x, camera.position.y, camera.position.z) >= settings.clearance;
    }
    retreat.copy(camera.position).normalize();
    for (let i = 0; i < 100 && !clear; i++) {
      camera.position.addScaledVector(retreat, 0.03);
      clear = bulbDistance(camera.position.x, camera.position.y, camera.position.z) >= settings.clearance;
    }
    camera.updateMatrixWorld();
  }

  shared.uCamPos.value.copy(camera.position);
  shared.uCamRot.value.setFromMatrix4(camera.matrixWorld);
  shared.uTanHalfFov.value = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  const az = THREE.MathUtils.degToRad(settings.lightAngle);
  shared.uLightDir.value.set(-Math.sin(az), settings.lightHeight, Math.cos(az)).normalize();

  // Autofocus on whatever is at the centre of the view, eased so it does not snap.
  camera.getWorldDirection(forward);
  const centre = surfaceDistance(camera.position, forward);
  const wanted = centre > 0 ? centre : distance;
  focus += (wanted - focus) * Math.min(1, dt * 4);
  if (settings.time >= 0) focus = wanted;

  u.uShadows.value = settings.shadows ? 1 : 0;
  u.uSubsurface.value = settings.subsurface ? 1 : 0;
  u.uDensity.value = settings.density;
  u.uGlow.value = settings.glow;
  u.uTone.value = settings.tone;
  u.uVeins.value = settings.veins;
  u.uHaze.value = settings.haze;
  u.uOrbit.value = distance;
  u.uFocus.value = focus;
  u.uWet.value = settings.wetness;
  u.uPulse.value = settings.pulse;
  u.uDark.value = settings.darkBackground ? 1 : 0;
  u.uAA.value = settings.antialias ? 2 : 1;

  shaftComposite.enabled = settings.shafts > 0;
  shaftComposite.uniforms.uStrength.value = settings.shafts;
  shaftComposite.uniforms.uDark.value = settings.darkBackground ? 1 : 0;
  dofPass.enabled = settings.blur > 0;
  dofPass.uniforms.uFocus.value = focus;
  dofPass.uniforms.uAperture.value = settings.blur * settings.quality * 2;
  bloomPass.strength = settings.bloom;

  const text =
    `quality ${settings.quality.toFixed(2)}   ${fps > 0 ? fps.toFixed(0) : "--"} fps\n` +
    "drag: orbit   scroll: zoom   right-drag: pan   double-click: focus";
  if (text !== lastHint) hint.textContent = lastHint = text;

  if (settings.shafts > 0) {
    renderer.setRenderTarget(shaftTarget);
    renderer.render(shaftScene, camera);
    renderer.setRenderTarget(null);
  }
  composer.render(dt);
}

// Automatic quality. Every cost here scales with the number of pixels, so the
// surest way to hold a frame rate in any view, on any screen, is to render
// fewer of them when frames run long and more when there is time to spare.
const MAX_QUALITY = Math.min(window.devicePixelRatio, 1.5);
const MIN_QUALITY = 0.5;
let frameMs = 1000 / 60; // smoothed
let sinceChange = 0;
let holdOff = 1.5; // seconds to wait before the next increase; also skips start-up hitches
function adaptQuality(rawDt: number) {
  if (!settings.autoQuality || settings.time >= 0 || rawDt > 0.5) return; // off, frozen, or tab was hidden
  frameMs += (rawDt * 1000 - frameMs) * Math.min(1, rawDt * 4);
  sinceChange += rawDt;
  holdOff = Math.max(0, holdOff - rawDt);
  if (sinceChange < 0.5) return;
  const budget = 1000 / settings.targetFps;
  let next = settings.quality;
  if (frameMs > budget * 1.12) {
    // Too slow: drop in proportion to how far over we are (pixels ~ quality^2).
    next = settings.quality * Math.max(0.75, Math.sqrt(budget / frameMs));
    holdOff = 4;
  } else if (frameMs < budget * 0.9 && holdOff === 0) {
    next = settings.quality * 1.06;
  }
  next = Math.round(Math.min(MAX_QUALITY, Math.max(MIN_QUALITY, next)) * 20) / 20;
  if (next !== settings.quality) {
    settings.quality = next;
    resize();
    sinceChange = 0;
  }
}

// ?bench=1 times a frame with each effect switched off in turn and prints the
// results into the page, instead of running the animation.
if (query.has("bench")) {
  const gl = renderer.getContext();
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  const gpu = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : "unknown";
  const pixel = new Uint8Array(4);
  const timeFrames = (frames: number) => {
    const t0 = performance.now();
    for (let i = 0; i < frames; i++) {
      renderFrame(0);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel); // wait for the GPU
    }
    return (performance.now() - t0) / frames;
  };
  settings.time = Number(query.get("time") ?? 40);
  settings.autoRotate = false;
  const base = { ...settings };
  const cases: [string, Partial<typeof settings>][] = [
    ["everything on", {}],
    ["no shafts", { shafts: 0 }],
    ["no depth of field", { blur: 0 }],
    ["no bloom", { bloom: 0 }],
    ["no subsurface", { subsurface: false }],
    ["no shadows", { shadows: false }],
    ["no subsurface or shadows", { subsurface: false, shadows: false }],
    ["no post (shafts, dof, bloom)", { shafts: 0, blur: 0, bloom: 0 }],
    ["bare (no post, subsurface, shadows)", { shafts: 0, blur: 0, bloom: 0, subsurface: false, shadows: false }],
  ];
  const lines = [`gpu: ${gpu}`, `pixels: ${u.uResolution.value.x} x ${u.uResolution.value.y}`];
  timeFrames(2); // compile shaders
  // Other tabs share the GPU, so single timings are noisy. Go round the cases
  // several times and keep each one's best.
  const best = cases.map(() => Infinity);
  for (let round = 0; round < 6; round++) {
    cases.forEach(([, change], i) => {
      Object.assign(settings, base, change);
      timeFrames(1);
      best[i] = Math.min(best[i], timeFrames(3));
    });
  }
  cases.forEach(([name], i) => lines.push(`${best[i].toFixed(1).padStart(8)} ms  ${name}`));
  Object.assign(settings, base);
  const out = document.createElement("pre");
  out.id = "bench";
  out.textContent = lines.join("\n");
  document.body.appendChild(out);
} else {
  renderer.setAnimationLoop(() => {
    const rawDt = clock.getDelta();
    fpsFrames++;
    fpsSeconds += rawDt;
    if (fpsSeconds >= 0.5) {
      fps = fpsFrames / fpsSeconds;
      fpsFrames = 0;
      fpsSeconds = 0;
    }
    adaptQuality(rawDt);
    renderFrame(Math.min(rawDt, 0.1));
  });
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    renderer.setAnimationLoop(null);
    window.removeEventListener("resize", resize);
    controls.dispose();
    quadGeometry.dispose();
    bulbMaterial.dispose();
    shaftMaterial.dispose();
    shaftTarget.dispose();
    composer.dispose();
    renderer.dispose();
    canvas.remove();
    hint.remove();
    gui.destroy();
  });
}
