import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { emptySnapshot } from "./backend";
import Planner, { formatCoordinate } from "./Planner";
import type { MissionDraft, Preferences, Snapshot } from "./types";

vi.mock("./MapView", () => ({
  default: () => <div aria-label="test map" />,
}));

const preferences: Preferences = {
  rosUrl: "http://10.42.0.1:5000",
  mapStyle: "gsatellite",
  mapSource: "google",
  offline: true,
  theme: "light",
  mapEnabled: false,
};

function renderPlanner(initialDraft: MissionDraft) {
  const onDraftChange = vi.fn();
  function Harness() {
    const [draft, setDraft] = useState(initialDraft);
    return (
      <Planner
        s={structuredClone(emptySnapshot)}
        preferences={preferences}
        draft={draft}
        setDraft={(next) => {
          onDraftChange(next);
          setDraft(next);
        }}
        send={vi.fn().mockResolvedValue(undefined)}
        notify={vi.fn()}
        onLocationError={vi.fn()}
      />
    );
  }
  const view = render(<Harness />);
  return { ...view, onDraftChange };
}

afterEach(() => {
  cleanup();
});

describe("Planner waypoint editor", () => {
  it("formats waypoint coordinates to 3 decimal places while keeping full precision underneath", () => {
    expect(formatCoordinate(25.314916179267)).toBe("25.315");
    expect(formatCoordinate(110.4200117876)).toBe("110.420");

    const { onDraftChange } = renderPlanner({
      version: 1,
      waypoints: [
        {
          lat: 25.314916179267,
          lon: 110.4200117876,
          altitude: 0,
          sample: true,
          timeout_s: 1800,
        },
      ],
    });

    const latInput = screen.getByRole("textbox", { name: "航点 1 纬度" });
    const lonInput = screen.getByRole("textbox", { name: "航点 1 经度" });

    expect(latInput).toHaveValue("25.315");
    expect(lonInput).toHaveValue("110.420");
    expect(latInput.closest("label")).toHaveAttribute(
      "title",
      "精确值：25.3149162°（上传飞控保留完整精度）",
    );
    expect(lonInput.closest("label")).toHaveAttribute(
      "title",
      "精确值：110.4200118°（上传飞控保留完整精度）",
    );
    expect(screen.getByText("1 点 · 1 采样")).toBeInTheDocument();

    fireEvent.focus(latInput);
    fireEvent.blur(latInput);
    expect(onDraftChange).not.toHaveBeenCalled();
    expect(latInput).toHaveValue("25.315");
  });

  it("updates underlying precision on valid edits, formats back to 3 decimals on blur, and reverts invalid edits", () => {
    const { onDraftChange } = renderPlanner({
      version: 1,
      waypoints: [
        {
          lat: 25.314916,
          lon: 110.420011,
          altitude: 0,
          sample: false,
          timeout_s: 1800,
        },
      ],
    });

    const latInput = screen.getByRole("textbox", { name: "航点 1 纬度" });
    fireEvent.focus(latInput);
    fireEvent.change(latInput, { target: { value: "25.318642" } });
    expect(onDraftChange).toHaveBeenLastCalledWith({
      version: 1,
      waypoints: [
        {
          lat: 25.318642,
          lon: 110.420011,
          altitude: 0,
          sample: false,
          timeout_s: 1800,
        },
      ],
    });
    fireEvent.blur(latInput);
    expect(latInput).toHaveValue("25.319");
    expect(latInput.closest("label")).toHaveAttribute(
      "title",
      "精确值：25.3186420°（上传飞控保留完整精度）",
    );

    const prevCalls = onDraftChange.mock.calls.length;
    fireEvent.focus(latInput);
    fireEvent.change(latInput, { target: { value: "99.5" } });
    expect(onDraftChange).toHaveBeenCalledTimes(prevCalls);
    fireEvent.blur(latInput);
    expect(latInput).toHaveValue("25.319");
  });

  it("supports sampling toggle, timeout update, reordering, and deletion with synced counts", () => {
    renderPlanner({
      version: 1,
      waypoints: [
        {
          lat: 25.314,
          lon: 110.42,
          altitude: 0,
          sample: false,
          timeout_s: 1800,
        },
        {
          lat: 25.315,
          lon: 110.421,
          altitude: 0,
          sample: true,
          timeout_s: 900,
        },
      ],
    });

    expect(screen.getByText("2 点 · 1 采样")).toBeInTheDocument();

    const wp1Sample = screen.getByRole("checkbox", { name: "航点 1 采样" });
    const wp1Timeout = screen.getByRole("spinbutton", {
      name: "航点 1 旧固件采样时限",
    });
    expect(wp1Timeout).toBeDisabled();

    fireEvent.click(wp1Sample);
    expect(wp1Timeout).toBeEnabled();
    expect(screen.getByText("2 点 · 2 采样")).toBeInTheDocument();

    fireEvent.change(wp1Timeout, { target: { value: "240" } });
    expect(wp1Timeout).toHaveValue(240);

    fireEvent.click(screen.getByRole("button", { name: "下移航点 1" }));
    expect(
      screen.getByRole("spinbutton", { name: "航点 2 旧固件采样时限" }),
    ).toHaveValue(240);

    fireEvent.click(screen.getByRole("button", { name: "删除航点 1" }));
    expect(screen.getByText("1 点 · 1 采样")).toBeInTheDocument();
    expect(
      screen.getByRole("spinbutton", { name: "航点 1 旧固件采样时限" }),
    ).toHaveValue(240);
  });

  it("supports switching to underway_survey, generating water polygon scan routes, and adjusting density/spacing", () => {
    const { onDraftChange } = renderPlanner({
      version: 1,
      waypoints: [
        {
          lat: 25.314,
          lon: 110.42,
          altitude: 0,
          sample: true,
          timeout_s: 1800,
        },
      ],
    });

    fireEvent.click(screen.getByRole("tab", { name: "连续走航" }));
    expect(onDraftChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: "underway_survey",
        waypoints: [
          expect.objectContaining({ sample: false }),
        ],
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "快速矩形" }));
    expect(screen.getByText(/水域范围 \(4 顶点\)/)).toBeInTheDocument();
    expect(screen.getByText("扫描测线")).toBeInTheDocument();
    const mediumCount = Number(
      screen.getByText(/航点明细 \((\d+)\)/).textContent?.match(/\((\d+)\)/)?.[1],
    );
    expect(mediumCount).toBeGreaterThanOrEqual(8);

    fireEvent.click(screen.getByRole("button", { name: "密 5m" }));
    const denseCount = Number(
      screen.getByText(/航点明细 \((\d+)\)/).textContent?.match(/\((\d+)\)/)?.[1],
    );
    expect(denseCount).toBeGreaterThan(mediumCount);

    fireEvent.click(screen.getByRole("button", { name: /航点明细/ }));
    expect(screen.queryByRole("checkbox", { name: /采样/ })).toBeNull();
  });

  it("supports mission target speed ratio presets, direct m/s input, and restoring FCU default", () => {
    const { onDraftChange } = renderPlanner({
      version: 1,
      kind: "underway_survey",
      waypoints: [
        {
          lat: 25.314,
          lon: 110.42,
          altitude: 0,
          sample: false,
          timeout_s: 1800,
        },
      ],
    });

    fireEvent.click(screen.getByRole("button", { name: "50%" }));
    expect(onDraftChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ speed_mps: 0.6 }),
    );
    expect(screen.getByRole("spinbutton", { name: "任务目标航速（m/s）" })).toHaveValue(0.6);

    fireEvent.change(screen.getByRole("spinbutton", { name: "任务目标航速（m/s）" }), {
      target: { value: "0.95" },
    });
    expect(onDraftChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ speed_mps: 0.95 }),
    );

    fireEvent.click(screen.getByRole("button", { name: "恢复默认" }));
    const lastCall = onDraftChange.mock.calls.at(-1)?.[0] as MissionDraft;
    expect(lastCall.speed_mps).toBeUndefined();
  });

  it("hides progress bar after mission upload verification, notifies completion, and marks local edits", () => {
    const baseDraft: MissionDraft = {
      version: 1,
      kind: "underway_survey",
      speed_mps: 0.6,
      waypoints: [
        {
          lat: 25.314,
          lon: 110.42,
          altitude: 0,
          sample: false,
          timeout_s: 1800,
        },
      ],
    };
    const notify = vi.fn();
    function SyncHarness({ snapshot }: { snapshot: Snapshot }) {
      const [draft, setDraft] = useState(baseDraft);
      return (
        <Planner
          s={snapshot}
          preferences={preferences}
          draft={draft}
          setDraft={setDraft}
          send={vi.fn().mockResolvedValue(undefined)}
          notify={notify}
          onLocationError={vi.fn()}
        />
      );
    }

    const readingSnap = structuredClone(emptySnapshot);
    readingSnap.mission = {
      state: "reading",
      detail: "回读校验中",
      completed: 1,
      total: 2,
      verified: false,
      items: [],
      draft: null,
    };
    const view = render(<SyncHarness snapshot={readingSnap} />);
    expect(screen.getByRole("progressbar")).toBeInTheDocument();
    expect(screen.getByText("1/2")).toBeInTheDocument();

    const verifiedSnap = structuredClone(emptySnapshot);
    verifiedSnap.mission = {
      state: "verified",
      detail: "任务已完整回读；采样执行结果另由 ROS 确认",
      completed: 2,
      total: 2,
      verified: true,
      items: [],
      draft: structuredClone(baseDraft),
    };
    view.rerender(<SyncHarness snapshot={verifiedSnap} />);
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.getByText("任务上传成功")).toBeInTheDocument();
    expect(notify).toHaveBeenCalledWith("任务上传成功，已逐项回读一致（1 个航点）");

    fireEvent.click(screen.getByRole("button", { name: "70%" }));
    expect(screen.getByText("草稿已修改 · 待重传")).toBeInTheDocument();
  });
});
