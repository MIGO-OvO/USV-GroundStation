import type {
  GeoPoint,
  SurveyDensityPreset,
  SurveyEntryCorner,
  SurveyPlan,
  Waypoint,
} from "./types";

const EARTH_RADIUS_M = 6_378_137;
const EPSILON_M = 0.01;
const MIN_AREA_M2 = 10.0;
export const MAX_SURVEY_WAYPOINTS = 500;
export const MIN_SURVEY_SPACING_M = 1.0;

export const SURVEY_DENSITY_PRESETS: Record<
  Exclude<SurveyDensityPreset, "custom">,
  number
> = {
  dense: 5,
  medium: 10,
  sparse: 20,
};

export const DEFAULT_SURVEY_PLAN: SurveyPlan = {
  polygon: [],
  spacing_m: 10,
  angle_deg: 0,
  inward_margin_m: 5,
  turnaround_m: 0,
  entry_corner: "top_left",
  alternate_transects: false,
  refly_90_deg: false,
};

export interface SurveyStats {
  area_m2: number;
  transect_count: number;
  waypoint_count: number;
  total_distance_m: number;
  estimated_duration_s: number | null;
  exceeds_waypoint_limit: boolean;
  has_outside_turnaround: boolean;
}

export type SurveyResult =
  | {
      ok: true;
      waypoints: Waypoint[];
      transects: [GeoPoint, GeoPoint][];
      turnaroundSegments: [GeoPoint, GeoPoint][];
      stats: SurveyStats;
    }
  | {
      ok: false;
      error: string;
      area_m2: number;
    };

type Point = readonly [number, number];

export function densityPresetForSpacing(
  spacingM: number,
): SurveyDensityPreset {
  for (const [preset, value] of Object.entries(SURVEY_DENSITY_PRESETS)) {
    if (Math.abs(spacingM - value) < 1e-6) {
      return preset as Exclude<SurveyDensityPreset, "custom">;
    }
  }
  return "custom";
}

export function createDefaultWaterPolygon(
  centerLat: number,
  centerLon: number,
  widthM = 80,
  heightM = 60,
): GeoPoint[] {
  const scaleLat = (EARTH_RADIUS_M * Math.PI) / 180;
  const scaleLon =
    scaleLat * Math.max(1e-4, Math.cos((centerLat * Math.PI) / 180));
  const halfLat = heightM / 2 / scaleLat;
  const halfLon = widthM / 2 / scaleLon;
  return [
    { lat: centerLat + halfLat, lon: centerLon - halfLon },
    { lat: centerLat + halfLat, lon: centerLon + halfLon },
    { lat: centerLat - halfLat, lon: centerLon + halfLon },
    { lat: centerLat - halfLat, lon: centerLon - halfLon },
  ];
}

export function haversineDistanceM(a: GeoPoint, b: GeoPoint): number {
  const lat1 = (a.lat * Math.PI) / 180;
  const lat2 = (b.lat * Math.PI) / 180;
  const dLat = lat2 - lat1;
  const dLon = ((b.lon - a.lon) * Math.PI) / 180;
  const sinLat = Math.sin(dLat / 2);
  const sinLon = Math.sin(dLon / 2);
  const h =
    sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLon * sinLon;
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)));
}

/**
 * Clamp grid angle into (-90, 90] matching QGC SurveyComplexItem::_clampGridAngle90
 * so opposite compass angles do not flip transect ordering unexpectedly.
 */
export function clampGridAngle90(angleDeg: number): number {
  let clamped = ((angleDeg % 360) + 360) % 360;
  if (clamped > 270) clamped -= 360;
  else if (clamped > 90) clamped -= 180;
  return clamped;
}

export function longestEdgeAngleDeg(polygon: GeoPoint[]): number {
  if (polygon.length < 2) return 0;
  const { points } = toLocalEnu(polygon);
  let bestLen = -1;
  let bestAngle = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len > bestLen) {
      bestLen = len;
      // Compass heading (0 deg = north, 90 deg = east) along edge a -> b.
      const deg = ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 180;
      bestAngle = Math.round(deg);
    }
  }
  return bestAngle % 360;
}

export function optimizeEntryCorner(
  plan: SurveyPlan,
  vessel: GeoPoint,
): SurveyEntryCorner {
  const corners: SurveyEntryCorner[] = [
    "top_left",
    "top_right",
    "bottom_left",
    "bottom_right",
  ];
  let bestCorner = plan.entry_corner;
  let bestDist = Infinity;
  for (const corner of corners) {
    const result = generateSurveyRoute({ ...plan, entry_corner: corner });
    if (result.ok && result.waypoints.length > 0) {
      const dist = haversineDistanceM(vessel, result.waypoints[0]);
      if (dist < bestDist) {
        bestDist = dist;
        bestCorner = corner;
      }
    }
  }
  return bestCorner;
}

interface EnuProjection {
  points: Point[];
  originLat: number;
  originLon: number;
  scaleLat: number;
  scaleLon: number;
}

function toLocalEnu(polygon: GeoPoint[]): EnuProjection {
  const originLat =
    polygon.reduce((sum, p) => sum + p.lat, 0) / polygon.length;
  const originLon =
    polygon.reduce((sum, p) => sum + p.lon, 0) / polygon.length;
  const scaleLat = (EARTH_RADIUS_M * Math.PI) / 180;
  const scaleLon =
    scaleLat * Math.max(1e-4, Math.cos((originLat * Math.PI) / 180));
  const points: Point[] = polygon.map((p) => [
    (p.lon - originLon) * scaleLon,
    (p.lat - originLat) * scaleLat,
  ]);
  return { points, originLat, originLon, scaleLat, scaleLon };
}

function toWgs84(point: Point, proj: EnuProjection): GeoPoint {
  return {
    lat: Number((proj.originLat + point[1] / proj.scaleLat).toFixed(8)),
    lon: Number((proj.originLon + point[0] / proj.scaleLon).toFixed(8)),
  };
}

function crossProduct(a: Point, b: Point, c: Point): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function onSegment(
  point: Point,
  start: Point,
  end: Point,
  tolerance = 1e-8,
): boolean {
  return (
    Math.abs(crossProduct(start, end, point)) <= tolerance &&
    Math.min(start[0], end[0]) - tolerance <= point[0] &&
    point[0] <= Math.max(start[0], end[0]) + tolerance &&
    Math.min(start[1], end[1]) - tolerance <= point[1] &&
    point[1] <= Math.max(start[1], end[1]) + tolerance
  );
}

function segmentsIntersect(a: Point, b: Point, c: Point, d: Point): boolean {
  const v0 = crossProduct(a, b, c);
  const v1 = crossProduct(a, b, d);
  const v2 = crossProduct(c, d, a);
  const v3 = crossProduct(c, d, b);
  if (v0 * v1 < 0 && v2 * v3 < 0) return true;
  return (
    onSegment(c, a, b) ||
    onSegment(d, a, b) ||
    onSegment(a, c, d) ||
    onSegment(b, c, d)
  );
}

function polygonAreaM2(points: Point[]): number {
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const prev = points[(i - 1 + points.length) % points.length];
    const curr = points[i];
    sum += prev[0] * curr[1] - prev[1] * curr[0];
  }
  return Math.abs(sum) / 2;
}

function validatePolygon(points: Point[]): string | null {
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      if (Math.hypot(points[i][0] - points[j][0], points[i][1] - points[j][1]) < 0.05) {
        return "水域多边形存在重复顶点，请调整顶点位置";
      }
    }
  }
  for (let i = 0; i < points.length; i++) {
    const a = points[(i - 1 + points.length) % points.length];
    const b = points[i];
    for (let j = i + 1; j < points.length; j++) {
      if (j === i || j === i + 1 || (i === 0 && j === points.length - 1)) {
        continue;
      }
      const c = points[(j - 1 + points.length) % points.length];
      const d = points[j];
      if (segmentsIntersect(a, b, c, d)) {
        return "水域多边形边界存在自相交，请调整顶点位置";
      }
    }
  }
  if (polygonAreaM2(points) < MIN_AREA_M2) {
    return "水域面积过小（不足 10 m²），请扩大划定范围";
  }
  return null;
}

// Rotate ENU (east, north) so transects run along X (headingRad: 0=North, 90=East)
// and step across Y (west->east at 0 deg).
function rotate(point: Point, headingRad: number): Point {
  return [
    point[0] * Math.sin(headingRad) + point[1] * Math.cos(headingRad),
    point[0] * Math.cos(headingRad) - point[1] * Math.sin(headingRad),
  ];
}

function unrotate(point: Point, headingRad: number): Point {
  return [
    point[0] * Math.sin(headingRad) + point[1] * Math.cos(headingRad),
    point[0] * Math.cos(headingRad) - point[1] * Math.sin(headingRad),
  ];
}

function distanceToSegment(point: Point, start: Point, end: Point): number {
  const dx = end[0] - start[0];
  const dy = end[1] - start[1];
  const lenSq = dx * dx + dy * dy;
  let ratio = 0;
  if (lenSq > 0) {
    ratio = ((point[0] - start[0]) * dx + (point[1] - start[1]) * dy) / lenSq;
  }
  ratio = Math.max(0, Math.min(1, ratio));
  return Math.hypot(point[0] - (start[0] + ratio * dx), point[1] - (start[1] + ratio * dy));
}

function segmentDistance(a: Point, b: Point, c: Point, d: Point): number {
  if (segmentsIntersect(a, b, c, d)) return 0;
  return Math.min(
    distanceToSegment(a, c, d),
    distanceToSegment(b, c, d),
    distanceToSegment(c, a, b),
    distanceToSegment(d, a, b),
  );
}

function pointInsidePolygon(point: Point, polygon: Point[]): boolean {
  let inside = false;
  let prev = polygon[polygon.length - 1];
  for (const curr of polygon) {
    if (onSegment(point, prev, curr)) return true;
    if ((curr[1] > point[1]) !== (prev[1] > point[1])) {
      const crossingX =
        ((prev[0] - curr[0]) * (point[1] - curr[1])) / (prev[1] - curr[1]) +
        curr[0];
      if (point[0] <= crossingX) inside = !inside;
    }
    prev = curr;
  }
  return inside;
}

function pointClear(point: Point, polygon: Point[], clearance: number): boolean {
  if (!pointInsidePolygon(point, polygon)) return false;
  for (let i = 0; i < polygon.length; i++) {
    const prev = polygon[(i - 1 + polygon.length) % polygon.length];
    if (distanceToSegment(point, prev, polygon[i]) < clearance - 1e-7) {
      return false;
    }
  }
  return true;
}

function segmentClear(
  start: Point,
  end: Point,
  polygon: Point[],
  clearance: number,
): boolean {
  const mid: Point = [(start[0] + end[0]) / 2, (start[1] + end[1]) / 2];
  if (!pointInsidePolygon(mid, polygon)) return false;
  for (let i = 0; i < polygon.length; i++) {
    const prev = polygon[(i - 1 + polygon.length) % polygon.length];
    if (segmentDistance(start, end, prev, polygon[i]) < clearance - 1e-7) {
      return false;
    }
  }
  return true;
}

function rowCrossings(polygon: Point[], row: number): number[] {
  const crossings: number[] = [];
  for (let i = 0; i < polygon.length; i++) {
    const prev = polygon[(i - 1 + polygon.length) % polygon.length];
    const curr = polygon[i];
    if ((curr[1] > row) !== (prev[1] > row)) {
      crossings.push(
        curr[0] + ((row - curr[1]) * (prev[0] - curr[0])) / (prev[1] - curr[1]),
      );
    }
  }
  return crossings.sort((a, b) => a - b);
}

function mergeIntervals(intervals: [number, number][]): [number, number][] {
  const sorted = [...intervals].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [];
  for (const [start, end] of sorted) {
    if (end <= start) continue;
    if (merged.length > 0 && start <= merged[merged.length - 1][1] + 1e-9) {
      merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], end);
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

function capsuleIntervals(
  start: Point,
  end: Point,
  row: number,
  radius: number,
): [number, number][] {
  const intervals: [number, number][] = [];
  for (const pt of [start, end]) {
    const vertical = row - pt[1];
    if (Math.abs(vertical) <= radius) {
      const half = Math.sqrt(Math.max(0, radius * radius - vertical * vertical));
      intervals.push([pt[0] - half, pt[0] + half]);
    }
  }
  const dx = end[0] - start[0];
  const dy = end[1] - start[1];
  const lengthSq = dx * dx + dy * dy;
  const length = Math.sqrt(lengthSq);

  let projLow: number;
  let projHigh: number;
  if (Math.abs(dx) > 1e-12) {
    const v1 = start[0] - ((row - start[1]) * dy) / dx;
    const v2 = start[0] + (lengthSq - (row - start[1]) * dy) / dx;
    projLow = Math.min(v1, v2);
    projHigh = Math.max(v1, v2);
  } else if (0 <= (row - start[1]) * dy && (row - start[1]) * dy <= lengthSq) {
    projLow = -Infinity;
    projHigh = Infinity;
  } else {
    return intervals;
  }

  const perp = dx * (row - start[1]);
  let perpLow: number;
  let perpHigh: number;
  if (Math.abs(dy) > 1e-12) {
    const v1 = start[0] + (perp - radius * length) / dy;
    const v2 = start[0] + (perp + radius * length) / dy;
    perpLow = Math.min(v1, v2);
    perpHigh = Math.max(v1, v2);
  } else if (Math.abs(perp) <= radius * length) {
    perpLow = -Infinity;
    perpHigh = Infinity;
  } else {
    return intervals;
  }

  const lower = Math.max(projLow, perpLow);
  const upper = Math.min(projHigh, perpHigh);
  if (lower < upper) {
    intervals.push([lower, upper]);
  }
  return intervals;
}

function runsForRow(
  polygon: Point[],
  row: number,
  clearance: number,
): [Point, Point][] {
  const crossings = rowCrossings(polygon, row);
  const rawForbidden: [number, number][] = [];
  for (let i = 0; i < polygon.length; i++) {
    const prev = polygon[(i - 1 + polygon.length) % polygon.length];
    rawForbidden.push(...capsuleIntervals(prev, polygon[i], row, clearance));
  }
  const forbidden = mergeIntervals(rawForbidden);
  const runs: [Point, Point][] = [];
  for (let i = 0; i + 1 < crossings.length; i += 2) {
    let allowed: [number, number][] = [[crossings[i], crossings[i + 1]]];
    for (const [bStart, bEnd] of forbidden) {
      const next: [number, number][] = [];
      for (const [aStart, aEnd] of allowed) {
        const left: [number, number] = [aStart, Math.min(aEnd, bStart)];
        if (left[1] - left[0] > 2 * EPSILON_M) next.push(left);
        const right: [number, number] = [Math.max(aStart, bEnd), aEnd];
        if (right[1] - right[0] > 2 * EPSILON_M) next.push(right);
      }
      allowed = next;
    }
    for (const [start, end] of allowed) {
      runs.push([
        [start + EPSILON_M, row],
        [end - EPSILON_M, row],
      ]);
    }
  }
  return runs;
}

function connectionNodes(polygon: Point[], clearance: number): Point[] {
  const radius = Math.max(0.08, clearance * 1.6);
  const nodes: Point[] = [];
  for (const vertex of polygon) {
    for (let k = 0; k < 16; k++) {
      const candidate: Point = [
        vertex[0] + radius * Math.cos((k * Math.PI) / 8),
        vertex[1] + radius * Math.sin((k * Math.PI) / 8),
      ];
      if (pointClear(candidate, polygon, clearance)) {
        nodes.push(candidate);
      }
    }
  }
  return nodes;
}

function connectRouteSegment(
  start: Point,
  end: Point,
  polygon: Point[],
  clearance: number,
  nodes: Point[],
): Point[] {
  if (segmentClear(start, end, polygon, clearance)) {
    return [end];
  }
  const graph: Point[] = [start, end, ...nodes];
  const dist = new Array<number>(graph.length).fill(Infinity);
  const prev = new Array<number>(graph.length).fill(-1);
  const visited = new Array<boolean>(graph.length).fill(false);
  dist[0] = 0;
  for (let step = 0; step < graph.length; step++) {
    let u = -1;
    let best = Infinity;
    for (let i = 0; i < graph.length; i++) {
      if (!visited[i] && dist[i] < best) {
        best = dist[i];
        u = i;
      }
    }
    if (u === -1 || u === 1) break;
    visited[u] = true;
    for (let v = 1; v < graph.length; v++) {
      if (visited[v] || v === u) continue;
      if (!segmentClear(graph[u], graph[v], polygon, clearance)) continue;
      const cand = dist[u] + Math.hypot(graph[u][0] - graph[v][0], graph[u][1] - graph[v][1]);
      if (cand + 1e-9 < dist[v]) {
        dist[v] = cand;
        prev[v] = u;
      }
    }
  }
  if (!Number.isFinite(dist[1])) {
    return [end];
  }
  const path: Point[] = [];
  let cursor = 1;
  while (cursor !== 0 && cursor !== -1) {
    path.push(graph[cursor]);
    cursor = prev[cursor];
  }
  path.reverse();
  return path;
}

interface PassBuild {
  routeEnu: Point[];
  transectsEnu: [Point, Point][];
  turnaroundEnu: [Point, Point][];
}

function buildPass(
  enuPolygon: Point[],
  rawAngleDeg: number,
  spacingM: number,
  clearance: number,
  turnaroundM: number,
  entryCorner: SurveyEntryCorner,
  alternateTransects: boolean,
): PassBuild | null {
  const headingRad = (rawAngleDeg * Math.PI) / 180;
  const rotated = enuPolygon.map((p) => rotate(p, headingRad));
  const acrossVals = rotated.map((p) => p[1]);
  const minV = Math.min(...acrossVals);
  const maxV = Math.max(...acrossVals);
  const usable = maxV - minV - 2 * clearance;
  if (usable < -1e-7) return null;

  const rowCount = Math.max(1, Math.floor(Math.max(0, usable) / spacingM) + 1);
  const center = (minV + maxV) / 2;
  const rows: [Point, Point][][] = [];
  for (let i = 0; i < rowCount; i++) {
    const rowY = center + (i - (rowCount - 1) / 2) * spacingM;
    const rowRuns = runsForRow(rotated, rowY, clearance);
    if (rowRuns.length > 0) rows.push(rowRuns);
  }
  if (rows.length === 0) {
    const centerRuns = runsForRow(rotated, center, clearance);
    if (centerRuns.length > 0) rows.push(centerRuns);
  }
  if (rows.length === 0) return null;

  // Entry corner ordering matching QGC SurveyComplexItem::_adjustTransectsToEntryPointLocation.
  // At angle=0, rows step left->right and runs point bottom->top.
  const reverseRows =
    entryCorner === "top_right" || entryCorner === "bottom_right";
  const reverseWithinRun =
    entryCorner === "top_left" || entryCorner === "top_right";

  let orderedRows = reverseRows ? [...rows].reverse() : [...rows];
  if (reverseWithinRun) {
    orderedRows = orderedRows.map((row) =>
      row.map(([p1, p2]) => [p2, p1] as [Point, Point]),
    );
  }

  // Alternate transects matching QGC FlyAlternateTransects.
  if (alternateTransects && orderedRows.length > 2) {
    const alternating: [Point, Point][][] = [];
    for (let i = 0; i < orderedRows.length; i++) {
      if ((i & 1) === 0) alternating.push(orderedRows[i]);
    }
    for (let i = orderedRows.length - 1; i >= 0; i--) {
      if ((i & 1) === 1) alternating.push(orderedRows[i]);
    }
    orderedRows = alternating;
  }

  // Flatten runs and apply lawnmower alternation.
  const flatRuns: [Point, Point][] = [];
  let flip = false;
  for (const row of orderedRows) {
    const seq = flip ? [...row].reverse() : row;
    for (const [p1, p2] of seq) {
      flatRuns.push(flip ? [p2, p1] : [p1, p2]);
    }
    flip = !flip;
  }

  const nodes = turnaroundM === 0 ? connectionNodes(rotated, clearance) : [];
  const routeRotated: Point[] = [];
  const transectsEnu: [Point, Point][] = [];
  const turnaroundEnu: [Point, Point][] = [];

  for (let i = 0; i < flatRuns.length; i++) {
    const [p1, p2] = flatRuns[i];
    transectsEnu.push([unrotate(p1, headingRad), unrotate(p2, headingRad)]);

    let entryPt = p1;
    let exitPt = p2;
    if (turnaroundM > 0) {
      const dx = p2[0] - p1[0];
      const dy = p2[1] - p1[1];
      const len = Math.hypot(dx, dy);
      if (len > 1e-6) {
        const ux = dx / len;
        const uy = dy / len;
        entryPt = [p1[0] - ux * turnaroundM, p1[1] - uy * turnaroundM];
        exitPt = [p2[0] + ux * turnaroundM, p2[1] + uy * turnaroundM];
        turnaroundEnu.push([
          unrotate(entryPt, headingRad),
          unrotate(p1, headingRad),
        ]);
        turnaroundEnu.push([
          unrotate(p2, headingRad),
          unrotate(exitPt, headingRad),
        ]);
      }
    }

    if (routeRotated.length === 0) {
      routeRotated.push(entryPt);
    } else if (turnaroundM > 0) {
      routeRotated.push(entryPt);
    } else {
      const conn = connectRouteSegment(
        routeRotated[routeRotated.length - 1],
        entryPt,
        rotated,
        clearance,
        nodes,
      );
      routeRotated.push(...conn);
    }
    routeRotated.push(exitPt);
  }

  return {
    routeEnu: routeRotated.map((p) => unrotate(p, headingRad)),
    transectsEnu,
    turnaroundEnu,
  };
}

export function generateSurveyRoute(
  plan: SurveyPlan,
  options?: { cruiseSpeedMps?: number | null },
): SurveyResult {
  if (!Array.isArray(plan.polygon) || plan.polygon.length < 3) {
    return { ok: false, error: "请先在地图上划定至少 3 个水域边界点", area_m2: 0 };
  }
  for (const pt of plan.polygon) {
    if (
      !Number.isFinite(pt.lat) ||
      !Number.isFinite(pt.lon) ||
      Math.abs(pt.lat) > 90 ||
      Math.abs(pt.lon) > 180
    ) {
      return { ok: false, error: "水域多边形包含无效经纬度坐标", area_m2: 0 };
    }
  }
  const proj = toLocalEnu(plan.polygon);
  const area = polygonAreaM2(proj.points);
  const polyErr = validatePolygon(proj.points);
  if (polyErr) {
    return { ok: false, error: polyErr, area_m2: area };
  }
  if (
    !Number.isFinite(plan.spacing_m) ||
    plan.spacing_m < MIN_SURVEY_SPACING_M ||
    plan.spacing_m > 500
  ) {
    return {
      ok: false,
      error: `航线间距须在 ${MIN_SURVEY_SPACING_M} 至 500 米之间`,
      area_m2: area,
    };
  }
  if (
    !Number.isFinite(plan.inward_margin_m) ||
    plan.inward_margin_m < 0 ||
    plan.inward_margin_m > 200
  ) {
    return { ok: false, error: "岸线安全内缩须在 0 至 200 米之间", area_m2: area };
  }
  if (
    !Number.isFinite(plan.turnaround_m) ||
    plan.turnaround_m < 0 ||
    plan.turnaround_m > 100
  ) {
    return { ok: false, error: "外扩掉头距离须在 0 至 100 米之间", area_m2: area };
  }
  if (!Number.isFinite(plan.angle_deg)) {
    return { ok: false, error: "扫描角度无效", area_m2: area };
  }

  const clearance = plan.inward_margin_m + EPSILON_M;
  const clampedAngle = clampGridAngle90(plan.angle_deg);

  const primary = buildPass(
    proj.points,
    clampedAngle,
    plan.spacing_m,
    clearance,
    plan.turnaround_m,
    plan.entry_corner,
    plan.alternate_transects,
  );
  if (!primary) {
    return {
      ok: false,
      error: "岸线安全内缩过大，当前水域无法容纳扫描航线",
      area_m2: area,
    };
  }

  const combinedRoute = [...primary.routeEnu];
  const combinedTransects = [...primary.transectsEnu];
  const combinedTurnarounds = [...primary.turnaroundEnu];

  if (plan.refly_90_deg) {
    const corners: SurveyEntryCorner[] = [
      "top_left",
      "top_right",
      "bottom_left",
      "bottom_right",
    ];
    const lastPt = combinedRoute[combinedRoute.length - 1];
    let bestRefly: PassBuild | null = null;
    let bestDist = Infinity;
    for (const corner of corners) {
      const cand = buildPass(
        proj.points,
        clampedAngle + 90,
        plan.spacing_m,
        clearance,
        plan.turnaround_m,
        corner,
        plan.alternate_transects,
      );
      if (!cand || cand.routeEnu.length === 0) continue;
      const firstPt = cand.routeEnu[0];
      const d = Math.hypot(firstPt[0] - lastPt[0], firstPt[1] - lastPt[1]);
      if (d < bestDist) {
        bestDist = d;
        bestRefly = cand;
      }
    }
    if (bestRefly) {
      if (plan.turnaround_m === 0) {
        const nodes = connectionNodes(proj.points, clearance);
        const link = connectRouteSegment(
          lastPt,
          bestRefly.routeEnu[0],
          proj.points,
          clearance,
          nodes,
        );
        combinedRoute.push(...link, ...bestRefly.routeEnu.slice(1));
      } else {
        combinedRoute.push(...bestRefly.routeEnu);
      }
      combinedTransects.push(...bestRefly.transectsEnu);
      combinedTurnarounds.push(...bestRefly.turnaroundEnu);
    }
  }

  // Deduplicate near-identical consecutive ENU points (< 0.1 m) and convert to WGS-84.
  const dedupEnu: Point[] = [];
  for (const pt of combinedRoute) {
    const prev = dedupEnu[dedupEnu.length - 1];
    if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) >= 0.1) {
      dedupEnu.push(pt);
    }
  }

  let totalDistanceM = 0;
  for (let i = 1; i < dedupEnu.length; i++) {
    totalDistanceM += Math.hypot(
      dedupEnu[i][0] - dedupEnu[i - 1][0],
      dedupEnu[i][1] - dedupEnu[i - 1][1],
    );
  }

  const waypoints: Waypoint[] = dedupEnu.map((pt) => {
    const geo = toWgs84(pt, proj);
    return {
      lat: geo.lat,
      lon: geo.lon,
      altitude: 0,
      sample: false,
      timeout_s: 1800,
    };
  });

  const speed = options?.cruiseSpeedMps;
  const estimatedDurationS =
    typeof speed === "number" && Number.isFinite(speed) && speed > 0.05
      ? totalDistanceM / speed
      : null;

  return {
    ok: true,
    waypoints,
    transects: combinedTransects.map(([a, b]) => [
      toWgs84(a, proj),
      toWgs84(b, proj),
    ]),
    turnaroundSegments: combinedTurnarounds.map(([a, b]) => [
      toWgs84(a, proj),
      toWgs84(b, proj),
    ]),
    stats: {
      area_m2: area,
      transect_count: combinedTransects.length,
      waypoint_count: waypoints.length,
      total_distance_m: totalDistanceM,
      estimated_duration_s: estimatedDurationS,
      exceeds_waypoint_limit: waypoints.length > MAX_SURVEY_WAYPOINTS,
      has_outside_turnaround: plan.turnaround_m > 0 && combinedTurnarounds.length > 0,
    },
  };
}
