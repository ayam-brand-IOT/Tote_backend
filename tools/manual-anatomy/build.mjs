import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SKILL_ROOT = process.env.ANATOMY_SKILL_ROOT || join(homedir(), ".agents", "skills", "anatomy");
const k = await import(pathToFileURL(join(SKILL_ROOT, "kit", "iso-kit.mjs")));
const { kitScript } = await import(pathToFileURL(join(SKILL_ROOT, "scripts", "inline-kit.mjs")));

const W = 760;
const H = 610;
const LANE_X = 103;
const STATION_X = { inbound: LANE_X, outbound: -LANE_X };
const RAIL_FROM = -150;
const RAIL_TO = 150;
const FLOOR = { x: -188, y: -170, w: 376, d: 340, r: 10 };

const P = k.fitProjection(
  [
    ...k.boxCorners(FLOOR, -8, 0),
    [-190, -170, 190],
    [190, 170, 190],
    [0, 0, 230],
  ],
  W,
  H,
  { pad: 34, headroom: 8, azimuth: 43, elevation: 31 },
);

const at = (point) => k.iso(point, P);
const S = (paths, style = {}) => k.solidSvg(paths, style);
const L = (d, style = {}) => k.lineSvg(d, style);
const D = (points, style = {}) => k.dotsSvg(points, style);
const path3 = (points, closed = false) => k.pathOf(points.map(at), closed);
const poly3 = (points, className) => `<path class="${className}" d="${path3(points, true)}"/>`;

const box = (plan, z, height, { tone = "mid", className, lit = false, steps = 4, bevel = 0.5, inner = "" } = {}) =>
  S(k.slabOf(plan, z, height, P, steps, bevel), { tone, className, lit, inner });

const cylinder = (x, y, radius, z, height, { tone = "mid", className, lit = false, steps = 28, bevel = 0.35 } = {}) =>
  S(k.cylinder(x, y, radius, z, height, P, steps, bevel), { tone, className, lit });

const staticBack = [];
const staticMid = [];
const staticFront = [];
let partCount = 0;

function add(target, name, svg, attrs = "") {
  target.push(`<g class="anatomy-part" data-name="${name}"${attrs}>${svg}</g>`);
  partCount += 1;
}

function stationAttr(station) {
  return ` data-station="${station}"`;
}

add(staticBack, "floor.halo", `<path class="iso-halo" d="${k.haloOf(FLOOR, -8, 8, P)}"/>`);
add(staticBack, "floor", box(FLOOR, -8, 8, { tone: "mid", steps: 8, bevel: 1.2 }));
add(staticBack, "floor.seam", L(k.planOutline(k.insetPlan(FLOOR, 8), 0, P), { tone: "faint" }));

for (const [index, [x, y]] of k.corners(FLOOR, 20).entries()) {
  add(staticBack, `floor.foot.${index}`, cylinder(x, y, 7, -13, 5, { tone: "lo" }));
}

function door(station, x, y, side) {
  const attrs = stationAttr(station);
  const width = 76;
  const postX = [x - width / 2, x + width / 2];
  postX.forEach((px, index) => {
    add(staticBack, `${station}.door.post.${index}`, box({ x: px - 4, y: y - 5, w: 8, d: 10, r: 1 }, 0, 112, { tone: "mid" }), attrs);
  });
  add(staticBack, `${station}.door.header`, box({ x: x - width / 2, y: y - 5, w: width, d: 10, r: 1 }, 112, 9, { tone: "mid" }), attrs);
  add(staticBack, `${station}.door.threshold`, box({ x: x - width / 2 + 5, y: y - 8, w: width - 10, d: 16, r: 1 }, 0, 3, { tone: "lo" }), attrs);
  const panelY = y + side * 6;
  add(staticBack, `${station}.door.panel`, poly3([
    [x - width / 2 + 7, panelY, 8],
    [x + width / 2 - 7, panelY, 8],
    [x + width / 2 - 7, panelY, 105],
    [x - width / 2 + 7, panelY, 105],
  ], "door-panel"), attrs);
}

door("inbound", STATION_X.inbound, RAIL_TO + 2, 1);
door("outbound", STATION_X.outbound, RAIL_TO + 2, 1);

function conveyor(station, x) {
  const attrs = stationAttr(station);
  [-35, 35].forEach((dx, index) => {
    add(staticBack, `${station}.rail.${index}`, box({ x: x + dx - 3, y: RAIL_FROM, w: 6, d: RAIL_TO - RAIL_FROM, r: 1 }, 9, 6, { tone: "mid" }), attrs);
  });

  const rollers = [];
  for (let y = RAIL_FROM + 8; y <= RAIL_TO - 8; y += 17) rollers.push(y);
  rollers.forEach((y, index) => {
    add(staticBack, `${station}.roller.${index}`, box({ x: x - 31, y: y - 2.2, w: 62, d: 4.4, r: 2.2 }, 14, 4.2, { tone: index % 2 ? "mid" : "hi", bevel: 0.7 }), attrs);
  });

  [-50, 50].forEach((y, row) => {
    [-30, 30].forEach((dx, col) => {
      add(staticBack, `${station}.scale.support.${row}.${col}`, box({ x: x + dx - 3, y: y - 3, w: 6, d: 6, r: 1 }, 0, 10, { tone: "lo" }), attrs);
    });
  });
  add(staticBack, `${station}.scale`, box({ x: x - 38, y: -38, w: 76, d: 76, r: 3 }, 9, 5, { tone: "lo", bevel: 0.8 }), attrs);
  add(staticBack, `${station}.scale.top`, L(k.planOutline({ x: x - 34, y: -34, w: 68, d: 68, r: 2 }, 14, P, 4), { tone: "mid" }), attrs);

  [-1, 1].forEach((side, index) => {
    add(staticBack, `${station}.endstop.${index}`, box({ x: x + side * 32 - 3, y: -43, w: 6, d: 10, r: 1 }, 14, 9, { tone: "mid" }), attrs);
  });
}

conveyor("inbound", STATION_X.inbound);
conveyor("outbound", STATION_X.outbound);

function stationFrame(station, x) {
  const attrs = stationAttr(station);
  const postXs = [x - 47, x + 47];
  const postYs = [-48, 48];
  postXs.forEach((px, xi) => postYs.forEach((py, yi) => {
    add(staticMid, `${station}.frame.post.${xi}.${yi}`, box({ x: px - 3, y: py - 3, w: 6, d: 6, r: 1 }, 0, 112, { tone: "mid" }), attrs);
  }));
  postYs.forEach((py, index) => {
    add(staticMid, `${station}.frame.cross.${index}`, box({ x: x - 47, y: py - 3, w: 94, d: 6, r: 1 }, 108, 7, { tone: "mid" }), attrs);
  });
  postXs.forEach((px, index) => {
    add(staticMid, `${station}.frame.side.${index}`, box({ x: px - 3, y: -48, w: 6, d: 96, r: 1 }, 108, 7, { tone: "mid" }), attrs);
  });
}

stationFrame("inbound", STATION_X.inbound);
stationFrame("outbound", STATION_X.outbound);

function cabinet(station, x, faceX) {
  const attrs = stationAttr(station);
  const plan = { x: x - 17, y: -22, w: 34, d: 44, r: 2 };
  add(staticMid, `${station}.cabinet.body`, box(plan, 50, 58, { tone: "mid", bevel: 0.8 }), attrs);
  add(staticMid, `${station}.cabinet.door`, L(k.sideSeam(plan, 78, P, 4), { tone: "lo" }), attrs);
  const sign = faceX < 0 ? -1 : 1;
  const fx = x + sign * 17.2;
  const display = [
    [fx, -13, 96], [fx, 5, 96], [fx, 5, 104], [fx, -13, 104],
  ];
  add(staticFront, `${station}.cabinet.display`, poly3(display, "cabinet-display"), attrs);
  const buttons = [[-10, 87], [1, 87], [12, 87], [1, 72]].map(([y, z]) => at([fx, y, z]));
  add(staticFront, `${station}.cabinet.buttons`, D(buttons, { size: 3.2, tone: "hi" }), attrs);
  add(staticFront, `${station}.cabinet.labels`, D(buttons.map(([cx, cy]) => [cx, cy + 6]), { size: 0.55, tone: "lo" }), attrs);
}

cabinet("inbound", 164, 1);
cabinet("outbound", -164, -1);

function centralMachine() {
  add(staticMid, "machine.hopper.leg.0", box({ x: -48, y: -40, w: 7, d: 7, r: 1 }, 72, 76, { tone: "mid" }));
  add(staticMid, "machine.hopper.leg.1", box({ x: 41, y: -40, w: 7, d: 7, r: 1 }, 72, 76, { tone: "mid" }));
  add(staticMid, "machine.hopper.leg.2", box({ x: -48, y: 33, w: 7, d: 7, r: 1 }, 72, 76, { tone: "mid" }));
  add(staticMid, "machine.hopper.leg.3", box({ x: 41, y: 33, w: 7, d: 7, r: 1 }, 72, 76, { tone: "mid" }));
  add(staticMid, "machine.hopper.lower", box({ x: -62, y: -49, w: 124, d: 98, r: 4 }, 144, 34, { tone: "mid", bevel: 1.2 }));
  add(staticMid, "machine.hopper.upper", box({ x: -72, y: -56, w: 144, d: 112, r: 5 }, 178, 36, { tone: "mid", bevel: 1.4 }));
  add(staticMid, "machine.hopper.rim", L(k.planOutline({ x: -66, y: -50, w: 132, d: 100, r: 4 }, 214, P, 6), { tone: "hi" }));
  add(staticMid, "machine.motor", box({ x: -30, y: 56, w: 60, d: 35, r: 5 }, 151, 46, { tone: "mid", bevel: 1.4 }));
  add(staticMid, "machine.gearbox", box({ x: -21, y: 44, w: 42, d: 20, r: 3 }, 137, 34, { tone: "hi", bevel: 0.8 }));
  add(staticMid, "machine.trough", box({ x: -142, y: -19, w: 284, d: 38, r: 8 }, 112, 38, { tone: "mid", bevel: 1.4 }));
  add(staticMid, "machine.trough.opening", poly3([[-132, -19.2, 122], [132, -19.2, 122], [132, -19.2, 143], [-132, -19.2, 143]], "auger-window"));
  add(staticMid, "machine.shaft", box({ x: -132, y: -2.2, w: 264, d: 4.4, r: 2.2 }, 130, 4.4, { tone: "hi", lit: true, bevel: 0.6 }));

  for (let index = 0; index < 18; index += 1) {
    const x = -124 + index * 14.5;
    const d = path3([[x - 5, -13, 123], [x + 5, 13, 143]]);
    add(staticFront, `machine.auger.flight.${index}`, L(d, { tone: index % 2 ? "mid" : "hi", className: "auger-flight", free: true }));
  }

  [-1, 1].forEach((side, index) => {
    const x = side * 142;
    add(staticMid, `machine.bearing.${index}`, cylinder(x, 0, 13, 116, 30, { tone: "mid" }));
    const chuteX = side * LANE_X;
    add(staticMid, `machine.throat.${index}`, box({ x: chuteX - 18, y: -15, w: 36, d: 30, r: 6 }, 98, 26, { tone: "mid", bevel: 1.2 }));
    add(staticMid, `machine.chute.${index}`, cylinder(chuteX, 0, 13, 62, 42, { tone: "mid", steps: 32, bevel: 0.8 }));
    add(staticMid, `machine.chute.collar.top.${index}`, cylinder(chuteX, 0, 16, 96, 7, { tone: "hi", bevel: 0.8 }));
    add(staticMid, `machine.chute.collar.bottom.${index}`, cylinder(chuteX, 0, 15, 60, 7, { tone: "hi", bevel: 0.8 }));
  });
}

centralMachine();

function waterAssembly(station, x, side) {
  const attrs = stationAttr(station);
  const nozzleX = x + side * 28;
  const hose = path3([[side * 38, 43, 174], [side * 62, 35, 142], [nozzleX, 28, 112], [nozzleX, 12, 95]]);
  add(staticFront, `${station}.water.hose`, L(hose, { tone: "lo", className: "water-hose", free: true }), attrs);
  add(staticFront, `${station}.water.regulator`, cylinder(nozzleX, 20, 7, 100, 16, { tone: "mid" }), attrs);
  add(staticFront, `${station}.water.valve`, box({ x: nozzleX - 7, y: 8, w: 14, d: 16, r: 3 }, 88, 13, { tone: "mid" }), attrs);
  add(staticFront, `${station}.water.nozzle`, cylinder(nozzleX, 0, 5, 66, 24, { tone: "hi" }), attrs);
}

waterAssembly("inbound", STATION_X.inbound, -1);
waterAssembly("outbound", STATION_X.outbound, 1);

function tote(station, x, loaded = false) {
  const attrs = ` data-part="tote-${station}"${stationAttr(station)}`;
  const parts = [];
  const z = 19;
  parts.push(box({ x: x - 34, y: -30, w: 68, d: 60, r: 6 }, z, 4, { tone: "mid", className: "tote-blue", bevel: 1.2 }));
  parts.push(box({ x: x - 34, y: -30, w: 68, d: 5, r: 2 }, z + 3, 31, { tone: "mid", className: "tote-blue", bevel: 1 }));
  parts.push(box({ x: x - 34, y: 25, w: 68, d: 5, r: 2 }, z + 3, 31, { tone: "mid", className: "tote-blue", bevel: 1 }));
  parts.push(box({ x: x - 34, y: -25, w: 5, d: 50, r: 2 }, z + 3, 31, { tone: "mid", className: "tote-blue", bevel: 1 }));
  parts.push(box({ x: x + 29, y: -25, w: 5, d: 50, r: 2 }, z + 3, 31, { tone: "mid", className: "tote-blue", bevel: 1 }));
  parts.push(L(k.planOutline({ x: x - 36, y: -32, w: 72, d: 64, r: 7 }, z + 35, P, 6), { tone: "hi" }));
  parts.push(box({ x: x - 42, y: -7, w: 10, d: 14, r: 4 }, z + 22, 7, { tone: "mid", className: "tote-blue", bevel: 1 }));
  parts.push(box({ x: x + 32, y: -7, w: 10, d: 14, r: 4 }, z + 22, 7, { tone: "mid", className: "tote-blue", bevel: 1 }));

  const waterSurface = poly3([
    [x - 27, -22, z + 22], [x + 27, -22, z + 22], [x + 27, 22, z + 22], [x - 27, 22, z + 22],
  ], "tote-water-surface");
  parts.push(`<g data-fill="water">${waterSurface}</g>`);

  const ice = [];
  const positions = [[-21, -14], [-8, -17], [7, -13], [20, -15], [-16, -2], [-2, 1], [13, -1], [23, 6], [-20, 12], [-6, 15], [8, 12], [19, 17]];
  positions.forEach(([dx, dy], index) => {
    ice.push(box({ x: x + dx - 3, y: dy - 2.5, w: 6, d: 5, r: 1.5 }, z + 23 + (index % 3), 3.5, { tone: "hi", className: "ice-chunk", lit: true, bevel: 0.7 }));
  });
  parts.push(`<g data-fill="ice">${ice.join("")}</g>`);

  if (loaded) {
    const fish = [];
    [[-18, -10, 12, 5], [1, -14, 15, 5], [15, -2, 11, 5], [-9, 3, 16, 6], [9, 11, 14, 5], [-20, 14, 10, 5]].forEach(([dx, dy, w, d], index) => {
      fish.push(box({ x: x + dx - w / 2, y: dy - d / 2, w, d, r: d / 2 }, z + 19 + (index % 2) * 2, 4, { tone: "mid", className: "fish-load", bevel: 1 }));
    });
    parts.push(`<g data-fill="product">${fish.join("")}</g>`);
  }

  return `<g class="tote-assembly"${attrs}>${parts.join("")}</g>`;
}

const toteInbound = tote("inbound", STATION_X.inbound, false);
const toteOutbound = tote("outbound", STATION_X.outbound, true);

function fallingIce(station, x) {
  const circles = Array.from({ length: 11 }, (_, index) => {
    const [cx, cy] = at([x + ((index % 3) - 1) * 4, (index % 2 ? 2 : -2), 58 - index * 3.6]);
    return `<circle class="falling-ice-piece" cx="${cx.toFixed(2)}" cy="${cy.toFixed(2)}" r="${(2.1 + (index % 3) * 0.45).toFixed(2)}" style="--fall-delay:${index * -110}ms"/>`;
  }).join("");
  return `<g data-stream="ice-${station}" data-station="${station}" class="falling-ice">${circles}</g>`;
}

function waterStream(station, x) {
  const nozzleX = x - Math.sign(x) * 28;
  const d = path3([[nozzleX, 0, 66], [nozzleX, 0, 44]]);
  return `<g data-stream="water-${station}" data-station="${station}" class="falling-water">${L(d, { tone: "hi", className: "water-stream", free: true })}</g>`;
}

const augerPellets = Array.from({ length: 13 }, (_, index) => {
  const [cx, cy] = at([0, -20, 134]);
  return `<circle data-auger-pellet="${index}" class="auger-pellet" cx="${cx.toFixed(2)}" cy="${cy.toFixed(2)}" r="${(2 + index % 3 * 0.4).toFixed(2)}"/>`;
}).join("");

const scene = k.figureSvg({
  width: W,
  height: H,
  label: "An isometric cutaway of the Tote dispensing system. Two mirrored roller lanes sit around one central ice machine, with both station doors facing the front. The reversible auger sends ice right to Inbound or left to Outbound. Each station also has a local water nozzle. An empty blue tote enters through the front Inbound door, while a loaded tote is completed at Outbound and leaves through the adjacent front door.",
  body: [
    staticBack.join(""),
    staticMid.join(""),
    `<g data-part="auger-pellets">${augerPellets}</g>`,
    `<g data-moving="inbound">${toteInbound}</g>`,
    `<g data-moving="outbound">${toteOutbound}</g>`,
    fallingIce("inbound", STATION_X.inbound),
    fallingIce("outbound", STATION_X.outbound),
    waterStream("inbound", STATION_X.inbound),
    waterStream("outbound", STATION_X.outbound),
    staticFront.join(""),
  ],
});

const customCss = `
*{box-sizing:border-box}
html,body{min-width:0;background:transparent!important}
body{margin:0;color:var(--anatomy-text);font:14px/1.55 "IBM Plex Sans",Inter,system-ui,sans-serif}
body.iso{--anatomy-muted:#929298}
body.iso[data-theme="light"]{--anatomy-muted:#686a70}
.iso-page{width:100%;margin:0;padding:2px 0 8px}
.anatomy-modes{display:flex;justify-content:center;margin:0 0 12px}
.anatomy-modes .join{display:inline-flex;padding:4px;border:1px solid var(--anatomy-faint);border-radius:6px;background:var(--anatomy-card);box-shadow:var(--anatomy-lift)}
.anatomy-mode.btn{min-height:38px;height:38px;padding:0 17px;border:0;border-radius:4px;background:transparent;color:var(--anatomy-text);font:700 12px/1 var(--anatomy-mono);letter-spacing:0;text-transform:none;box-shadow:none;transition:background .18s ease,color .18s ease,transform .18s ease}
.anatomy-mode.btn:hover{background:color-mix(in srgb,var(--anatomy-blue) 10%,transparent)}
.anatomy-mode.btn:active{transform:scale(.97)}
.anatomy-mode.is-active{background:var(--anatomy-strong)!important;color:var(--anatomy-card)!important}
.iso-figure{margin:0}
.iso-stage{position:relative;outline:none;cursor:default}
.iso-stage:focus-visible{outline:2px solid var(--anatomy-blue);outline-offset:-2px;border-radius:5px}
.iso-svg{max-height:690px}
.anatomy-part,[data-station]{transition:opacity .35s var(--anatomy-ease)}
.mode-inbound [data-station="outbound"],.mode-outbound [data-station="inbound"]{opacity:.22}
.mode-overview [data-moving]{opacity:.88}
.tote-blue .iso-fill{fill:#176da8}.tote-blue .iso-top{fill:#2c8ac4}.tote-blue .iso-shade[data-shade="0"]{fill:#0a4b75}.tote-blue .iso-shade[data-shade="1"]{fill:#0c5b8d}.tote-blue .iso-shade[data-shade="2"]{fill:#12699e}.tote-blue .iso-shade[data-shade="3"]{fill:#1c7eb7}
.fish-load .iso-fill{fill:#7b8790}.fish-load .iso-top{fill:#b5c0c7}.fish-load .iso-shade{fill:#59666f}
.ice-chunk .iso-fill,.ice-chunk .iso-top{fill:#ecf8ff}.ice-chunk .iso-shade{fill:#a7d7ee}
.tote-water-surface{fill:#4eb7df;fill-opacity:.58;stroke:#b9efff;stroke-width:.7}
.door-panel{fill:var(--anatomy-blue);fill-opacity:.08;stroke:var(--anatomy-lo);stroke-width:.7;stroke-dasharray:3 3}
.cabinet-display{fill:#19232a;stroke:var(--anatomy-hi);stroke-width:.65}
.auger-window{fill:#07131a;fill-opacity:.88;stroke:var(--anatomy-lo);stroke-width:.7}
.auger-flight{stroke-width:1.7;transition:stroke .25s ease,opacity .25s ease}
.direction-left .auger-flight:nth-of-type(odd),.direction-right .auger-flight:nth-of-type(even){stroke:var(--anatomy-lit);opacity:1}
.water-hose{stroke:var(--anatomy-blue)!important;stroke-width:2.5!important}
.auger-pellet,.falling-ice-piece{fill:#dff4ff;stroke:#6faac8;stroke-width:.5}
.falling-ice,.falling-water,[data-part="auger-pellets"]{pointer-events:none;transition:opacity .18s ease}
.falling-ice-piece{transform-box:fill-box;transform-origin:center;animation:ice-fall .7s linear infinite;animation-delay:var(--fall-delay)}
@keyframes ice-fall{0%{transform:translateY(-9px) rotate(0deg);opacity:0}18%{opacity:1}82%{opacity:1}100%{transform:translateY(12px) rotate(90deg);opacity:0}}
.water-stream{stroke:#45bfe7!important;stroke-width:3.2!important;stroke-linecap:round;stroke-dasharray:8 5;animation:water-flow .55s linear infinite}
@keyframes water-flow{to{stroke-dashoffset:-13}}
[data-stream],[data-part="auger-pellets"]{opacity:0}
[data-fill="ice"],[data-fill="water"]{opacity:0;transition:opacity .3s ease}
.fill-ice [data-fill="ice"],.fill-water [data-fill="water"]{opacity:1}
.iso-caption{max-width:78ch}
@media (max-width:560px){.anatomy-mode.btn{padding:0 10px;font-size:11px}.iso-plate{padding-bottom:86px}.iso-plate-corner[data-corner="hint"]{display:none}.iso-plate-corner[data-corner="readout"]{right:0;bottom:2px;left:0;width:100%;white-space:normal;text-align:center;line-height:1.35}.iso-keys{grid-template-columns:1fr!important}.iso-caption{font-size:12px}.iso-svg{min-height:390px}}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation-duration:.001ms!important;animation-iteration-count:1!important;transition-duration:.001ms!important}}
`;

const live = `
const P = ${JSON.stringify(P)};
const stage = document.querySelector('.iso-stage');
const readout = document.querySelector('[data-readout]');
const buttons = [...document.querySelectorAll('[data-mode]')];
const movers = {
  inbound: document.querySelector('[data-moving="inbound"]'),
  outbound: document.querySelector('[data-moving="outbound"]')
};
const streams = {
  inboundIce: document.querySelector('[data-stream="ice-inbound"]'),
  inboundWater: document.querySelector('[data-stream="water-inbound"]'),
  outboundIce: document.querySelector('[data-stream="ice-outbound"]'),
  outboundWater: document.querySelector('[data-stream="water-outbound"]'),
  auger: document.querySelector('[data-part="auger-pellets"]')
};
const pellets = [...document.querySelectorAll('[data-auger-pellet]')];
const still = matchMedia('(prefers-reduced-motion: reduce)');
const modes = ['overview','inbound','outbound'];
let mode = 'overview';
let elapsed = 0;
let last = 0;
let visible = false;
let frame = 0;
let touring = !still.matches;
let idleTimer = 0;
const clamp = (value, low=0, high=1) => Math.min(high, Math.max(low, value));
const smooth = (t) => { t = clamp(t); return t * t * (3 - 2 * t); };
const between = (t, from, to) => smooth((t - from) / (to - from));
const project = ([x,y,z]) => {
  const a = P.azimuth * Math.PI / 180, e = P.elevation * Math.PI / 180;
  const X = x * Math.cos(a) - y * Math.sin(a);
  const Y = (x * Math.sin(a) + y * Math.cos(a)) * Math.sin(e) - z * Math.cos(e);
  return [P.origin[0] + X * P.scale, P.origin[1] + Y * P.scale];
};
const setOpacity = (node, value) => { if (node) node.style.opacity = String(value); };
const setFill = (station, ice, water) => {
  const tote = document.querySelector('[data-part="tote-' + station + '"]');
  tote.classList.toggle('fill-ice', ice);
  tote.classList.toggle('fill-water', water);
};
function setMode(next, user = false) {
  mode = next;
  elapsed = 0;
  stage.className = 'iso-stage mode-' + mode;
  buttons.forEach((button) => {
    const active = button.dataset.mode === mode;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-selected', String(active));
    button.tabIndex = active ? 0 : -1;
  });
  if (user) {
    touring = false;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { touring = !still.matches; }, 9000);
  }
  run();
}
function auger(direction, amount, clock) {
  stage.classList.toggle('direction-left', direction === -1 && amount > .05);
  stage.classList.toggle('direction-right', direction === 1 && amount > .05);
  setOpacity(streams.auger, amount);
  pellets.forEach((pellet, index) => {
    const travel = ((clock * .42 + index / pellets.length) % 1);
    const x = direction * (8 + travel * 91);
    const [cx, cy] = project([x, -20 + Math.sin((travel + index) * 8) * 2.5, 134 + Math.cos((travel + index) * 9) * 2]);
    pellet.setAttribute('cx', cx.toFixed(2));
    pellet.setAttribute('cy', cy.toFixed(2));
  });
}
function drawOverview(t) {
  movers.inbound.setAttribute('transform', translateAlong(P, [0, 78 + Math.sin(t * .35) * 8, 0]));
  movers.outbound.setAttribute('transform', translateAlong(P, [0, 58 + Math.sin(t * .32 + 1.3) * 8, 0]));
  setFill('inbound', false, false);
  setFill('outbound', true, true);
  Object.values(streams).forEach((stream) => setOpacity(stream, 0));
  stage.classList.remove('direction-left','direction-right');
  readout.textContent = 'Overview · one reversible auger · two mirrored stations';
}
function drawInbound(t) {
  const p = (t % 11) / 11;
  const y = p < .22 ? 128 - between(p, 0, .22) * 128 : 0;
  movers.inbound.setAttribute('transform', translateAlong(P, [0, y, 0]));
  movers.outbound.setAttribute('transform', translateAlong(P, [0, 70, 0]));
  const ice = p >= .28 && p < .53;
  const water = p >= .62 && p < .80;
  const iceDone = p >= .53;
  const waterDone = p >= .80;
  setOpacity(streams.inboundIce, ice ? 1 : 0);
  setOpacity(streams.inboundWater, water ? 1 : 0);
  setOpacity(streams.outboundIce, 0);
  setOpacity(streams.outboundWater, 0);
  setFill('inbound', iceDone, waterDone);
  setFill('outbound', true, true);
  auger(1, ice ? 1 : 0, t);
  let text = 'Inbound · tote entering through the Inbound door';
  if (p >= .22 && p < .28) text = 'Inbound · tote centered on the scale';
  if (ice) text = 'Inbound · auger right · dispensing ice';
  if (p >= .53 && p < .62) text = 'Inbound · auger stopped · ice settling';
  if (water) text = 'Inbound · local valve open · dispensing water';
  if (p >= .80) text = 'Inbound · materials complete · tote remains on scale';
  readout.textContent = text;
}
function drawOutbound(t) {
  const p = (t % 11) / 11;
  const y = p < .78 ? 0 : between(p, .78, 1) * 132;
  movers.outbound.setAttribute('transform', translateAlong(P, [0, y, 0]));
  movers.inbound.setAttribute('transform', translateAlong(P, [0, 78, 0]));
  const water = p >= .10 && p < .32;
  const ice = p >= .43 && p < .68;
  setOpacity(streams.inboundIce, 0);
  setOpacity(streams.inboundWater, 0);
  setOpacity(streams.outboundWater, water ? 1 : 0);
  setOpacity(streams.outboundIce, ice ? 1 : 0);
  setFill('inbound', false, false);
  setFill('outbound', p >= .68, p >= .32);
  auger(-1, ice ? 1 : 0, t);
  let text = 'Outbound · loaded tote centered on the scale';
  if (water) text = 'Outbound · local valve open · dispensing water';
  if (p >= .32 && p < .43) text = 'Outbound · water stopped · settling';
  if (ice) text = 'Outbound · auger left · dispensing ice';
  if (p >= .68 && p < .78) text = 'Outbound · auger stopped · ice settling';
  if (p >= .78) text = 'Outbound · tote leaving through the Outbound door';
  readout.textContent = text;
}
function tick(now) {
  const dt = last ? Math.min((now - last) / 1000, .05) : 1/60;
  last = now;
  if (!still.matches) elapsed += dt;
  if (touring && elapsed > 11) setMode(modes[(modes.indexOf(mode) + 1) % modes.length]);
  if (mode === 'overview') drawOverview(elapsed);
  if (mode === 'inbound') drawInbound(elapsed);
  if (mode === 'outbound') drawOutbound(elapsed);
  frame = visible ? requestAnimationFrame(tick) : 0;
}
function run(){ if (!frame && visible) { last = 0; frame = requestAnimationFrame(tick); } }
buttons.forEach((button) => button.addEventListener('click', () => setMode(button.dataset.mode, true)));
const changeModeWithKeys = (event) => {
  if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
  event.preventDefault();
  let index = modes.indexOf(mode);
  if (event.key === 'ArrowLeft') index = Math.max(0, index - 1);
  if (event.key === 'ArrowRight') index = Math.min(modes.length - 1, index + 1);
  if (event.key === 'Home') index = 0;
  if (event.key === 'End') index = modes.length - 1;
  setMode(modes[index], true);
  if (event.currentTarget !== stage) buttons[index].focus();
};
stage.addEventListener('keydown', changeModeWithKeys);
buttons.forEach((button) => button.addEventListener('keydown', changeModeWithKeys));
new IntersectionObserver((entries) => {
  visible = entries[entries.length - 1].isIntersecting;
  if (visible) run();
  else if (frame) { cancelAnimationFrame(frame); frame = 0; }
}, { rootMargin: '120px 0px' }).observe(stage);
window.addEventListener('message', (event) => {
  if (event.data?.type === 'tote-manual-theme') document.body.dataset.theme = event.data.theme;
});
const reportHeight = () => parent.postMessage({ type:'tote-anatomy-height', height: document.documentElement.scrollHeight }, '*');
new ResizeObserver(reportHeight).observe(document.body);
window.addEventListener('load', reportHeight);
setMode('overview');
drawOverview(0);
`;

const body = `
<div class="anatomy-modes" role="tablist" aria-label="Choose a Tote station path">
  <div class="join">
    <button class="btn join-item anatomy-mode is-active" type="button" role="tab" aria-selected="true" data-mode="overview">Overview</button>
    <button class="btn join-item anatomy-mode" type="button" role="tab" aria-selected="false" data-mode="inbound">Inbound</button>
    <button class="btn join-item anatomy-mode" type="button" role="tab" aria-selected="false" data-mode="outbound">Outbound</button>
  </div>
</div>` + k.plateHtml({
  fig: "Fig 2",
  title: "Shared ice dispenser",
  hint: "Choose a path or use the arrow keys",
  readout: "Overview · one reversible auger · two mirrored stations",
  keys: [
    { mark: "lit", label: "Moving ice: the auger sends it toward only one station at a time" },
    { mark: "raised", label: "Blue tote: carried on rollers and stopped on the station scale" },
    { mark: "edge", label: "Blue hose and stream: each station has its own water delivery" },
  ],
  caption: "Inbound and Outbound are mirrored around one larger ice machine, and both doors face the front. Inbound receives an empty tote through its front door and dispenses ice before water. Outbound works with a loaded tote, dispenses water before ice, and releases the tote through its own front door. The auger reverses direction: right for Inbound, left for Outbound.",
  body: `<div class="iso-stage mode-overview" tabindex="0" role="application" aria-label="Interactive Tote dispensing system anatomy. Use left and right arrow keys to change station view.">${scene}</div>`,
});

let page = k.pageHtml({
  title: "Tote dispensing system anatomy",
  theme: "light",
  body: `<style>${customCss}</style>${body}`,
  script: kitScript() + live,
  width: 860,
});
page = page.replace("</head>", '<link rel="stylesheet" href="../daisyui.css"></head>');

const output = join(HERE, "..", "..", "public", "manual", "anatomy", "index.html");
writeFileSync(output, page);
console.log(`wrote ${output}`);
console.log(`purposeful parts: ${partCount + 2}`);
