import { describe, expect, it } from "vitest";
import {
  DEFAULT_NOMINAL_FULL_SPEED_MPS,
  estimateThrottlePercent,
  field,
  parseMission,
  ratioFromSpeed,
  resolveReferenceSpeedMps,
  speedFromRatio,
} from "./format";
import { emptySnapshot } from "./backend";

describe("device data boundaries", () => {
  it("expires received values without replacing them with zero", () => {
    const s = structuredClone(emptySnapshot);
    s.now_ms = 4001;
    s.telemetry.fields.USV_VOLT = {
      value: 1.23,
      received_ms: 1000,
      sequence: 1,
      source_component: 191,
    };
    expect(field(s, "USV_VOLT")).toBeNull();
    expect(field(s, "missing")).toBeNull();
    s.now_ms = 4000;
    expect(field(s, "USV_VOLT")).toBe(1.23);
  });
  it("roundtrips a sampling waypoint and rejects invalid import", () => {
    const draft = {
      version: 1,
      waypoints: [
        { lat: 25.3, lon: 110.4, altitude: 0, sample: true, timeout_s: 120 },
      ],
    };
    expect(parseMission(JSON.stringify(draft))).toEqual(draft);
    draft.waypoints[0].timeout_s = 1800;
    expect(parseMission(JSON.stringify(draft))).toEqual(draft);
    for (const patch of [
      { lat: 91 },
      { lon: "110" },
      { timeout_s: 2049 },
      { timeout_s: 1.5 },
      { sample: 1 },
    ]) {
      expect(() =>
        parseMission(
          JSON.stringify({
            ...draft,
            waypoints: [{ ...draft.waypoints[0], ...patch }],
          }),
        ),
      ).toThrow();
    }
  });
  it("roundtrips underway_survey draft with survey polygon and rejects sampling flags on underway missions", () => {
    const underway = {
      version: 1 as const,
      name: "湖区走航",
      kind: "underway_survey" as const,
      survey: {
        polygon: [
          { lat: 25.31, lon: 110.41 },
          { lat: 25.31, lon: 110.42 },
          { lat: 25.32, lon: 110.42 },
        ],
        spacing_m: 10,
        angle_deg: 45,
        inward_margin_m: 5,
        turnaround_m: 0,
        entry_corner: "top_left" as const,
        alternate_transects: false,
        refly_90_deg: true,
      },
      waypoints: [
        { lat: 25.312, lon: 110.412, altitude: 0, sample: false, timeout_s: 1800 },
      ],
    };
    expect(parseMission(JSON.stringify(underway))).toEqual(underway);
    expect(() =>
      parseMission(
        JSON.stringify({
          ...underway,
          waypoints: [
            { lat: 25.312, lon: 110.412, altitude: 0, sample: true, timeout_s: 1800 },
          ],
        }),
      ),
    ).toThrow("连续走航");
  });

  it("computes 1.2 m/s nominal speed ratios, throttle estimates, and mission speed_mps roundtrips", () => {
    expect(DEFAULT_NOMINAL_FULL_SPEED_MPS).toBe(1.2);
    expect(resolveReferenceSpeedMps(undefined, undefined)).toBe(1.2);
    expect(resolveReferenceSpeedMps(0, undefined)).toBe(1.2);
    expect(resolveReferenceSpeedMps(1.5, 1.2)).toBe(1.5);
    expect(speedFromRatio(50, 1.2)).toBe(0.6);
    expect(speedFromRatio(70, 1.2)).toBe(0.84);
    expect(ratioFromSpeed(0.6, 1.2)).toBe(50);
    expect(estimateThrottlePercent(0.6, 1.2, 60)).toBe(30);
    expect(estimateThrottlePercent(0.6, 0, 60)).toBeNull();

    const withSpeed = {
      version: 1 as const,
      kind: "navigation" as const,
      speed_mps: 0.72,
      waypoints: [
        {
          lat: 25.31,
          lon: 110.41,
          altitude: 0,
          sample: false,
          timeout_s: 1800,
          speed_mps: 0.85,
        },
      ],
    };
    expect(parseMission(JSON.stringify(withSpeed))).toEqual(withSpeed);
    expect(() =>
      parseMission(JSON.stringify({ ...withSpeed, speed_mps: 0.01 })),
    ).toThrow("任务目标航速");
  });
});
