import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SamplingConfiguration, { useSamplingConfig } from "./SamplingConfiguration";
import { emptySnapshot } from "./backend";
import type { Snapshot } from "./types";

const api = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("./backend", async (original) => ({
  ...(await original<typeof import("./backend")>()),
  native: true,
  call: api.call,
}));

function Harness({ s }: { s: Snapshot }) {
  const config = useSamplingConfig(s);
  return <SamplingConfiguration config={config} />;
}

beforeEach(() => {
  api.call.mockReset();
});

afterEach(() => {
  cleanup();
});

function connectedSnapshot(): Snapshot {
  const s = structuredClone(emptySnapshot);
  s.link = "connected";
  s.telemetry.system_id = 1;
  return s;
}

describe("SamplingConfiguration survey reaction lag & oil flush settings", () => {
  it("reads, edits, validates oil_axis, and saves mapping_profile tail flush fields", async () => {
    const serverConfig: Record<string, unknown> = {
      sampling_sequence: {
        loop_count: 1,
        steps: [
          {
            name: "进样",
            interval: 1000,
            A: { enable: "E", direction: "F", speed: "5", angle: "90" },
          },
        ],
      },
      pump_settings: {
        preflight: {
          oil_axis: null,
          separation_turns: 0,
          separation_rpm: 5,
        },
      },
      mapping_profile: {
        survey_reaction_lag_s: 12,
        survey_tail_flush_margin_s: 5,
        survey_tail_flush_rpm: 6,
      },
    };

    api.call.mockImplementation(async (_cmd, { request }) => {
      if (request.method === "POST") {
        const body = request.body as Record<string, unknown>;
        Object.assign(serverConfig, body);
        return { success: true };
      }
      return serverConfig;
    });

    render(<Harness s={connectedSnapshot()} />);
    fireEvent.click(screen.getByRole("button", { name: "读取船端配置" }));

    const lagInput = await screen.findByLabelText("走航反应滞后时长（秒）");
    expect(lagInput).toHaveValue(12);
    expect(screen.getByLabelText("走航收尾额外裕量（秒）")).toHaveValue(5);
    expect(screen.getByLabelText("走航收尾油相转速（RPM）")).toHaveValue(6);

    fireEvent.change(lagInput, { target: { value: "20" } });
    fireEvent.click(screen.getByRole("button", { name: "保存采样配置" }));
    expect(
      await screen.findByText("启用走航反应滞后推送前请先选择油相泵轴"),
    ).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("油相泵轴"), {
      target: { value: "A" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存采样配置" }));

    await waitFor(() =>
      expect(screen.getByText("采样配置已保存并核对")).toBeInTheDocument(),
    );
    const postCall = api.call.mock.calls.find(
      ([, arg]) => arg.request.method === "POST",
    );
    expect(postCall?.[1].request.body).toEqual({
      sampling_sequence: serverConfig.sampling_sequence,
      pump_settings: {
        preflight: {
          oil_axis: "A",
          separation_turns: 0,
          separation_rpm: 5,
        },
      },
      mapping_profile: {
        survey_reaction_lag_s: 20,
        survey_tail_flush_margin_s: 5,
        survey_tail_flush_rpm: 6,
      },
    });
  });

  it("reads, edits, and saves calibration_axes and lab_mode settings", async () => {
    const serverConfig: Record<string, unknown> = {
      sampling_sequence: {
        loop_count: 1,
        steps: [
          {
            name: "进样",
            interval: 1000,
            Y: { enable: "E", direction: "F", speed: "5", angle: "90" },
          },
        ],
      },
      pump_settings: {
        calibration_axes: ["X", "Y", "Z", "A"],
        preflight: {
          oil_axis: null,
          separation_turns: 0,
          separation_rpm: 5,
        },
      },
      mapping_profile: {
        survey_reaction_lag_s: 0,
        survey_tail_flush_margin_s: 5,
        survey_tail_flush_rpm: 0,
      },
      lab_mode: {
        enabled: true,
        data_source: "simulated",
        bypass_pid_wait: true,
      },
    };

    api.call.mockImplementation(async (_cmd, { request }) => {
      if (request.method === "POST") {
        const body = request.body as Record<string, unknown>;
        Object.assign(serverConfig, body);
        return { success: true };
      }
      return serverConfig;
    });

    render(<Harness s={connectedSnapshot()} />);
    fireEvent.click(screen.getByRole("button", { name: "读取船端配置" }));

    const labToggle = await screen.findByLabelText("启用实验模式（lab_mode）");
    expect(labToggle).toBeChecked();
    expect(screen.getByText(/当前为模拟数据源/)).toBeInTheDocument();

    const defaultAxesGroup = screen.getByRole("group", { name: "默认归零参与轴" });
    const xCheck = defaultAxesGroup.querySelectorAll("input")[0] as HTMLInputElement;
    expect(xCheck).toBeChecked();
    fireEvent.click(xCheck);
    fireEvent.click(labToggle);
    fireEvent.click(screen.getByRole("button", { name: "保存采样配置" }));

    await waitFor(() =>
      expect(screen.getByText("采样配置已保存并核对")).toBeInTheDocument(),
    );
    const postCall = api.call.mock.calls.find(
      ([, arg]) => arg.request.method === "POST",
    );
    expect(postCall?.[1].request.body).toEqual({
      sampling_sequence: serverConfig.sampling_sequence,
      pump_settings: {
        calibration_axes: ["Y", "Z", "A"],
        preflight: {
          oil_axis: null,
          separation_turns: 0,
          separation_rpm: 5,
        },
      },
      mapping_profile: {
        survey_reaction_lag_s: 0,
        survey_tail_flush_margin_s: 5,
        survey_tail_flush_rpm: 0,
      },
      lab_mode: {
        enabled: false,
        data_source: "simulated",
        bypass_pid_wait: true,
      },
    });
  });
});
