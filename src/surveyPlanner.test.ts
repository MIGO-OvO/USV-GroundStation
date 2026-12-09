import { describe, expect, it } from "vitest";
import {
  DEFAULT_SURVEY_PLAN,
  clampGridAngle90,
  createDefaultWaterPolygon,
  densityPresetForSpacing,
  generateSurveyRoute,
  haversineDistanceM,
  longestEdgeAngleDeg,
  optimizeEntryCorner,
} from "./surveyPlanner";
import type { GeoPoint, SurveyPlan } from "./types";

function rectPolygon(widthM = 100, heightM = 60): GeoPoint[] {
  return createDefaultWaterPolygon(25.314, 110.413, widthM, heightM);
}

describe("surveyPlanner (QGC-inspired water survey)", () => {
  it("generates lawnmower transects inside a convex rectangular water polygon with stats", () => {
    const plan: SurveyPlan = {
      ...DEFAULT_SURVEY_PLAN,
      polygon: rectPolygon(100, 60),
      spacing_m: 10,
      angle_deg: 0,
      inward_margin_m: 5,
    };
    const res = generateSurveyRoute(plan, { cruiseSpeedMps: 2 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // Usable width across X is 100 - 2*5.01 = 89.98m -> floor(89.98/10)+1 = 9 transects.
    expect(res.stats.transect_count).toBe(9);
    expect(res.waypoints.every((w) => !w.sample)).toBe(true);
    expect(res.stats.area_m2).toBeGreaterThan(5900);
    expect(res.stats.area_m2).toBeLessThan(6100);
    expect(res.stats.total_distance_m).toBeGreaterThan(500);
    expect(res.stats.estimated_duration_s).toBeCloseTo(
      res.stats.total_distance_m / 2,
      1,
    );
    expect(res.stats.exceeds_waypoint_limit).toBe(false);
    expect(res.stats.has_outside_turnaround).toBe(false);
  });

  it("clamps grid angle to (-90, 90] and detects longest edge angle", () => {
    expect(clampGridAngle90(0)).toBe(0);
    expect(clampGridAngle90(180)).toBe(0);
    expect(clampGridAngle90(270)).toBe(90);
    expect(clampGridAngle90(135)).toBe(-45);

    const wide = rectPolygon(120, 40);
    const angle = longestEdgeAngleDeg(wide);
    expect(angle === 90 || angle === 270).toBe(true);
  });

  it("supports all 4 entry corners and picks closest corner to vessel", () => {
    const polygon = rectPolygon(100, 80);
    const base: SurveyPlan = {
      ...DEFAULT_SURVEY_PLAN,
      polygon,
      spacing_m: 15,
      inward_margin_m: 5,
    };
    const starts = (
      ["top_left", "top_right", "bottom_left", "bottom_right"] as const
    ).map((corner) => {
      const r = generateSurveyRoute({ ...base, entry_corner: corner });
      expect(r.ok).toBe(true);
      return r.ok ? r.waypoints[0] : polygon[0];
    });
    // All 4 entry corners yield distinct starting coordinates.
    const unique = new Set(starts.map((p) => `${p.lat.toFixed(5)},${p.lon.toFixed(5)}`));
    expect(unique.size).toBe(4);

    // Vessel near bottom-right corner should pick bottom_right; top-left should pick top_left.
    expect(optimizeEntryCorner(base, polygon[2])).toBe("bottom_right");
    expect(optimizeEntryCorner(base, polygon[0])).toBe("top_left");
    expect(optimizeEntryCorner(base, polygon[1])).toBe("top_right");
    expect(optimizeEntryCorner(base, polygon[3])).toBe("bottom_left");
  });

  it("supports alternate transects and 90-deg cross-grid refly", () => {
    const base: SurveyPlan = {
      ...DEFAULT_SURVEY_PLAN,
      polygon: rectPolygon(80, 80),
      spacing_m: 15,
      inward_margin_m: 5,
    };
    const normal = generateSurveyRoute(base);
    const alt = generateSurveyRoute({ ...base, alternate_transects: true });
    const cross = generateSurveyRoute({ ...base, refly_90_deg: true });
    expect(normal.ok && alt.ok && cross.ok).toBe(true);
    if (!normal.ok || !alt.ok || !cross.ok) return;

    expect(alt.stats.transect_count).toBe(normal.stats.transect_count);
    // Alternate transects has longer inter-transect jumps -> greater total distance.
    expect(alt.stats.total_distance_m).toBeGreaterThan(
      normal.stats.total_distance_m,
    );
    expect(cross.stats.transect_count).toBe(normal.stats.transect_count * 2);
  });

  it("prevents crossing land in concave L-shaped water polygons", () => {
    // L-shaped polygon in local coordinates around (25.314, 110.413)
    const origin = { lat: 25.314, lon: 110.413 };
    const mLat = 111_319.49;
    const mLon = mLat * Math.cos((origin.lat * Math.PI) / 180);
    const enu = (east: number, north: number): GeoPoint => ({
      lat: origin.lat + north / mLat,
      lon: origin.lon + east / mLon,
    });
    // L-shape missing the top-right quadrant (east > 40, north > 40).
    const lPoly = [
      enu(0, 0),
      enu(100, 0),
      enu(100, 40),
      enu(40, 40),
      enu(40, 100),
      enu(0, 100),
    ];
    const res = generateSurveyRoute({
      ...DEFAULT_SURVEY_PLAN,
      polygon: lPoly,
      spacing_m: 15,
      angle_deg: 0,
      inward_margin_m: 4,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // Ensure no waypoint enters the excluded top-right land quadrant (east > 40 && north > 40).
    for (const wp of res.waypoints) {
      const east = (wp.lon - origin.lon) * mLon;
      const north = (wp.lat - origin.lat) * mLat;
      expect(east > 40 && north > 40).toBe(false);
    }
    // Check that consecutive waypoint midpoints also stay inside the L-polygon.
    for (let i = 1; i < res.waypoints.length; i++) {
      const midLat = (res.waypoints[i - 1].lat + res.waypoints[i].lat) / 2;
      const midLon = (res.waypoints[i - 1].lon + res.waypoints[i].lon) / 2;
      const east = (midLon - origin.lon) * mLon;
      const north = (midLat - origin.lat) * mLat;
      expect(east > 40.5 && north > 40.5).toBe(false);
    }
  });

  it("supports optional outside turnaround distance and reports it in stats", () => {
    const polygon = rectPolygon(80, 60);
    const base = generateSurveyRoute({
      ...DEFAULT_SURVEY_PLAN,
      polygon,
      spacing_m: 15,
      inward_margin_m: 5,
      turnaround_m: 0,
    });
    const withTurn = generateSurveyRoute({
      ...DEFAULT_SURVEY_PLAN,
      polygon,
      spacing_m: 15,
      inward_margin_m: 5,
      turnaround_m: 10,
    });
    expect(base.ok && withTurn.ok).toBe(true);
    if (!base.ok || !withTurn.ok) return;
    expect(withTurn.stats.has_outside_turnaround).toBe(true);
    expect(withTurn.turnaroundSegments.length).toBeGreaterThan(0);
    expect(withTurn.stats.total_distance_m).toBeGreaterThan(
      base.stats.total_distance_m,
    );
  });

  it("rejects self-intersecting polygons, excessive margins, and flags >500 waypoints", () => {
    const p = rectPolygon(100, 60);
    // Bowtie self-intersecting order: 0 -> 2 -> 1 -> 3
    const bowtie = [p[0], p[2], p[1], p[3]];
    const bad = generateSurveyRoute({ ...DEFAULT_SURVEY_PLAN, polygon: bowtie });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain("自相交");

    const tooTight = generateSurveyRoute({
      ...DEFAULT_SURVEY_PLAN,
      polygon: rectPolygon(20, 20),
      inward_margin_m: 15,
    });
    expect(tooTight.ok).toBe(false);

    const huge = generateSurveyRoute({
      ...DEFAULT_SURVEY_PLAN,
      polygon: rectPolygon(600, 600),
      spacing_m: 2,
      inward_margin_m: 5,
    });
    expect(huge.ok).toBe(true);
    if (huge.ok) expect(huge.stats.exceeds_waypoint_limit).toBe(true);
  });

  it("maps spacing to density presets accurately and computes haversine distance", () => {
    expect(densityPresetForSpacing(5)).toBe("dense");
    expect(densityPresetForSpacing(10)).toBe("medium");
    expect(densityPresetForSpacing(20)).toBe("sparse");
    expect(densityPresetForSpacing(12.5)).toBe("custom");
    const poly = rectPolygon(100, 60);
    expect(haversineDistanceM(poly[0], poly[1])).toBeCloseTo(100, 0);
  });
});
