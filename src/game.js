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
  runwayLength: 700,
  ceiling: 620,            // soft ceiling (metres above sea level datum)
};

function terrainHeight(x) {
  if (x > WORLD.runwayX - 260) {
    // Blend the hills down to a flat strip for the runway.
    const t = smoothstep(WORLD.runwayX - 260, WORLD.runwayX + 40, x);
    const hills = rawHills(x);
    return lerp(hills, 26, t);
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
    const y = clamp(ground + lift + swing, ground + 46, WORLD.ceiling - 60);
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
  best: Number(localStorage.getItem("skyline-best") || 0),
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
  plane.vx = 26; plane.vy = 0;
  plane.pitch = 0.04;
  plane.throttle = 0.55;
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
  liftCoef: 0.0038,      // lift accel per (m/s)^2 of airspeed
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
  ax += -Math.sin(p.pitch) * lift * 0.35;        // slight induced curve
  ay += Math.cos(p.pitch) * lift;

  // Drag opposes motion through the air.
  const drag = FM.dragCoef * speed * speed * (p.stalled ? 2.1 : 1);
  if (speed > 0.01) {
    ax += -(relVx / speed) * drag;
    ay += -(relVy / speed) * drag;
  }

  ay -= FM.gravity;

  // Stall behaviour: nose drops, plane mushily sinks, shake warns the pilot.
  if (p.stalled) {
    p.pitch = lerp(p.pitch, -0.18, dt * 1.6);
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
  if (wheelY > ground) { p.onGround = false; return; }

  const onRunway = p.x >= WORLD.runwayX && p.x <= WORLD.runwayX + WORLD.runwayLength;
  const sink = -p.vy;
  const speed = Math.hypot(p.vx, p.vy);

  if (onRunway && p.vx > 4 && sink < 4.2 && Math.abs(p.pitch) < 0.30) {
    // Rolling on the strip.
    p.onGround = true;
    p.y = ground + 7;
    p.vy = 0;
    p.pitch = lerp(p.pitch, 0, dt * 4);
    p.vx = Math.max(0, p.vx - dt * (2.2 + (p.throttle < 0.15 ? 5.5 : 0)));
    burst(p.x - 10, ground + 2, 1, "210,200,180", 12, 0.5, 2.2);
    if (p.vx <= 0.4) finishLanding();
    if (p.x > WORLD.runwayX + WORLD.runwayLength - 30 && p.vx > 6) {
      crash("You ran off the end of the runway.");
    }
  } else if (onRunway && sink >= 4.2) {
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
