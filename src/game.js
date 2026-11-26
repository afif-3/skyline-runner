"use strict";
/*
 * SKYLINE RUNNER
 * A side-view flight game with a small but honest flight model:
 * thrust, drag, lift and stalls. Thread the gates, ride the gusts,
 * then land softly on the final strip.
 *
 * Plain canvas 2D. No assets, no network. Everything is drawn in code.
 */

/* ============================== utilities ============================== */

const TAU = Math.PI * 2;

function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
function lerp(a, b, t) { return a + (b - a) * t; }
function smoothstep(a, b, x) {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}
// Deterministic value noise from a seed, so a course is stable per run seed.
function hash1(n) {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return s - Math.floor(s);
}
function noise1(x) {
  const i = Math.floor(x), f = x - i;
  return lerp(hash1(i), hash1(i + 1), f * f * (3 - 2 * f));
}

/* ============================== input ================================== */

const keys = {
  pitchUp: false, pitchDown: false, thrUp: false, thrDown: false,
  boost: false,
};
let pressedOnce = {}; // edge-triggered keys, consumed by the game loop

const KEYMAP = {
  ArrowUp: "pitchUp", KeyW: "pitchUp",
  ArrowDown: "pitchDown", KeyS: "pitchDown",
  ArrowRight: "thrUp", KeyD: "thrUp",
  ArrowLeft: "thrDown", KeyA: "thrDown",
  Space: "boost",
};

window.addEventListener("keydown", (e) => {
  if (KEYMAP[e.code]) {
    keys[KEYMAP[e.code]] = true;
    pressedOnce[KEYMAP[e.code]] = true;
    e.preventDefault();
  } else if (e.code === "KeyP" || e.code === "Enter" || e.code === "KeyR" || e.code === "KeyM") {
    pressedOnce[e.code] = true;
    e.preventDefault();
  }
});
window.addEventListener("keyup", (e) => {
  if (KEYMAP[e.code]) keys[KEYMAP[e.code]] = false;
});
window.addEventListener("blur", () => {
  for (const k in keys) keys[k] = false;
});

function consume(code) {
  const v = !!pressedOnce[code];
  pressedOnce[code] = false;
  return v;
}

// Touch buttons mirror the keyboard flags.
document.querySelectorAll(".tbtn").forEach((btn) => {
  const name = btn.getAttribute("data-key");
  const on = (e) => { e.preventDefault(); keys[name] = true; btn.classList.add("active"); audio.unlock(); };
  const off = (e) => { e.preventDefault(); keys[name] = false; btn.classList.remove("active"); };
  btn.addEventListener("pointerdown", on);
  btn.addEventListener("pointerup", off);
  btn.addEventListener("pointerleave", off);
  btn.addEventListener("pointercancel", off);
});

/* ============================== audio ================================== */
/* Tiny synthesized sounds: engine hum, gate chime, warnings. No files.   */

const audio = {
  ctx: null, engineOsc: null, engineGain: null, muted: false,
  unlock() {
    if (this.ctx) { if (this.ctx.state === "suspended") this.ctx.resume(); return; }
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      this.ctx = new AC();
      this.engineOsc = this.ctx.createOscillator();
      this.engineGain = this.ctx.createGain();
      const filter = this.ctx.createBiquadFilter();
      filter.type = "lowpass"; filter.frequency.value = 420;
      this.engineOsc.type = "sawtooth";
      this.engineOsc.frequency.value = 55;
      this.engineGain.gain.value = 0;
      this.engineOsc.connect(filter).connect(this.engineGain).connect(this.ctx.destination);
      this.engineOsc.start();
    } catch (err) { this.ctx = null; }
  },
  engine(throttle, speedKmh, running) {
    if (!this.ctx || !this.engineOsc) return;
    const t = this.ctx.currentTime;
    const target = running && !this.muted ? 0.015 + throttle * 0.05 : 0;
    this.engineGain.gain.setTargetAtTime(target, t, 0.08);
    this.engineOsc.frequency.setTargetAtTime(48 + throttle * 55 + speedKmh * 0.06, t, 0.1);
  },
  blip(freq, dur, type, vol, slideTo) {
    if (!this.ctx || this.muted) return;
    const t = this.ctx.currentTime;
    const o = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    o.type = type || "sine";
    o.frequency.setValueAtTime(freq, t);
    if (slideTo) o.frequency.exponentialRampToValueAtTime(slideTo, t + dur);
    g.gain.setValueAtTime(vol || 0.12, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    o.connect(g).connect(this.ctx.destination);
    o.start(t); o.stop(t + dur + 0.02);
  },
  chime(quality) { // gate scored: brighter when closer to centre
    this.blip(660 + quality * 320, 0.16, "sine", 0.14);
    setTimeout(() => this.blip(990 + quality * 320, 0.22, "sine", 0.10), 55);
  },
  miss() { this.blip(220, 0.25, "triangle", 0.10, 140); },
  warn() { this.blip(1180, 0.09, "square", 0.05); },
  thud() { this.blip(90, 0.5, "sine", 0.30, 34); this.blip(55, 0.7, "triangle", 0.22, 28); },
  fanfare() {
    const notes = [523, 659, 784, 1046];
    notes.forEach((n, i) => setTimeout(() => this.blip(n, 0.3, "sine", 0.12), i * 110));
  },
};

/* ============================== world ================================== */
/*
 * Coordinates: world units are metres. x grows to the right, y grows UP.
 * The camera converts world -> screen. Terrain height is a smooth sum of
 * sines so the ground is a rolling landscape with a flattened runway zone
 * near the end of the course.
 */

const WORLD = {
  courseLength: 9200,      // metres to the runway threshold
  runwayX: 9200,           // runway starts here
  runwayLength: 1000,
  ceiling: 620,            // soft ceiling (metres above sea level datum)
};

function terrainHeight(x) {
  const endX = WORLD.runwayX + WORLD.runwayLength;
  if (x > WORLD.runwayX - 260 && x <= endX + 240) {
    // Blend the hills down to a flat strip for the runway.
    const t = smoothstep(WORLD.runwayX - 260, WORLD.runwayX + 40, x);
    return lerp(rawHills(x), 26, t);
  }
  if (x > endX + 240) {
    // Past the strip the hills rise again — overrunning ends in terrain.
    const t = smoothstep(endX + 240, endX + 700, x);
    return lerp(26, rawHills(x), t);
  }
  return rawHills(x);
}
function rawHills(x) {
  return 60
    + 46 * Math.sin(x * 0.0016 + 1.7)
    + 30 * Math.sin(x * 0.0043 + 0.4)
    + 14 * Math.sin(x * 0.011 + 3.1)
    + 26 * noise1(x * 0.0011 + 40);
}

/* Gates: a sequence of rings across the course. Later gates sit closer to
 * the terrain, shrink, and swing wider in altitude — the difficulty ramp. */
function buildGates() {
  const gates = [];
  const count = 16;
  for (let i = 0; i < count; i++) {
    const f = i / (count - 1);                    // 0..1 along the course
    const x = 650 + f * (WORLD.runwayX - 1500);
    const ground = terrainHeight(x);
    const lift = lerp(150, 62, f);                // clearance shrinks
    const swing = lerp(40, 130, f) * (noise1(i * 3.7) - 0.5) * 2;
    let y = clamp(ground + lift + swing, ground + 46, WORLD.ceiling - 60);
    // Approach funnel: the last three gates step down toward the runway so
    // the course itself teaches the descent onto the strip.
    if (i >= count - 3) {
      const cap = ground + (84 - (i - (count - 3)) * 19);
      y = Math.min(y, cap);
    }
    const r = lerp(46, 30, f);                    // ring radius shrinks
    gates.push({ x, y, r, passed: false, scored: false, flash: 0 });
  }
  return gates;
}

/* Clouds are decorative sprites placed once per run in three depth layers. */
function buildClouds() {
  const clouds = [];
  for (let i = 0; i < 90; i++) {
    clouds.push({
      x: hash1(i * 1.31) * (WORLD.courseLength + 2600) - 600,
      y: 150 + hash1(i * 2.17) * 430,
      s: 0.55 + hash1(i * 3.71) * 1.5,
      layer: i % 3,                              // 0 far, 1 mid, 2 near
      drift: 1.5 + hash1(i * 5.3) * 3,
    });
  }
  return clouds;
}

/* Wind: gentle at first, gusty later. Returns horizontal+vertical push. */
function windAt(x, t, progress) {
  const base = -2.2 * progress;                  // slight headwind late
  const gust = (noise1(x * 0.0016 + t * 0.05) - 0.5) * 2;
  const gustAmp = lerp(1.2, 7.5, progress);
  const wx = base + gust * gustAmp;
  const wy = (noise1(x * 0.0021 - t * 0.04 + 9) - 0.5) * 2 * lerp(0.5, 3.4, progress);
  return { x: wx, y: wy };
}

/* ============================== game state ============================= */

const STATE = { TITLE: 0, PLAY: 1, PAUSED: 2, CRASHED: 3, LANDED: 4 };

const game = {
  state: STATE.TITLE,
  time: 0,            // seconds in current run
  score: 0,
  best: (() => { try { return Number(localStorage.getItem("skyline-best") || 0); } catch (e) { return 0; } })(),
  gatesHit: 0,
  shake: 0,
  message: "", messageT: 0,
  landingGrade: "",
  endReason: "",
  slowmo: 1,
};

const plane = {
  x: 0, y: 0, vx: 0, vy: 0,
  pitch: 0,           // radians, nose up positive
  throttle: 0.55,
  boostHeat: 0,       // 0..1, overheats if held
  stalled: false,
  onGround: false,
  gearDown: true,
  dead: false,
  roll: 0,            // visual banking from pitch changes
  propPhase: 0,
};

let gates = buildGates();
let clouds = buildClouds();
let particles = [];

function resetRun() {
  gates = buildGates();
  clouds = buildClouds();
  particles = [];
  plane.x = 40;
  plane.y = terrainHeight(40) + 120;
  plane.vx = 34; plane.vy = 0;
  plane.pitch = 0.04;
  plane.throttle = 0.6;
  plane.boostHeat = 0;
  plane.stalled = false;
  plane.onGround = false;
  plane.dead = false;
  plane.roll = 0;
  game.time = 0;
  game.score = 0;
  game.gatesHit = 0;
  game.shake = 0;
  game.message = ""; game.messageT = 0;
  game.landingGrade = "";
  game.endReason = "";
  game.slowmo = 1;
  cam.x = 0; cam.y = plane.y;
  cam.tx = 0; cam.ty = plane.y;
}

function say(text, dur) {
  game.message = text;
  game.messageT = dur || 2.2;
}

function addScore(n, label) {
  game.score += n;
  if (label) say(`${label} +${n}`, 1.4);
}

/* ============================== particles ============================== */

function spawnParticle(p) { particles.push(p); }

function burst(x, y, n, color, speed, life, size) {
  for (let i = 0; i < n; i++) {
    const a = Math.random() * TAU;
    const v = (0.3 + Math.random() * 0.7) * speed;
    spawnParticle({
      x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v,
      life: life * (0.6 + Math.random() * 0.7), maxLife: life,
      color, size: size * (0.6 + Math.random() * 0.8), drag: 0.92, grav: -6,
    });
  }
}

function updateParticles(dt) {
  for (let i = particles.length - 1; i >= 0; i--) {
    const p = particles[i];
    p.life -= dt;
    if (p.life <= 0) { particles.splice(i, 1); continue; }
    p.vx *= Math.pow(p.drag, dt * 60);
    p.vy = p.vy * Math.pow(p.drag, dt * 60) + p.grav * dt;
    p.x += p.vx * dt;
    p.y += p.vy * dt;
  }
  if (particles.length > 900) particles.splice(0, particles.length - 900);
}

/* ============================== flight model =========================== */
/*
 * A deliberately small but honest model, integrated per second:
 *  - thrust along the nose from throttle (+ boost), minus drag ~ v^2
 *  - lift perpendicular-ish upward, ~ airspeed^2, killed past stall AoA
 *  - gravity always pulls; pitching up trades speed for height
 *  - the nose follows the stick with lag, so the plane has inertia
 */

const FM = {
  gravity: 9.8,
  maxThrust: 15.5,       // m/s^2 at full throttle
  boostThrust: 7.0,      // extra while boosting (and cool)
  liftCoef: 0.0062,      // lift accel per (m/s)^2 of airspeed
  stallSpeed: 17,        // below this, lift fades fast
  dragCoef: 0.0016,
  pitchRate: 1.55,       // rad/s the nose chases the stick
  maxPitch: 0.62,        // ~35 degrees
};

function stepPlane(dt) {
  const p = plane;
  const progress = clamp(p.x / WORLD.runwayX, 0, 1);

  // --- controls
  if (keys.thrUp) p.throttle = clamp(p.throttle + dt * 0.55, 0, 1);
  if (keys.thrDown) p.throttle = clamp(p.throttle - dt * 0.55, 0, 1);

  let stick = 0;
  if (keys.pitchUp) stick += 1;
  if (keys.pitchDown) stick -= 1;
  const targetPitch = stick * FM.maxPitch;
  const prevPitch = p.pitch;
  // Nose chases the stick; authority fades at very low speed.
  const authority = clamp((Math.hypot(p.vx, p.vy) - 6) / 16, 0.25, 1);
  p.pitch += clamp(targetPitch - p.pitch, -1, 1) * FM.pitchRate * authority * dt * 3.2;
  p.pitch = clamp(p.pitch, -FM.maxPitch - 0.15, FM.maxPitch + 0.15);
  p.roll = lerp(p.roll, clamp((p.pitch - prevPitch) / Math.max(dt, 0.001) * 0.35, -0.9, 0.9), 0.12);

  // Boost with a heat budget so it is a tool, not a held crutch.
  const boosting = keys.boost && p.boostHeat < 1;
  if (boosting) p.boostHeat = Math.min(1, p.boostHeat + dt * 0.45);
  else p.boostHeat = Math.max(0, p.boostHeat - dt * 0.30);

  // --- forces
  const wind = windAt(p.x, game.time, progress);
  const relVx = p.vx - wind.x, relVy = p.vy - wind.y;
  const speed = Math.hypot(relVx, relVy);
  const flightAngle = Math.atan2(relVy, relVx);
  const aoa = p.pitch - flightAngle;             // angle of attack

  const thrust = FM.maxThrust * p.throttle + (boosting ? FM.boostThrust : 0);
  let ax = Math.cos(p.pitch) * thrust;
  let ay = Math.sin(p.pitch) * thrust;

  // Lift: needs airspeed; collapses when stalled (slow or extreme AoA).
  const stallFactor = smoothstep(FM.stallSpeed * 0.75, FM.stallSpeed * 1.25, speed)
    * (1 - smoothstep(0.42, 0.62, Math.abs(aoa)));
  const wasStalled = p.stalled;
  p.stalled = stallFactor < 0.45 && speed > 4;
  const lift = FM.liftCoef * speed * speed * stallFactor;
  // Lift acts perpendicular to the flight path, so it bends the path but
  // does no work: climbing bleeds speed, diving gains it. (Applying lift
  // vertically instead would invent energy in a climb — a free ride.)
  if (speed > 0.01) {
    ax += (-relVy / speed) * lift;
    ay += (relVx / speed) * lift;
  }

  // Drag opposes motion through the air. Low and slow, the fixed gear and
  // the plane's dirty configuration add drag — this is what lets a pilot
  // actually bleed speed on final approach instead of floating forever.
  const agl = p.y - terrainHeight(p.x);
  const gearDrag = agl < 70 ? 1.85 : 1.0;
  const drag = FM.dragCoef * speed * speed * (p.stalled ? 2.1 : 1) * gearDrag;
  if (speed > 0.01) {
    ax += -(relVx / speed) * drag;
    ay += -(relVy / speed) * drag;
  }

  ay -= FM.gravity;

  // Lift bends the flight path toward where the nose points: pitch up and
  // speed trades for climb, pitch down and the path dives and speed builds.
  // This coupling is what makes the plane feel flown rather than moved.
  if (speed > 6) {
    let dAng = p.pitch - flightAngle;
    while (dAng > Math.PI) dAng -= TAU;
    while (dAng < -Math.PI) dAng += TAU;
    const turn = clamp(dAng, -1, 1) * clamp(lift * 0.06, 0, 1.7) * stallFactor * dt;
    const cosT = Math.cos(turn), sinT = Math.sin(turn);
    const nvx = p.vx * cosT - p.vy * sinT;
    const nvy = p.vx * sinT + p.vy * cosT;
    p.vx = nvx; p.vy = nvy;
  }

  // Stall behaviour: the nose drops on its own (inherent stability) faster
  // than the stick can hold it up, so a stall breaks into a dive, speed
  // rebuilds, and the wing starts working again. Sink + shake warn first.
  if (p.stalled) {
    p.pitch = lerp(p.pitch, -0.22, dt * 3.4);
    game.shake = Math.max(game.shake, 0.18);
    if (!wasStalled) audio.warn();
  }

  p.vx += ax * dt;
  p.vy += ay * dt;
  p.x += p.vx * dt;
  p.y += p.vy * dt;
  p.propPhase += dt * (6 + p.throttle * 34 + (boosting ? 14 : 0));

  // --- soft ceiling: thin air, lift fades
  if (p.y > WORLD.ceiling) {
    p.vy -= (p.y - WORLD.ceiling) * dt * 1.4;
    p.y = Math.min(p.y, WORLD.ceiling + 60);
  }

  // --- exhaust / contrail particles
  if (Math.random() < 0.75) {
    const back = 15;
    spawnParticle({
      x: p.x - Math.cos(p.pitch) * back, y: p.y - Math.sin(p.pitch) * back,
      vx: -p.vx * 0.25 + (Math.random() - 0.5) * 3,
      vy: -p.vy * 0.25 + (Math.random() - 0.5) * 3,
      life: boosting ? 0.5 : 0.34, maxLife: 0.5,
      color: boosting ? "255,170,60" : "235,242,250",
      size: boosting ? 3.4 : 2.4, drag: 0.96, grav: 1.5,
    });
  }

  handleGround(dt);
  handleGates();
}

/* Ground contact: the runway forgives, the hills do not. */
function handleGround(dt) {
  const p = plane;
  const ground = terrainHeight(p.x);
  const wheelY = p.y - 7; // landing gear hangs below the fuselage centre
  if (wheelY > ground + 0.6) { p.onGround = false; return; }

  // The paved apron just before the threshold counts as runway: it looks
  // like pavement, so touching down a few metres short must not be fatal.
  const onRunway = p.x >= WORLD.runwayX - 120 && p.x <= WORLD.runwayX + WORLD.runwayLength;
  const sink = -p.vy;
  const speed = Math.hypot(p.vx, p.vy);

  if (onRunway && sink < 5.0 && Math.abs(p.pitch) < 0.30) {
    // Rolling on the strip.
    p.onGround = true;
    p.y = ground + 7;
    p.vy = 0;
    p.pitch = lerp(p.pitch, 0, dt * 4);
    p.vx = Math.max(0, p.vx - dt * (2.2 + (p.throttle < 0.25 ? 5.5 : 0)));
    burst(p.x - 10, ground + 2, 1, "210,200,180", 12, 0.5, 2.2);
    if (p.vx <= 0.4) finishLanding();
    if (p.x > WORLD.runwayX + WORLD.runwayLength - 30 && p.vx > 6) {
      crash("You ran off the end of the runway.");
    }
  } else if (onRunway && sink >= 5.0) {
    crash("Hard arrival — the gear collapsed.");
  } else if (onRunway && Math.abs(p.pitch) >= 0.30) {
    crash("You struck the runway nose-first.");
  } else {
    crash(speed > 30 ? "Terrain impact at speed." : "You put it down in the hills.");
  }
}

function crash(reason) {
  if (game.state !== STATE.PLAY) return;
  plane.dead = true;
  game.state = STATE.CRASHED;
  game.endReason = reason;
  game.shake = 1.2;
  burst(plane.x, plane.y, 46, "255,120,40", 60, 1.1, 4);
  burst(plane.x, plane.y, 30, "70,70,80", 42, 1.4, 5);
  burst(plane.x, plane.y, 18, "255,200,80", 34, 0.7, 3);
  audio.thud();
  saveBest();
}

function finishLanding() {
  if (game.state !== STATE.PLAY) return;
  game.state = STATE.LANDED;
  const touchX = plane.x;
  const zone = clamp(1 - Math.abs(touchX - (WORLD.runwayX + 260)) / 420, 0, 1);
  const bonus = Math.round(300 + zone * 400 + game.gatesHit * 25);
  game.landingGrade = zone > 0.75 ? "PERFECT — right on the numbers"
    : zone > 0.4 ? "Smooth touchdown" : "Down safely, if a little long";
  game.score += bonus;
  say("", 0);
  audio.fanfare();
  burst(plane.x, plane.y + 6, 26, "120,255,170", 30, 0.9, 3);
  saveBest();
}

function saveBest() {
  if (game.score > game.best) {
    game.best = game.score;
    try { localStorage.setItem("skyline-best", String(game.best)); } catch (e) { /* private mode */ }
  }
}

/* Gates: crossing the ring's plane near its centre scores, scaled by how
 * close to the middle you thread it. Passing the plane wide = a miss. */
let lastGateX = 0;
function handleGates() {
  const p = plane;
  for (const g of gates) {
    g.flash = Math.max(0, g.flash - 0.016);
    if (g.passed) continue;
    if (lastGateX < g.x && p.x >= g.x) {
      g.passed = true;
      const d = Math.abs(p.y - g.y);
      if (d <= g.r) {
        g.scored = true;
        g.flash = 1;
        const quality = 1 - d / g.r;             // 1 at dead centre
        const pts = Math.round(60 + quality * 140);
        game.gatesHit++;
        addScore(pts, quality > 0.8 ? "BULLSEYE" : quality > 0.45 ? "Clean gate" : "Gate clipped");
        burst(g.x, g.y, 16, "110,255,190", 26, 0.6, 3);
        audio.chime(quality);
        if (gates.every((o) => o.passed)) say("All gates done — runway ahead, land gently!", 3.4);
      } else if (d <= g.r * 2.6) {
        say("Gate missed", 1.2);
        audio.miss();
      }
    }
  }
  lastGateX = p.x;
}

/* ============================== rendering ============================== */

const canvas = document.getElementById("game");
const ctx = canvas.getContext("2d");
let viewW = 960, viewH = 540, dpr = 1;

function fitCanvas() {
  dpr = Math.min(window.devicePixelRatio || 1, 2);
  const availW = window.innerWidth - 16, availH = window.innerHeight - 16;
  const scale = Math.min(availW / 960, availH / 540);
  viewW = Math.max(320, Math.floor(960 * scale));
  viewH = Math.max(200, Math.floor(540 * scale));
  canvas.style.width = viewW + "px";
  canvas.style.height = viewH + "px";
  canvas.width = Math.floor(viewW * dpr);
  canvas.height = Math.floor(viewH * dpr);
}
window.addEventListener("resize", fitCanvas);
fitCanvas();

/* Camera follows ahead of the plane and eases toward it; units: the world
 * is drawn at PX_PER_M pixels per metre, scaled to the canvas height. */
const PX_PER_M = 2.1;
const cam = { x: 0, y: 200, tx: 0, ty: 200 };

function updateCamera(dt) {
  cam.tx = plane.x + plane.vx * 1.1 - 150;
  cam.ty = plane.y + plane.vy * 0.7;
  const k = 1 - Math.pow(0.0015, dt); // smooth, frame-rate independent
  cam.x = lerp(cam.x, cam.tx, k);
  cam.y = lerp(cam.y, cam.ty, k);
}

/* World drawing works in CSS pixels: render() pre-scales the context by
 * the device pixel ratio, and each draw routine converts world metres to
 * screen pixels with (world - camera) * PX_PER_M horizontally and the
 * horizon line at viewH * 0.58 vertically. */

function drawSky() {
  // Vertical gradient that warms near the ground and deepens with altitude.
  const alt = clamp(cam.y / WORLD.ceiling, 0, 1);
  const g = ctx.createLinearGradient(0, 0, 0, viewH);
  g.addColorStop(0, `rgb(${Math.round(lerp(64, 30, alt))},${Math.round(lerp(128, 74, alt))},${Math.round(lerp(196, 150, alt))})`);
  g.addColorStop(0.62, `rgb(${Math.round(lerp(126, 92, alt))},${Math.round(lerp(178, 140, alt))},${Math.round(lerp(222, 190, alt))})`);
  g.addColorStop(1, "#f6cf8e");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, viewW, viewH);

  // Sun with a soft halo, fixed-ish in the sky (slow parallax).
  const sunX = viewW * 0.78 - (cam.x * 0.02 % (viewW + 300));
  const sunY = viewH * 0.2;
  const halo = ctx.createRadialGradient(sunX, sunY, 4, sunX, sunY, 120);
  halo.addColorStop(0, "rgba(255,236,170,0.85)");
  halo.addColorStop(0.25, "rgba(255,214,120,0.35)");
  halo.addColorStop(1, "rgba(255,214,120,0)");
  ctx.fillStyle = halo;
  ctx.fillRect(sunX - 130, sunY - 130, 260, 260);
  ctx.fillStyle = "#ffdf8a";
  ctx.beginPath(); ctx.arc(sunX, sunY, 26, 0, TAU); ctx.fill();
}

function drawCloudShape(c, sx, sy) {
  const s = c.s * PX_PER_M * 10;
  ctx.fillStyle = c.layer === 2 ? "rgba(255,255,255,0.92)" : "rgba(255,255,255,0.62)";
  ctx.beginPath();
  ctx.ellipse(sx, sy, s * 1.5, s * 0.52, 0, 0, TAU);
  ctx.ellipse(sx - s * 0.8, sy + s * 0.1, s * 0.85, s * 0.4, 0, 0, TAU);
  ctx.ellipse(sx + s * 0.85, sy + s * 0.08, s * 0.95, s * 0.44, 0, 0, TAU);
  ctx.ellipse(sx + s * 0.1, sy - s * 0.3, s * 0.9, s * 0.46, 0, 0, TAU);
  ctx.fill();
}

function drawClouds(layer) {
  // Parallax: a layer's effective camera is the real camera scaled by its
  // depth factor, so far clouds crawl and near clouds sweep past.
  const par = [0.25, 0.5, 0.8][layer];
  const camX = cam.x * par, camY = cam.y * par;
  for (const c of clouds) {
    if (c.layer !== layer) continue;
    const wx = c.x + game.time * c.drift;
    const X = (wx - camX) * PX_PER_M;
    const Y = viewH * 0.58 - (c.y - camY) * PX_PER_M;
    if (X < -260 || X > viewW + 260) continue;
    drawCloudShape(c, X, Y + Math.sin(game.time * 0.3 + c.x) * 2);
  }
}

function drawFarHills() {
  // Distant ridge, strong parallax, drawn as a silhouette band.
  ctx.fillStyle = "rgba(88,120,160,0.5)";
  ctx.beginPath();
  ctx.moveTo(0, viewH);
  for (let sx = 0; sx <= viewW; sx += 14) {
    const wx = cam.x * 0.35 + sx / PX_PER_M;
    const h = 210 + 60 * Math.sin(wx * 0.0016 + 4) + 34 * Math.sin(wx * 0.005 + 1);
    const sy = viewH * 0.58 - (h - cam.y * 0.35) * PX_PER_M;
    ctx.lineTo(sx, sy);
  }
  ctx.lineTo(viewW, viewH);
  ctx.closePath();
  ctx.fill();
}

function drawTerrain() {
  // Ground fill with a grass-to-rock gradient and a lighter crest line.
  const grad = ctx.createLinearGradient(0, viewH * 0.3, 0, viewH);
  grad.addColorStop(0, "#5e9e52");
  grad.addColorStop(0.35, "#47793f");
  grad.addColorStop(1, "#2c4a2c");
  ctx.fillStyle = grad;
  ctx.beginPath();
  let first = true;
  for (let sx = -10; sx <= viewW + 10; sx += 8) {
    const wx = cam.x + sx / PX_PER_M;
    const sy = viewH * 0.58 - (terrainHeight(wx) - cam.y) * PX_PER_M;
    if (first) { ctx.moveTo(sx, sy); first = false; } else ctx.lineTo(sx, sy);
  }
  ctx.lineTo(viewW + 10, viewH + 10);
  ctx.lineTo(-10, viewH + 10);
  ctx.closePath();
  ctx.fill();

  // Crest highlight
  ctx.strokeStyle = "rgba(190,235,160,0.55)";
  ctx.lineWidth = 2;
  ctx.beginPath();
  first = true;
  for (let sx = -10; sx <= viewW + 10; sx += 8) {
    const wx = cam.x + sx / PX_PER_M;
    const sy = viewH * 0.58 - (terrainHeight(wx) - cam.y) * PX_PER_M;
    if (first) { ctx.moveTo(sx, sy); first = false; } else ctx.lineTo(sx, sy);
  }
  ctx.stroke();

  // Scattered trees on the slopes (skip the runway strip).
  ctx.fillStyle = "#2f5d33";
  for (let i = 0; i < 60; i++) {
    const wx = Math.floor(cam.x / 160) * 160 + i * 160 + hash1(i * 7.7 + Math.floor(cam.x / 160)) * 90;
    if (wx > WORLD.runwayX - 200) continue;
    const gy = terrainHeight(wx);
    const sx = (wx - cam.x) * PX_PER_M;
    const sy = viewH * 0.58 - (gy - cam.y) * PX_PER_M;
    if (sx < -20 || sx > viewW + 20) continue;
    const h = 9 + hash1(i * 3.1) * 8;
    ctx.beginPath();
    ctx.moveTo(sx, sy - h);
    ctx.lineTo(sx - h * 0.36, sy);
    ctx.lineTo(sx + h * 0.36, sy);
    ctx.closePath();
    ctx.fill();
  }
}

function drawRunway() {
  const x0 = WORLD.runwayX - 120, x1 = WORLD.runwayX + WORLD.runwayLength;
  const sx0 = (x0 - cam.x) * PX_PER_M, sx1 = (x1 - cam.x) * PX_PER_M;
  if (sx1 < -50 || sx0 > viewW + 50) return;
  const gy = terrainHeight(x0 + 10);
  const sy = viewH * 0.58 - (gy - cam.y) * PX_PER_M;
  ctx.fillStyle = "#3c4148";
  ctx.fillRect(sx0, sy - 3, sx1 - sx0, 7);
  // Threshold + centreline dashes
  ctx.fillStyle = "#f5f7fa";
  for (let i = 0; i < 6; i++) ctx.fillRect(sx0 + 8 + i * 5, sy - 2, 3, 5);
  for (let x = x0 + 90; x < x1 - 60; x += 60) {
    const dx = (x - cam.x) * PX_PER_M;
    ctx.fillRect(dx, sy - 0.5, 26, 2);
  }
  // Edge lights
  for (let x = x0; x <= x1; x += 55) {
    const dx = (x - cam.x) * PX_PER_M;
    ctx.fillStyle = (Math.floor(x / 55) % 2) ? "#ffd166" : "#8affc1";
    ctx.beginPath(); ctx.arc(dx, sy - 5, 2.4, 0, TAU); ctx.fill();
  }
  // "LAND HERE" chevrons floating before the threshold when approaching
  if (plane.x < x0 && x0 - plane.x < 1500) {
    const bob = Math.sin(game.time * 3) * 4;
    ctx.fillStyle = "rgba(255,209,102,0.95)";
    ctx.font = "700 15px 'Avenir Next','Segoe UI',sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("▼  RUNWAY  ▼", (sx0 + sx1) / 2, sy - 66 + bob);
  }
}

function drawGates() {
  for (const g of gates) {
    const sx = (g.x - cam.x) * PX_PER_M;
    if (sx < -90 || sx > viewW + 90) continue;
    const sy = viewH * 0.58 - (g.y - cam.y) * PX_PER_M;
    const rPx = g.r * PX_PER_M;
    const isNext = !g.passed && gates.find((o) => !o.passed) === g;

    ctx.save();
    ctx.translate(sx, sy);
    // Posts
    ctx.strokeStyle = "rgba(40,50,66,0.8)";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(-rPx * 0.7, rPx); ctx.lineTo(-rPx * 0.7, rPx + 26);
    ctx.moveTo(rPx * 0.7, rPx); ctx.lineTo(rPx * 0.7, rPx + 26);
    ctx.stroke();
    // Ring
    const pulse = isNext ? 1 + Math.sin(game.time * 4) * 0.045 : 1;
    ctx.beginPath();
    ctx.ellipse(0, 0, rPx * 0.72 * pulse, rPx * pulse, 0, 0, TAU);
    if (g.scored) {
      ctx.strokeStyle = `rgba(90,255,170,${0.35 + g.flash * 0.6})`;
      ctx.lineWidth = 5 + g.flash * 7;
    } else if (g.passed) {
      ctx.strokeStyle = "rgba(150,160,175,0.35)";
      ctx.lineWidth = 4;
    } else {
      ctx.strokeStyle = isNext ? "#ffd166" : "rgba(255,209,102,0.55)";
      ctx.lineWidth = isNext ? 6 : 4;
    }
    ctx.stroke();
    // Inner glow for the next gate
    if (isNext) {
      ctx.beginPath();
      ctx.ellipse(0, 0, rPx * 0.72 * pulse, rPx * pulse, 0, 0, TAU);
      ctx.strokeStyle = "rgba(255,209,102,0.18)";
      ctx.lineWidth = 14;
      ctx.stroke();
    }
    ctx.restore();

    // Direction arrow to the next gate when it is off-screen
    if (isNext && (sx < 30 || sx > viewW - 30)) {
      const ax = clamp(sx, 34, viewW - 34);
      ctx.fillStyle = "#ffd166";
      ctx.save();
      ctx.translate(ax, clamp(sy, 60, viewH - 120));
      ctx.rotate(sx < 30 ? Math.PI : 0);
      ctx.beginPath();
      ctx.moveTo(12, 0); ctx.lineTo(-8, -8); ctx.lineTo(-8, 8); ctx.closePath();
      ctx.fill();
      ctx.restore();
    }
  }
}

function drawParticles() {
  for (const p of particles) {
    const sx = (p.x - cam.x) * PX_PER_M;
    const sy = viewH * 0.58 - (p.y - cam.y) * PX_PER_M;
    const a = clamp(p.life / p.maxLife, 0, 1);
    ctx.fillStyle = `rgba(${p.color},${(a * 0.85).toFixed(3)})`;
    ctx.beginPath();
    ctx.arc(sx, sy, p.size * (1.6 - a * 0.6), 0, TAU);
    ctx.fill();
  }
}

function drawPlane() {
  const p = plane;
  const sx = (p.x - cam.x) * PX_PER_M;
  const sy = viewH * 0.58 - (p.y - cam.y) * PX_PER_M;
  ctx.save();
  ctx.translate(sx, sy);
  ctx.rotate(-p.pitch);
  ctx.scale(1, 1);
  // Slight banking skew from roll for life
  ctx.transform(1, p.roll * 0.18, 0, 1 - Math.abs(p.roll) * 0.12, 0, 0);

  // Tail
  ctx.fillStyle = "#e63946";
  ctx.beginPath();
  ctx.moveTo(-16, -2); ctx.lineTo(-24, -13); ctx.lineTo(-19, -2); ctx.lineTo(-24, 4); ctx.lineTo(-16, 3);
  ctx.closePath(); ctx.fill();
  // Fuselage
  const body = ctx.createLinearGradient(0, -8, 0, 8);
  body.addColorStop(0, "#fdfdfd");
  body.addColorStop(0.55, "#dfe7ef");
  body.addColorStop(1, "#9fb2c4");
  ctx.fillStyle = body;
  ctx.beginPath();
  ctx.ellipse(0, 0, 21, 6.4, 0, 0, TAU);
  ctx.fill();
  // Nose + spinner
  ctx.fillStyle = "#e63946";
  ctx.beginPath(); ctx.ellipse(19, 0, 5.5, 4.6, 0, 0, TAU); ctx.fill();
  // Wing
  ctx.fillStyle = "#f4a261";
  ctx.beginPath();
  ctx.moveTo(-3, 2); ctx.lineTo(9, 2); ctx.lineTo(15, 10); ctx.lineTo(2, 10);
  ctx.closePath(); ctx.fill();
  // Canopy
  ctx.fillStyle = "#274b63";
  ctx.beginPath(); ctx.ellipse(6, -4.4, 6.4, 3.6, -0.15, 0, TAU); ctx.fill();
  ctx.fillStyle = "rgba(160,220,255,0.7)";
  ctx.beginPath(); ctx.ellipse(8, -5.4, 2.6, 1.4, -0.2, 0, TAU); ctx.fill();
  // Propeller blur disc
  const blur = 0.25 + p.throttle * 0.5;
  ctx.strokeStyle = `rgba(30,30,40,${blur.toFixed(2)})`;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(24.5, -11); ctx.lineTo(24.5, 11);
  ctx.stroke();
  const blade = Math.sin(p.propPhase) * 10;
  ctx.strokeStyle = "rgba(20,20,28,0.85)";
  ctx.beginPath();
  ctx.moveTo(24.5, -blade); ctx.lineTo(24.5, blade);
  ctx.stroke();
  // Gear
  if (p.gearDown) {
    ctx.strokeStyle = "#33393f";
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.moveTo(2, 5); ctx.lineTo(0, 10);
    ctx.moveTo(-9, 5); ctx.lineTo(-11, 10);
    ctx.stroke();
    ctx.fillStyle = "#22262b";
    ctx.beginPath(); ctx.arc(0, 11, 2.8, 0, TAU); ctx.arc(-11, 11, 2.8, 0, TAU); ctx.fill();
  }
  ctx.restore();

  // Speed lines when fast
  const spd = Math.hypot(p.vx, p.vy);
  if (spd > 42 && game.state === STATE.PLAY) {
    ctx.strokeStyle = `rgba(255,255,255,${clamp((spd - 42) / 60, 0, 0.5).toFixed(2)})`;
    ctx.lineWidth = 2;
    for (let i = 0; i < 5; i++) {
      const ly = sy + (hash1(i * 9.3 + Math.floor(game.time * 14)) - 0.5) * 130;
      const lx = sx + 60 + hash1(i * 4.1 + Math.floor(game.time * 14)) * 180;
      ctx.beginPath(); ctx.moveTo(lx, ly); ctx.lineTo(lx + 26 + spd * 0.5, ly); ctx.stroke();
    }
  }
}

/* ============================== HUD ==================================== */

function panel(x, y, w, h) {
  ctx.fillStyle = "rgba(10,22,38,0.55)";
  ctx.strokeStyle = "rgba(255,255,255,0.14)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, 9);
  ctx.fill(); ctx.stroke();
}

function drawHUD() {
  const p = plane;
  const speedKmh = Math.round(Math.hypot(p.vx, p.vy) * 3.6);
  const altM = Math.max(0, Math.round(p.y - terrainHeight(p.x)));
  const vs = p.vy;

  ctx.textAlign = "left";
  // Left cluster: speed / altitude / vertical speed
  panel(14, 14, 168, 86);
  ctx.fillStyle = "#cfe6ff";
  ctx.font = "600 11px 'Avenir Next','Segoe UI',sans-serif";
  ctx.fillText("SPEED", 26, 34);
  ctx.fillText("ALT (AGL)", 26, 62);
  ctx.fillText("V/S", 26, 90);
  ctx.font = "700 17px 'Avenir Next','Segoe UI',sans-serif";
  ctx.fillStyle = p.stalled ? "#ff6b6b" : "#ffffff";
  ctx.fillText(speedKmh + " km/h", 92, 35);
  ctx.fillStyle = "#ffffff";
  ctx.fillText(altM + " m", 92, 63);
  ctx.fillStyle = vs < -6 ? "#ffb703" : "#ffffff";
  ctx.fillText((vs >= 0 ? "+" : "") + vs.toFixed(1), 92, 91);

  // Throttle bar
  panel(14, 108, 168, 34);
  ctx.fillStyle = "#cfe6ff";
  ctx.font = "600 11px 'Avenir Next','Segoe UI',sans-serif";
  ctx.fillText("THR", 26, 129);
  ctx.fillStyle = "rgba(255,255,255,0.18)";
  ctx.fillRect(62, 118, 106, 10);
  ctx.fillStyle = keys.boost ? "#ff9f1c" : "#57cc99";
  ctx.fillRect(62, 118, 106 * p.throttle, 10);
  if (p.boostHeat > 0.02) { // boost heat under the throttle
    ctx.fillStyle = p.boostHeat > 0.85 ? "#ff5252" : "#ffd166";
    ctx.fillRect(62, 131, 106 * p.boostHeat, 4);
  }

  // Right cluster: score / gates / time
  panel(viewW - 182, 14, 168, 86);
  ctx.fillStyle = "#cfe6ff";
  ctx.font = "600 11px 'Avenir Next','Segoe UI',sans-serif";
  ctx.fillText("SCORE", viewW - 170, 34);
  ctx.fillText("GATES", viewW - 170, 62);
  ctx.fillText("TIME", viewW - 170, 90);
  ctx.font = "700 17px 'Avenir Next','Segoe UI',sans-serif";
  ctx.fillStyle = "#ffd166";
  ctx.fillText(String(game.score), viewW - 106, 35);
  ctx.fillStyle = "#ffffff";
  ctx.fillText(game.gatesHit + " / " + gates.length, viewW - 106, 63);
  ctx.fillText(game.time.toFixed(1) + "s", viewW - 106, 91);

  // Wind indicator
  const progress = clamp(p.x / WORLD.runwayX, 0, 1);
  const w = windAt(p.x, game.time, progress);
  ctx.fillStyle = "rgba(207,230,255,0.85)";
  ctx.font = "600 11px 'Avenir Next','Segoe UI',sans-serif";
  ctx.textAlign = "center";
  const wtxt = Math.abs(w.x) < 0.8 && Math.abs(w.y) < 0.8 ? "WIND calm"
    : "WIND " + (w.x < 0 ? "◀ head " : "▶ tail ") + Math.abs(w.x).toFixed(0) + " · " + (w.y >= 0 ? "▲ " : "▼ ") + Math.abs(w.y).toFixed(0);
  ctx.fillText(wtxt, viewW / 2, 30);

  // Stall warning
  if (p.stalled) {
    const blink = Math.sin(game.time * 14) > -0.2;
    if (blink) {
      ctx.fillStyle = "#ff5252";
      ctx.font = "800 26px 'Avenir Next','Segoe UI',sans-serif";
      ctx.fillText("⚠ STALL — NOSE DOWN, ADD POWER", viewW / 2, 74);
    }
  }

  // Centre message toast
  if (game.messageT > 0 && game.message) {
    ctx.font = "700 20px 'Avenir Next','Segoe UI',sans-serif";
    const tw = ctx.measureText(game.message).width;
    ctx.fillStyle = "rgba(10,22,38,0.6)";
    ctx.beginPath(); ctx.roundRect(viewW / 2 - tw / 2 - 16, 96, tw + 32, 34, 8); ctx.fill();
    ctx.fillStyle = "#ffe9a8";
    ctx.fillText(game.message, viewW / 2, 119);
  }

  drawMinimap();
}

function drawMinimap() {
  const w = Math.min(430, viewW - 40), h = 44;
  const x = (viewW - w) / 2, y = viewH - h - 12;
  panel(x, y, w, h);
  const X = (wx) => x + 8 + (wx / (WORLD.runwayX + WORLD.runwayLength)) * (w - 16);
  // Terrain profile
  ctx.strokeStyle = "rgba(140,220,140,0.7)";
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  for (let i = 0; i <= 60; i++) {
    const wx = (i / 60) * (WORLD.runwayX + WORLD.runwayLength);
    const sy = y + h - 6 - (terrainHeight(wx) / 700) * (h - 12);
    if (i === 0) ctx.moveTo(X(wx), sy); else ctx.lineTo(X(wx), sy);
  }
  ctx.stroke();
  // Gates
  for (const g of gates) {
    ctx.fillStyle = g.scored ? "#5affaa" : g.passed ? "rgba(160,170,180,0.5)" : "#ffd166";
    ctx.beginPath(); ctx.arc(X(g.x), y + h - 6 - (g.y / 700) * (h - 12), 2.6, 0, TAU); ctx.fill();
  }
  // Runway
  ctx.fillStyle = "#e8eef5";
  ctx.fillRect(X(WORLD.runwayX), y + h - 9, Math.max(6, X(WORLD.runwayX + WORLD.runwayLength) - X(WORLD.runwayX)), 3);
  // Plane marker
  ctx.fillStyle = "#ff5964";
  ctx.beginPath();
  const px = X(plane.x), py = y + h - 6 - (plane.y / 700) * (h - 12);
  ctx.moveTo(px, py - 5); ctx.lineTo(px - 4, py + 4); ctx.lineTo(px + 4, py + 4); ctx.closePath();
  ctx.fill();
}

/* ============================== screens ================================ */

function bigTitle(text, y, size, color) {
  ctx.font = `800 ${size}px 'Avenir Next','Segoe UI',sans-serif`;
  ctx.textAlign = "center";
  ctx.fillStyle = "rgba(8,18,32,0.45)";
  ctx.fillText(text, viewW / 2 + 2, y + 3);
  ctx.fillStyle = color || "#ffffff";
  ctx.fillText(text, viewW / 2, y);
}

function dimScreen(alpha) {
  ctx.fillStyle = `rgba(7,16,30,${alpha})`;
  ctx.fillRect(0, 0, viewW, viewH);
}

function drawTitle() {
  dimScreen(0.28);
  bigTitle("SKYLINE RUNNER", viewH * 0.30, Math.min(54, viewW * 0.075), "#ffd166");
  ctx.font = "500 16px 'Avenir Next','Segoe UI',sans-serif";
  ctx.textAlign = "center";
  ctx.fillStyle = "#eaf4ff";
  ctx.fillText("Thread the gates. Ride the gusts. Land it like you mean it.", viewW / 2, viewH * 0.30 + 34);

  const lines = [
    "↑ / W  pitch up        ↓ / S  pitch down",
    "→ / D  throttle up     ← / A  throttle down",
    "SPACE  boost (watch the heat)     P  pause     M  mute",
    "",
    "Score gates near their centre for up to 200 pts.",
    "Too slow + nose high = STALL. The last gate reveals the runway:",
    "touch down slow, level and gentle to bank the landing bonus.",
  ];
  ctx.font = "500 14.5px 'Avenir Next','Segoe UI',sans-serif";
  lines.forEach((ln, i) => ctx.fillText(ln, viewW / 2, viewH * 0.46 + i * 21));

  const pulse = 0.72 + Math.sin(game.time * 4) * 0.28;
  ctx.font = "800 21px 'Avenir Next','Segoe UI',sans-serif";
  ctx.fillStyle = `rgba(255,209,102,${pulse.toFixed(2)})`;
  ctx.fillText("PRESS ENTER OR TAP TO FLY", viewW / 2, viewH * 0.78);
  if (game.best > 0) {
    ctx.font = "600 14px 'Avenir Next','Segoe UI',sans-serif";
    ctx.fillStyle = "#cfe6ff";
    ctx.fillText("Best score: " + game.best, viewW / 2, viewH * 0.78 + 28);
  }
}

function drawEndScreen(landed) {
  dimScreen(0.45);
  bigTitle(landed ? "TOUCHDOWN!" : "CRASHED", viewH * 0.32, 46, landed ? "#5affaa" : "#ff6b6b");
  ctx.textAlign = "center";
  ctx.fillStyle = "#eaf4ff";
  ctx.font = "500 16px 'Avenir Next','Segoe UI',sans-serif";
  if (landed) {
    ctx.fillText(game.landingGrade, viewW / 2, viewH * 0.32 + 36);
  } else {
    ctx.fillText(game.endReason, viewW / 2, viewH * 0.32 + 36);
  }
  ctx.font = "700 24px 'Avenir Next','Segoe UI',sans-serif";
  ctx.fillStyle = "#ffd166";
  ctx.fillText("Score  " + game.score, viewW / 2, viewH * 0.50);
  ctx.font = "500 15px 'Avenir Next','Segoe UI',sans-serif";
  ctx.fillStyle = "#eaf4ff";
  ctx.fillText(`Gates ${game.gatesHit}/${gates.length} · Time ${game.time.toFixed(1)}s · Best ${game.best}`,
    viewW / 2, viewH * 0.50 + 30);
  const pulse = 0.72 + Math.sin(game.time * 4) * 0.28;
  ctx.font = "800 19px 'Avenir Next','Segoe UI',sans-serif";
  ctx.fillStyle = `rgba(255,209,102,${pulse.toFixed(2)})`;
  ctx.fillText("PRESS R OR ENTER TO FLY AGAIN", viewW / 2, viewH * 0.68);
}

function drawPaused() {
  dimScreen(0.5);
  bigTitle("PAUSED", viewH * 0.44, 40, "#ffffff");
  ctx.font = "500 15px 'Avenir Next','Segoe UI',sans-serif";
  ctx.textAlign = "center";
  ctx.fillStyle = "#cfe6ff";
  ctx.fillText("P to resume · R to restart", viewW / 2, viewH * 0.44 + 34);
}

/* ============================== main loop ============================== */

function render() {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  // Screen shake offsets the whole scene.
  if (game.shake > 0.003) {
    const s = game.shake * 9;
    ctx.translate((Math.random() - 0.5) * s, (Math.random() - 0.5) * s);
  }
  drawSky();
  drawClouds(0);
  drawFarHills();
  drawClouds(1);
  drawTerrain();
  drawRunway();
  drawGates();
  drawParticles();
  drawClouds(2);
  if (!plane.dead || game.state === STATE.CRASHED) drawPlane();

  if (game.state === STATE.PLAY || game.state === STATE.PAUSED) drawHUD();
  if (game.state === STATE.TITLE) { drawHUD_preview(); drawTitle(); }
  if (game.state === STATE.PAUSED) drawPaused();
  if (game.state === STATE.CRASHED) drawEndScreen(false);
  if (game.state === STATE.LANDED) drawEndScreen(true);
}

// On the title screen, show a ghost of the HUD layout so players learn it.
function drawHUD_preview() { /* intentionally minimal: title text carries it */ }

let lastTs = 0;
function frame(ts) {
  requestAnimationFrame(frame);
  const now = ts / 1000;
  let dt = Math.min(now - (lastTs || now), 0.05);
  lastTs = now;
  dt *= game.slowmo;

  // Global keys
  if (consume("KeyM")) { audio.muted = !audio.muted; say(audio.muted ? "Sound off" : "Sound on", 1); }
  if (consume("Enter")) {
    audio.unlock();
    if (game.state === STATE.TITLE || game.state === STATE.CRASHED || game.state === STATE.LANDED) {
      resetRun(); game.state = STATE.PLAY;
    }
  }
  if (consume("KeyR")) {
    if (game.state !== STATE.TITLE) { audio.unlock(); resetRun(); game.state = STATE.PLAY; }
  }
  if (consume("KeyP")) {
    if (game.state === STATE.PLAY) game.state = STATE.PAUSED;
    else if (game.state === STATE.PAUSED) game.state = STATE.PLAY;
  }
  if (game.state === STATE.PLAY) {
    game.time += dt;
    stepPlane(dt);
    audio.engine(plane.throttle, Math.hypot(plane.vx, plane.vy) * 3.6, true);
  } else {
    audio.engine(0, 0, false);
    if (game.state === STATE.TITLE) {
      // Gentle attract mode: the plane bobs on the title screen.
      plane.y = terrainHeight(plane.x) + 150 + Math.sin(now * 0.8) * 14;
      plane.pitch = Math.sin(now * 0.8 + 0.6) * 0.05;
      plane.propPhase += dt * 22;
    }
  }

  game.shake = Math.max(0, game.shake - dt * 2.4);
  if (game.messageT > 0) game.messageT -= dt;
  updateParticles(dt);
  updateCamera(dt);
  render();
}

// Tap / click to start from the title and end screens (registered once).
canvas.addEventListener("pointerdown", () => {
  audio.unlock();
  if (game.state === STATE.TITLE || game.state === STATE.CRASHED || game.state === STATE.LANDED) {
    resetRun();
    game.state = STATE.PLAY;
  }
});

resetRun();
game.state = STATE.TITLE;
requestAnimationFrame(frame);
