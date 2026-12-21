import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { emptySnapshot } from "./backend";
import { PreflightPipeline, PumpDetails, SamplingProgress } from "./SamplingStatus";
import { SignalChart } from "./PayloadWorkspace";

afterEach(() => {
  cleanup();
});
const snapshot = () => {
  const s = structuredClone(emptySnapshot);
  s.payload_online = true;
  for (const [key, value] of Object.entries({
    USV_STAT: 1,
    USV_STEP: 3,
    USV_STOT: 8,
    USV_LOOP: 2,
    USV_LTOT: 0,
    PUMP_X: 359.4,
    PUMP_Y: -1,
    USV_PERR: -0.2,
  })) {
    s.telemetry.fields[key] = {
      value,
      received_ms: 0,
      sequence: 1,
      source_component: 191,
    };
  }
  return s;
};
it("highlights only the reported stage and handles unlimited, paused and stale progress", () => {
  const s = snapshot();
  const view = render(<SamplingProgress s={s} />);
  expect(
    view.container.querySelector('[aria-current="step"]'),
  ).toHaveTextContent("采样");
  expect(screen.getByRole("progressbar", { name: "当前步骤" })).toHaveAttribute(
    "value",
    "3",
  );
  expect(
    screen.queryByRole("progressbar", { name: "当前循环" }),
  ).not.toBeInTheDocument();
  expect(screen.getByText("2 / 不限")).toBeInTheDocument();
  s.telemetry.fields.USV_STAT.value = 11;
  view.rerender(<SamplingProgress s={s} />);
  expect(screen.getByText("采样已暂停")).toBeInTheDocument();
  expect(view.container.querySelector('[aria-current="step"]')).toBeNull();
  s.now_ms = 4000;
  view.rerender(<SamplingProgress s={s} />);
  expect(screen.queryAllByRole("progressbar")).toHaveLength(0);
  expect(screen.getByText("等待载荷状态")).toBeInTheDocument();
});
it("visualizes actual angles and labels automation as a snapshot without inventing axis PID results", () => {
  const props = {
    s: snapshot(),
    health: {
      data: {
        automation: { source_monotonic: 10, pending_motors: ["X"] },
        latest: { jetson: { cpu_percent: 27 }, detector: {} },
      },
    },
    manual: null,
    healthError: null,
    manualError: null,
  };
  const view = render(<PumpDetails {...props} />);
  view.container.querySelector("details")!.open = true;
  expect(screen.getByRole("img", { name: "泵 X：359.4°" })).toBeInTheDocument();
  expect(screen.getByRole("img", { name: "泵 Y：未校准" })).toBeInTheDocument();
  expect(
    screen
      .getByRole("img", { name: "泵 Z：未更新" })
      .querySelector(".angle-pointer"),
  ).toBeNull();
  expect(screen.getByText("报告内待到位")).toBeInTheDocument();
  expect(screen.getByRole("meter", { name: "Jetson CPU" })).toHaveAttribute(
    "value",
    "27",
  );
  expect(view.container.querySelector("pre")).toBeNull();
  expect(screen.getByText("自动化与控制快照")).toBeInTheDocument();
  view.rerender(
    <PumpDetails
      {...props}
      health={null}
      manual={null}
      healthError="读取设备状态失败"
    />,
  );
  expect(screen.getByText("读取设备状态失败")).toBeInTheDocument();
  expect(screen.queryByText("报告内待到位")).not.toBeInTheDocument();
  expect(screen.queryAllByRole("meter")).toHaveLength(0);
});
it("retains signal gaps and the 120 second window", () => {
  const view = render(
    <SignalChart
      data={[
        { t: 0, value: 9 },
        { t: 10000, value: 1 },
        { t: 11000, value: 2 },
        { t: 130000, value: 3 },
      ]}
      label="电压"
      unit="V"
    />,
  );
  const path = view.container.querySelector(".chart-line")!.getAttribute("d")!;
  expect(path.match(/M/g)).toHaveLength(2);
  expect(path.match(/L/g)).toHaveLength(1);
  expect(screen.getByRole("img")).toHaveAccessibleName(/共 3 个观测点/);
});
it("displays draining_loop and flushing_oil states for active 31015 survey requests", () => {
  const s = snapshot();
  s.telemetry.fields.USV_STAT.value = 14;
  s.requests.push({
    id: "req-survey-1",
    target_system: 1,
    sender_system: 255,
    sender_component: 190,
    session: 1,
    request: 1,
    command: 31015,
    params: [0, 0],
    created_unix_ms: 0,
    clock_id: s.clock_id,
    created_ms: 0,
    last_send_ms: 0,
    attempts: 1,
    retry_allowed: false,
    generation: s.telemetry.generation,
    state: "executing",
    receipt: true,
    seq: 2,
    retired: false,
    observed_running: true,
    end_status_seq: null,
    stop_targets: [],
    cleanup_failed: false,
    event: {
      v: 1,
      session: 1,
      tcp_session: 1,
      request: 1,
      command: 31015,
      sender_system: 255,
      sender_component: 190,
      phase: "progress",
      outcome: "",
      reason: "",
      seq: 2,
      attempt_id: "att-1",
      state: "draining_loop",
      preflight_phase: "complete",
      cleanup_failed: false,
    },
    timeline: [
      { at_ms: 0, clock_id: s.clock_id, name: "progress", detail: "" },
    ],
  });
  const view = render(<SamplingProgress s={s} />);
  expect(screen.getByText("连续走航 · 收尾完成当前循环")).toBeInTheDocument();

  s.requests[0].event!.state = "flushing_oil";
  view.rerender(<SamplingProgress s={s} />);
  expect(screen.getByText("连续走航 · 原地油相推送")).toBeInTheDocument();
  Object.assign(s.requests[0].event!, { state: "running", drain_phase: "flushing_oil", flush_remaining_s: 62 });
  s.telemetry.fields.mode = { ...s.telemetry.fields.USV_STAT, value: 5 };
  s.now_ms = 1000;
  view.rerender(<SamplingProgress s={s} />);
  expect(screen.getByRole("status")).toHaveTextContent("LOITER 驻留 · 剩余 1:01");
  s.now_ms = 6000;
  view.rerender(<SamplingProgress s={s} />);
  expect(screen.getByRole("status")).toHaveTextContent("驻留未确认 · 等待船端更新");
  s.now_ms = 2000;
  s.requests[0].event!.flush_remaining_s = 1;
  view.rerender(<SamplingProgress s={s} />);
  expect(screen.getByRole("status")).toHaveTextContent("等待停泵确认");
});

it("renders PreflightPipeline stages for underway preflight, active phase, and waiting_gps pause", () => {
  const s = snapshot();
  s.telemetry.fields.USV_STAT.value = 8;
  s.underway_autostart = {
    request_id: "req-underway-pre",
    stage: "preparing",
    detail: "等待载荷原地预准备（期间自动启动分光与基线）",
    flight_id: null,
    started_ms: 0,
    stage_ms: 0,
  };
  s.requests.push({
    id: "req-underway-pre",
    target_system: 1,
    sender_system: 254,
    sender_component: 190,
    session: 1,
    request: 1,
    command: 31015,
    params: [0, 0],
    created_unix_ms: 0,
    clock_id: s.clock_id,
    created_ms: 0,
    last_send_ms: 0,
    attempts: 1,
    retry_allowed: false,
    generation: s.telemetry.generation,
    state: "executing",
    receipt: true,
    seq: 2,
    retired: false,
    observed_running: true,
    end_status_seq: null,
    stop_targets: [],
    cleanup_failed: false,
    event: {
      v: 1,
      session: 1,
      tcp_session: 1,
      request: 1,
      command: 31015,
      sender_system: 1,
      sender_component: 191,
      phase: "progress",
      outcome: "",
      reason: "",
      seq: 2,
      attempt_id: "att-real",
      preflight_phase: "separating",
      cleanup_failed: false,
    },
    timeline: [{ at_ms: 0, clock_id: s.clock_id, name: "progress", detail: "" }],
  });
  const view = render(<PreflightPipeline s={s} />);
  expect(screen.getByText("走航自动起航")).toBeInTheDocument();
  expect(view.container.querySelector('[aria-current="step"]')).toHaveTextContent(
    "油相分离",
  );

  s.telemetry.fields.USV_STAT.value = 14;
  s.underway_autostart.stage = "waiting_gps";
  s.underway_autostart.detail =
    "预准备已完成，当前 GPS 无效，已暂停切 AUTO；请等待 GPS 定位就绪后自动起航";
  view.rerender(<PreflightPipeline s={s} />);
  expect(view.container.querySelectorAll(".preflight-step.done")).toHaveLength(9);
  const stateEl = view.container.querySelector(".sampling-state");
  expect(stateEl).toHaveClass("warn");
  expect(stateEl).toHaveTextContent("已暂停切 AUTO");
});

it("refuses to mark PreflightPipeline steps as done when USV_STAT=14 lacks execution evidence", () => {
  const s = snapshot();
  s.telemetry.fields.USV_STAT.value = 14;
  s.requests.push({
    id: "req-no-exec",
    target_system: 1,
    sender_system: 254,
    sender_component: 190,
    session: 1,
    request: 2,
    command: 31015,
    params: [0, 0],
    created_unix_ms: 0,
    clock_id: s.clock_id,
    created_ms: 0,
    last_send_ms: 0,
    attempts: 1,
    retry_allowed: false,
    generation: s.telemetry.generation,
    state: "accepted",
    receipt: true,
    seq: 1,
    retired: false,
    observed_running: false,
    end_status_seq: null,
    stop_targets: [],
    cleanup_failed: false,
    event: {
      v: 1,
      session: 1,
      tcp_session: 1,
      request: 2,
      command: 31015,
      sender_system: 1,
      sender_component: 191,
      phase: "request",
      outcome: "accepted",
      reason: "",
      seq: 1,
      attempt_id: "",
      preflight_phase: "",
      cleanup_failed: false,
    },
    timeline: [{ at_ms: 0, clock_id: s.clock_id, name: "request", detail: "" }],
  });
  const view = render(<PreflightPipeline s={s} />);
  expect(view.container.querySelectorAll(".preflight-step.done")).toHaveLength(0);
  expect(view.container.querySelectorAll(".preflight-step.failed")).toHaveLength(1);
  expect(screen.getByText(/未执行真实预准备/)).toBeInTheDocument();
});
