// The glass: fills with water as the day goes on. Full to the faint line means the
// goal is met; a small marker on the side shows where the drinker should be by now.
import { isGoalMet } from "../logic.js";
import { reducedMotion, svg } from "./dom.js";

// Geometry in SVG user units (viewBox 0 0 120 160).
const RIM_Y = 10;
const GOAL_Y = 30;   // water level when the goal is met
const BASE_Y = 150;
const EMPTY_Y = BASE_Y + 8; // pushes the wave below the base
const SIDE_END_Y = 136;     // where the tapered sides meet the rounded base
const OUTLINE_D = "M15 10 L23 136 Q24 150 38 150 L82 150 Q96 150 97 136 L105 10";
// Two wave periods wider than the glass, so sliding it sideways by one period loops cleanly.
const WAVE_D = "M-120 0 Q-105 -3.5 -90 0 T-60 0 T-30 0 T0 0 T30 0 T60 0 T90 0 T120 0 T150 0 T180 0 T210 0 T240 0 V14 H-120 Z";
const OVERFILL = 0.25; // past the goal, the last quarter-goal fills the space up to the rim
const SLOSH_MS = 1400;
const WATER_DEPTH = BASE_Y - RIM_Y; // surface to base when the glass is full

const rightEdgeX = (y) => 105 - ((Math.min(y, SIDE_END_Y) - RIM_Y) / (SIDE_END_Y - RIM_Y)) * 8;

let vesselSeq = 0;

/** Where the surface sits for an amount drunk against a goal. */
export function levelY(totalMl, goalMl) {
  if (totalMl <= 0) return EMPTY_Y;
  if (totalMl <= goalMl) return BASE_Y - (totalMl / goalMl) * (BASE_Y - GOAL_Y);
  const over = Math.min(1, (totalMl - goalMl) / (goalMl * OVERFILL));
  return GOAL_Y - over * (GOAL_Y - RIM_Y - 6);
}

/**
 * @returns {{ root: SVGElement, paint: (v: { totalMl: number, goalMl: number, expectedMl: number, showPace: boolean }) => void, slosh: () => void }}
 */
export function createVessel() {
  const id = ++vesselSeq;
  const clipId = `vessel-clip-${id}`;
  const fillId = `vessel-fill-${id}`;
  const water = svg("g", { class: "water" }, [
    svg("path", { class: "wave wave-back", d: WAVE_D }),
    svg("rect", { class: "water-body", x: 0, y: 6, width: 120, height: 200, fill: `url(#${fillId})` }),
    svg("path", { class: "wave wave-front", d: WAVE_D, fill: `url(#${fillId})` }),
  ]);
  water.style.transform = `translateY(${EMPTY_Y}px)`;
  const pace = svg("path", { class: "pace-mark", d: "M0 0 h7" });
  pace.style.display = "none";
  const root = svg("svg", { class: "vessel", viewBox: "0 0 120 160", "aria-hidden": "true" }, [
    svg("defs", {}, [
      svg("clipPath", { id: clipId }, [svg("path", { d: `${OUTLINE_D} Z` })]),
      // In the water's own units, so the colour deepens from the surface down and
      // travels with the level instead of restarting on each shape.
      svg("linearGradient", { id: fillId, gradientUnits: "userSpaceOnUse", x1: 0, y1: -4, x2: 0, y2: WATER_DEPTH }, [
        svg("stop", { class: "water-top", offset: 0 }),
        svg("stop", { class: "water-bottom", offset: 1 }),
      ]),
    ]),
    svg("path", { class: "glass-body", d: `${OUTLINE_D} Z` }),
    svg("g", { "clip-path": `url(#${clipId})` }, [water]),
    svg("line", { class: "goal-line", x1: 22, y1: GOAL_Y, x2: 98, y2: GOAL_Y }),
    svg("path", { class: "outline", d: OUTLINE_D }),
    pace,
    svg("g", { class: "done-mark" }, [
      svg("circle", { cx: 60, cy: 88, r: 17 }),
      svg("path", { d: "M52 88.5 l5.5 5.5 l11 -11.5" }),
    ]),
  ]);
  let sloshTimer = 0;

  function paint({ totalMl, goalMl, expectedMl, showPace }) {
    water.style.transform = `translateY(${levelY(totalMl, goalMl)}px)`;
    root.classList.toggle("is-done", isGoalMet(totalMl, goalMl));
    const paceOn = showPace && expectedMl > 0 && expectedMl < goalMl;
    pace.style.display = paceOn ? "" : "none";
    if (paceOn) {
      const y = levelY(expectedMl, goalMl);
      pace.setAttribute("d", `M${rightEdgeX(y) + 4} ${y} h7`);
    }
  }

  /** A moment of livelier water, right after a drink goes in. */
  function slosh() {
    if (reducedMotion()) return;
    root.classList.add("is-sloshing");
    clearTimeout(sloshTimer);
    sloshTimer = setTimeout(() => root.classList.remove("is-sloshing"), SLOSH_MS);
  }

  return { root, paint, slosh };
}

/** The small glass used as the app's mark. */
export function glassIcon() {
  return svg("svg", { class: "mark", viewBox: "0 0 24 32", "aria-hidden": "true" }, [
    svg("path", { class: "mark-fill", d: "M5.2 14 L6.6 28 Q6.8 30 9 30 L15 30 Q17.2 30 17.4 28 L18.8 14 Q15 12 12 14 T5.2 14 Z" }),
    svg("path", { class: "mark-outline", d: "M4 3 L6.6 28 Q6.8 30 9 30 L15 30 Q17.2 30 17.4 28 L20 3" }),
  ]);
}
