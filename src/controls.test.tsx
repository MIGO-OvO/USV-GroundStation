import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Snapshot, RequestRecord } from "./types";
import { emptySnapshot } from "./backend";
import { PayloadControls } from "./PayloadWorkspace";
import { Timeline } from "./Diagnostics";
import { Reading } from "./ui";
import App from "./App";
import Settings from "./Settings";

const mock = vi.hoisted(() => ({
  snapshot: null as unknown as Snapshot,
  send: vi.fn().mockResolvedValue({}),
}));
vi.mock("./MapView", () => ({ default: () => <div aria-label="test map" /> }));
vi.mock("./backend", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./backend")>()),
  useStation: () => ({ snapshot: mock.snapshot, error: null, send: mock.send }),
}));
beforeEach(() => {
  mock.snapshot = structuredClone(emptySnapshot);
  mock.send.mockClear();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("confirms MANUAL and dismisses ordinary feedback after five seconds", async () => {
  vi.useFakeTimers();
  mock.snapshot.link = "connected";
  mock.snapshot.telemetry.system_id = 1;
  mock.snapshot.navigation.manual = true;
  mock.snapshot.telemetry.fields.mode = {
    value: 4,
    received_ms: 0,
    sequence: 1,
    source_component: 1,
  };
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  const { rerender } = render(<App />);
  fireEvent.click(screen.getByRole("button", { name: "MANUAL 手动" }));
  expect(mock.send).not.toHaveBeenCalled();
  expect(screen.getByRole("dialog")).toHaveTextContent("遥控器接管");
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "确认执行" })),
  );
  expect(mock.send).toHaveBeenCalledExactlyOnceWith({
    type: "mode",
    mode: 0,
    confirmed: true,
  });
  const toast = screen.getByRole("status").closest(".toast") as HTMLElement;
  expect(within(toast).getByText("5 s")).toBeInTheDocument();
  act(() => vi.advanceTimersByTime(2000));
  expect(within(toast).getByText("3 s")).toBeInTheDocument();
  mock.snapshot.telemetry.fields.mode.value = 0;
  rerender(<App />);
  expect(screen.getByRole("button", { name: "MANUAL 手动" })).toBeDisabled();
  act(() => vi.advanceTimersByTime(2999));
  expect(toast).toBeInTheDocument();
  act(() => vi.advanceTimersByTime(1));
  expect(toast).not.toBeInTheDocument();
});

it("restores saved serial settings after disconnect and navigation", () => {
  mock.snapshot.saved_connection = {
    config: { kind: "serial", port: "COM14", baud: 230400 },
    target_system: 7,
  };
  render(<App />);
  fireEvent.click(screen.getByRole("button", { name: "连接与设置" }));
  expect(screen.getByRole("combobox", { name: "串口设备" })).toHaveValue(
    "COM14",
  );
  expect(screen.getByRole("combobox", { name: "波特率" })).toHaveValue(
    "230400",
  );
  expect(screen.getByRole("spinbutton", { name: "目标 sysid" })).toHaveValue(7);
  fireEvent.click(screen.getByRole("button", { name: "诊断" }));
  fireEvent.click(screen.getByRole("button", { name: "连接与设置" }));
  expect(screen.getByRole("combobox", { name: "串口设备" })).toHaveValue(
    "COM14",
  );
  expect(mock.send).not.toHaveBeenCalled();
});

it("hydrates a delayed backend profile and preserves subsequent form edits", () => {
  const props = {
    s: mock.snapshot,
    preferences: {
      rosUrl: "http://10.42.0.1:5000",
      mapStyle: "gsatellite",
      mapSource: "google" as const,
      offline: true,
      theme: "light" as const,
      mapEnabled: false,
    },
    setPreferences: vi.fn(),
    send: mock.send,
    notify: vi.fn(),
  };
  const view = render(<Settings {...props} />);
  const saved = {
    config: { kind: "tcp" as const, host: "10.42.0.1", port: 5762 },
    target_system: 1,
  };
  view.rerender(
    <Settings {...props} s={{ ...mock.snapshot, saved_connection: saved }} />,
  );
  expect(screen.getByRole("textbox", { name: "TCP 主机" })).toHaveValue(
    "10.42.0.1",
  );
  expect(screen.getByRole("spinbutton", { name: "端口" })).toHaveValue(5762);
  fireEvent.change(screen.getByRole("textbox", { name: "TCP 主机" }), {
    target: { value: "10.42.0.2" },
  });
  view.rerender(
    <Settings
      {...props}
      s={{ ...mock.snapshot, saved_connection: structuredClone(saved) }}
    />,
  );
  expect(screen.getByRole("textbox", { name: "TCP 主机" })).toHaveValue(
    "10.42.0.2",
  );
  expect(mock.send).not.toHaveBeenCalled();
});

it.each([
  [undefined, "http://10.42.0.1:5000"],
  ["http://127.0.0.1:5000", "http://10.42.0.1:5000"],
  ["http://192.168.2.10:5000", "http://192.168.2.10:5000"],
])("loads ROS Web preference %s as %s", (rosUrl, expected) => {
  localStorage.setItem("usv.preferences", JSON.stringify({ rosUrl }));
  render(<App />);
  fireEvent.click(screen.getByRole("button", { name: "连接与设置" }));
  expect(screen.getByPlaceholderText("http://10.42.0.1:5000")).toHaveValue(
    expected,
  );
});

it("migrates the old ROS-only map setting to automatic local Google maps", () => {
  localStorage.setItem(
    "usv.preferences",
    JSON.stringify({ mapEnabled: false, theme: "dark" }),
  );
  render(<App />);
  fireEvent.click(screen.getByRole("button", { name: "连接与设置" }));
  expect(screen.getByRole("checkbox", { name: "启用底图" })).toBeChecked();
  expect(screen.getByRole("combobox", { name: "地图来源" })).toHaveValue(
    "google",
  );
  expect(screen.getByRole("combobox", { name: "界面主题" })).toHaveValue(
    "dark",
  );
});

it("keeps physical controls disabled with no backend evidence", () => {
  render(<App />);
  expect(screen.getByRole("button", { name: "解锁" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "急停" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "采样" }));
  expect(screen.getByRole("button", { name: "点采样" })).toBeDisabled();
  expect(mock.send).not.toHaveBeenCalled();
});
it("submits one point-sample intent without requiring GPS in the UI", () => {
  const s = structuredClone(emptySnapshot);
  s.telemetry.system_id = 1;
  s.actions.find((a) => a.command === 31010)!.allowed = true;
  const send = vi.fn();
  render(<PayloadControls s={s} send={send} manualEnabled />);
  expect(screen.getByText(/手动泵控已开启/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "点采样" }));
  expect(send.mock.calls[0][1]).toContain("确认停泵后自动退出手动模式");
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toEqual({
    type: "payload",
    command: 31010,
    param1: 0,
    param2: 0,
    confirmed: true,
  });
});
it("requires confirmation before arm reaches Rust", () => {
  mock.snapshot.navigation.arm = true;
  mock.snapshot.telemetry.system_id = 1;
  mock.snapshot.telemetry.fields.armed = {
    value: 0,
    received_ms: 0,
    sequence: 1,
    source_component: 1,
  };
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  render(<App />);
  fireEvent.click(screen.getByRole("button", { name: "解锁" }));
  expect(mock.send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "确认执行" }));
  expect(mock.send).toHaveBeenCalledExactlyOnceWith({
    type: "arm",
    armed: true,
    confirmed: true,
  });
});
it("shows unknown hardware sentinel separately from stale telemetry", () => {
  const s = structuredClone(emptySnapshot);
  s.telemetry.fields.USV_ETMP = {
    value: -1,
    received_ms: 0,
    sequence: 1,
    source_component: 191,
  };
  const view = render(<Reading s={s} name="USV_ETMP" />);
  expect(screen.getByText("未知")).toBeInTheDocument();
  s.now_ms = 4000;
  view.rerender(<Reading s={s} name="USV_ETMP" />);
  expect(screen.getByText("已过期")).toBeInTheDocument();
});
it("does not present standard ACK as correlated acceptance or execution", () => {
  const r: RequestRecord = {
    id: "r1",
    target_system: 1,
    sender_system: 254,
    sender_component: 190,
    session: 1,
    request: 1,
    command: 31010,
    params: [0, 0],
    created_unix_ms: 1000,
    clock_id: "clock-a",
    created_ms: 0,
    last_send_ms: 10,
    attempts: 1,
    retry_allowed: true,
    generation: 1,
    state: "sent",
    receipt: false,
    seq: 0,
    retired: false,
    observed_running: false,
    end_status_seq: null,
    stop_targets: [],
    cleanup_failed: false,
    event: null,
    timeline: [
      { at_ms: 0, clock_id: "clock-a", name: "created", detail: "created" },
      { at_ms: 10, clock_id: "clock-a", name: "sent", detail: "sent" },
    ],
  };
  render(
    <Timeline
      r={r}
      diagnostics={[
        {
          index: 1,
          unix_ms: 1100,
          mono_ms: 100,
          clock_id: "clock-a",
          kind: "ack_unattributed",
          direction: "rx",
          system: 1,
          component: 191,
          message_id: 77,
          mav_sequence: 3,
          command: null,
          request: null,
          session: null,
          detail: { candidate_requests: ["r1"] },
        },
      ]}
    />,
  );
  expect(
    screen.getByText("收到同命令 ACK，无法关联请求身份"),
  ).toBeInTheDocument();
  expect(screen.getAllByText("未确认")).toHaveLength(3);
});

it("offers reread and full stop instead of disabled onsite stop verification when outputs are syncing", async () => {
  mock.snapshot.link = "connected";
  mock.snapshot.telemetry.system_id = 1;
  mock.snapshot.safety.outputs_unknown = true;
  mock.snapshot.actions = mock.snapshot.actions.map((a) =>
    a.command === 31011 ? { ...a, allowed: true, reason: "" } : a,
  );
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  const view = render(<App />);
  const banner = screen
    .getByText("设备输出状态待同步")
    .closest(".safety-banner") as HTMLElement;
  expect(banner).toBeInTheDocument();
  expect(
    within(banner).queryByRole("button", { name: "确认现场停止" }),
  ).not.toBeInTheDocument();

  await act(async () =>
    fireEvent.click(within(banner).getByRole("button", { name: "重读状态" })),
  );
  expect(mock.send).toHaveBeenCalledWith({ type: "refresh_payload" });

  fireEvent.click(
    within(banner).getByRole("button", { name: "停止采样及输出" }),
  );
  expect(screen.getByRole("dialog")).toHaveTextContent("停止采样及输出");
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "确认执行" })),
  );
  expect(mock.send).toHaveBeenLastCalledWith({
    type: "payload",
    command: 31011,
    param1: 0,
    param2: 0,
    confirmed: true,
  });

  mock.snapshot.safety.emergency_latched = true;
  view.rerender(<App />);
  expect(screen.getByText("急停保护保持中")).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "确认现场停止" }),
  ).toBeDisabled();
});

it("surfaces underway survey controls, readiness checklist, and LOITER warning in Cockpit", async () => {
  localStorage.setItem(
    "usv.mission",
    JSON.stringify({
      version: 1,
      name: "东湖走航",
      kind: "underway_survey",
      waypoints: [
        { lat: 25.314, lon: 110.412, altitude: 0, sample: false, timeout_s: 1800 },
        { lat: 25.315, lon: 110.413, altitude: 0, sample: false, timeout_s: 1800 },
      ],
    }),
  );
  mock.snapshot.link = "connected";
  mock.snapshot.payload_online = true;
  mock.snapshot.telemetry.system_id = 1;
  mock.snapshot.navigation.loiter = true;
  mock.snapshot.telemetry.fields.mode = {
    value: 10,
    received_ms: 0,
    sequence: 1,
    source_component: 1,
  };
  mock.snapshot.telemetry.fields.USV_STAT = {
    value: 14,
    received_ms: 0,
    sequence: 1,
    source_component: 191,
  };
  mock.snapshot.telemetry.fields.USV_LOOP = {
    value: 4,
    received_ms: 0,
    sequence: 1,
    source_component: 191,
  };
  mock.snapshot.actions = mock.snapshot.actions.map((a) =>
    [31015, 31016, 31018].includes(a.command) ? { ...a, allowed: true } : a,
  );
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  render(<App />);
  expect(screen.getByText("东湖走航")).toBeInTheDocument();
  expect(screen.getByText("连续走航采样")).toBeInTheDocument();
  expect(screen.getByRole("list", { name: "走航与采样就绪检查" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "停止走航" })).toBeEnabled();

  fireEvent.click(screen.getByRole("button", { name: "LOITER 定点" }));
  expect(screen.getByRole("dialog")).toHaveTextContent("同步结束自动走航并关闭任务级连续进样泵");
});

it("shows Cockpit live SetSpeed (178) only when allowed and hides it otherwise", async () => {
  mock.snapshot.link = "connected";
  mock.snapshot.telemetry.system_id = 1;
  mock.snapshot.navigation.change_speed = false;
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  const { rerender } = render(<App />);
  expect(screen.queryByRole("button", { name: "应用航速" })).toBeNull();

  mock.snapshot.navigation.change_speed = true;
  rerender(<App />);
  expect(screen.getByRole("button", { name: "应用航速" })).toBeEnabled();

  fireEvent.click(screen.getByRole("button", { name: "70%" }));
  fireEvent.click(screen.getByRole("button", { name: "应用航速" }));
  expect(screen.getByRole("dialog")).toHaveTextContent("0.84 m/s");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "确认执行" }));
  });
  expect(mock.send).toHaveBeenCalledWith({
    type: "set_speed",
    speed_mps: 0.84,
    confirmed: true,
  });
});

it("isolates Cockpit survey vs point payload tabs and reduces stop clutter", () => {
  localStorage.setItem(
    "usv.mission",
    JSON.stringify({
      version: 1,
      name: "定点测试",
      kind: "waypoint_sampling",
      waypoints: [
        { lat: 25.314, lon: 110.412, altitude: 0, sample: true, timeout_s: 300 },
      ],
    }),
  );
  mock.snapshot.link = "connected";
  mock.snapshot.payload_online = true;
  mock.snapshot.telemetry.system_id = 1;
  mock.snapshot.actions = mock.snapshot.actions.map((a) => ({ ...a, allowed: true }));

  render(<App />);
  const payloadSection = screen.getByRole("heading", { name: "采样载荷" }).closest("section")!;
  expect(within(payloadSection).getByRole("tab", { name: "点采" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(within(payloadSection).getByRole("button", { name: "点采样" })).toBeInTheDocument();
  expect(within(payloadSection).queryByRole("button", { name: "泵组归零" })).toBeNull();
  expect(within(payloadSection).getByRole("button", { name: "载荷全停" })).toBeInTheDocument();
  expect(within(payloadSection).queryByRole("button", { name: "启动走航" })).toBeNull();
  expect(within(payloadSection).queryByRole("button", { name: "停止走航" })).toBeNull();
  expect(within(payloadSection).queryByRole("button", { name: "停止分光采集" })).toBeNull();

  fireEvent.click(within(payloadSection).getByRole("tab", { name: "走航" }));
  expect(within(payloadSection).getByRole("button", { name: "启动走航" })).toBeInTheDocument();
  expect(within(payloadSection).queryByRole("button", { name: "点采样" })).toBeNull();
});

it("hides routine ACK/feedback cards in Cockpit and shows dismissible alert only on errors", () => {
  mock.snapshot.link = "connected";
  mock.snapshot.telemetry.system_id = 1;
  mock.snapshot.flight_requests = [
    {
      id: "f1",
      command: 176,
      name: "MANUAL",
      state: "confirmed",
      created_ms: 100,
      sent_ms: 110,
      ack_result: 0,
      desired_field: "mode",
      desired_value: 0,
      baseline_seq: 1,
    },
  ];
  mock.snapshot.requests = [
    {
      id: "r-ok",
      target_system: 1,
      sender_system: 254,
      sender_component: 190,
      session: 1,
      request: 1,
      command: 31017,
      params: [0, 0],
      created_unix_ms: 1000,
      clock_id: "clock-a",
      created_ms: 10,
      last_send_ms: 20,
      attempts: 1,
      retry_allowed: false,
      generation: 1,
      state: "succeeded",
      receipt: true,
      seq: 2,
      retired: true,
      observed_running: false,
      end_status_seq: null,
      stop_targets: [],
      cleanup_failed: false,
      event: null,
      timeline: [],
    },
  ];

  const { rerender } = render(<App />);
  expect(screen.queryByRole("heading", { name: "命令反馈" })).toBeNull();
  expect(screen.queryByText(/标准 ACK/)).toBeNull();
  expect(screen.queryByText(/状态已确认/)).toBeNull();

  mock.snapshot.requests.push({
    ...mock.snapshot.requests[0],
    id: "r-fail",
    command: 31015,
    state: "failed",
  });
  rerender(<App />);
  const alert = screen.getByRole("alert");
  expect(alert).toHaveTextContent("启动走航：失败");
  fireEvent.click(within(alert).getByRole("button", { name: "关闭异常提示" }));
  expect(screen.queryByRole("alert")).toBeNull();
});

it("provides direct preflight shortcut in Cockpit checklist and displays active phase", () => {
  localStorage.setItem(
    "usv.mission",
    JSON.stringify({
      version: 1,
      name: "东湖走航",
      kind: "underway_survey",
      waypoints: [
        { lat: 25.314, lon: 110.412, altitude: 0, sample: false, timeout_s: 1800 },
      ],
    }),
  );
  mock.snapshot.link = "connected";
  mock.snapshot.payload_online = true;
  mock.snapshot.telemetry.system_id = 1;
  mock.snapshot.actions = mock.snapshot.actions.map((a) =>
    a.command === 31015 ? { ...a, allowed: true } : a,
  );
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };

  const { rerender } = render(<App />);
  const checklist = screen.getByRole("list", { name: "走航与采样就绪检查" });
  expect(within(checklist).getByText("走航预准备")).toBeInTheDocument();
  fireEvent.click(within(checklist).getByRole("button", { name: "开始走航" }));
  expect(screen.getByRole("dialog")).toHaveTextContent("31015");

  mock.snapshot.telemetry.fields.USV_STAT = {
    value: 8,
    received_ms: 0,
    sequence: 1,
    source_component: 191,
  };
  mock.snapshot.requests = [
    {
      id: "r-pre",
      target_system: 1,
      sender_system: 254,
      sender_component: 190,
      session: 1,
      request: 2,
      command: 31015,
      params: [0, 0],
      created_unix_ms: 1000,
      clock_id: mock.snapshot.clock_id,
      created_ms: 0,
      last_send_ms: 0,
      attempts: 1,
      retry_allowed: false,
      generation: mock.snapshot.telemetry.generation,
      state: "executing",
      receipt: true,
      seq: 3,
      retired: false,
      observed_running: true,
      end_status_seq: null,
      stop_targets: [],
      cleanup_failed: false,
      event: {
        v: 1,
        session: 1,
        request: 2,
        seq: 3,
        command: 31015,
        sender_system: 1,
        sender_component: 191,
        tcp_session: 1,
        phase: "preparing",
        outcome: "",
        reason: "",
        attempt_id: "att-1",
        preflight_phase: "homing",
        cleanup_failed: false,
      },
      timeline: [
        { at_ms: 0, clock_id: mock.snapshot.clock_id, name: "executing", detail: "" },
      ],
    },
  ];
  rerender(<App />);
  expect(within(checklist).getByText("预准备 · 泵组归零")).toBeInTheDocument();
});

it("structures Sampling payload controls by active mission kind and separates point vs survey flows", () => {
  localStorage.setItem(
    "usv.mission",
    JSON.stringify({
      version: 1,
      name: "东湖走航",
      kind: "underway_survey",
      waypoints: [
        { lat: 25.314, lon: 110.412, altitude: 0, sample: false, timeout_s: 1800 },
      ],
    }),
  );
  mock.snapshot.link = "connected";
  mock.snapshot.payload_online = true;
  mock.snapshot.telemetry.system_id = 1;
  mock.snapshot.actions = mock.snapshot.actions.map((a) => ({ ...a, allowed: true }));

  render(<App />);
  fireEvent.click(screen.getByRole("button", { name: /^采样$/ }));

  expect(screen.getByRole("tab", { name: "连续走航" })).toHaveAttribute("aria-selected", "true");
  expect(screen.getByRole("button", { name: "分光采集：关" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "启动走航" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "停止走航" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "停止采样及输出" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "归零校准" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "点采样" })).toBeNull();
  expect(screen.queryByRole("button", { name: "暂停采样" })).toBeNull();

  fireEvent.click(screen.getByRole("tab", { name: "定点单采" }));
  expect(screen.getByRole("button", { name: "点采样" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "暂停采样" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "恢复采样" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "停止采样及输出" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "启动走航" })).toBeNull();
});

it("lets operators unselect unmounted X axis and keeps lab preflight controls removed across workspaces", () => {
  localStorage.setItem(
    "usv.mission",
    JSON.stringify({
      version: 1,
      name: "东湖走航",
      kind: "underway_survey",
      waypoints: [
        { lat: 25.314, lon: 110.412, altitude: 0, sample: false, timeout_s: 1800 },
      ],
    }),
  );
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  mock.snapshot.link = "connected";
  mock.snapshot.payload_online = true;
  mock.snapshot.telemetry.system_id = 1;
  mock.snapshot.actions = mock.snapshot.actions.map((a) => ({ ...a, allowed: true }));

  render(<App />);
  fireEvent.click(screen.getByRole("button", { name: /^采样$/ }));

  expect(screen.queryByRole("button", { name: /仅测预准备/ })).toBeNull();

  const axisGroup = screen.getByRole("group", { name: "归零参与轴" });
  expect(within(axisGroup).getByRole("button", { name: "X 轴" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  fireEvent.click(within(axisGroup).getByRole("button", { name: "X 轴" }));
  expect(within(axisGroup).getByRole("button", { name: "X 轴" })).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  expect(screen.getByText(/参与归零：Y \/ Z \/ A（已跳过 X）/)).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "归零校准" }));
  const calDialog = screen.getByRole("dialog");
  expect(calDialog).toHaveTextContent("Y / Z / A");
  fireEvent.click(within(calDialog).getByRole("button", { name: "确认执行" }));
  expect(mock.send).toHaveBeenCalledWith({
    type: "payload",
    command: 31014,
    param1: 14,
    param2: 0,
    confirmed: true,
  });

  fireEvent.click(screen.getByRole("button", { name: /^诊断$/ }));
  fireEvent.click(screen.getByRole("button", { name: "Jetson / ROS" }));
  expect(screen.queryByText(/台架联调 · 载荷预准备单测/)).toBeNull();
  expect(screen.queryByRole("button", { name: /仅测预准备/ })).toBeNull();
});

it("prevents false ready checkmarks when preflight was skipped and warns operator when pausing for GPS after preflight", () => {
  localStorage.setItem(
    "usv.mission",
    JSON.stringify({
      version: 1,
      name: "东湖走航",
      kind: "underway_survey",
      waypoints: [
        { lat: 25.314, lon: 110.412, altitude: 0, sample: false, timeout_s: 1800 },
      ],
    }),
  );
  mock.snapshot.link = "connected";
  mock.snapshot.payload_online = true;
  mock.snapshot.telemetry.system_id = 1;
  mock.snapshot.actions = mock.snapshot.actions.map((a) => ({ ...a, allowed: true }));
  mock.snapshot.telemetry.fields.USV_STAT = {
    value: 14,
    received_ms: 0,
    sequence: 2,
    source_component: 191,
  };
  mock.snapshot.underway_autostart = {
    request_id: "r-skipped",
    stage: "failed",
    detail: "船端未执行真实载荷预准备即直接进入走航态",
    flight_id: null,
    started_ms: 0,
    stage_ms: 100,
    preflight_skipped: true,
  };
  mock.snapshot.requests = [
    {
      id: "r-skipped",
      target_system: 1,
      sender_system: 254,
      sender_component: 190,
      session: 1,
      request: 1,
      command: 31015,
      params: [0, 0],
      created_unix_ms: 1000,
      clock_id: mock.snapshot.clock_id,
      created_ms: 0,
      last_send_ms: 0,
      attempts: 1,
      retry_allowed: false,
      generation: mock.snapshot.telemetry.generation,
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
        request: 1,
        seq: 1,
        command: 31015,
        sender_system: 1,
        sender_component: 191,
        tcp_session: 1,
        phase: "request",
        outcome: "accepted",
        reason: "",
        attempt_id: "",
        preflight_phase: "",
        cleanup_failed: false,
      },
      timeline: [{ at_ms: 0, clock_id: mock.snapshot.clock_id, name: "request", detail: "" }],
    },
  ];

  const view = render(<App />);
  const checklist = screen.getByRole("list", { name: "走航与采样就绪检查" });
  expect(within(checklist).getByText("预准备未执行")).toBeInTheDocument();
  expect(within(checklist).queryByText("走航就绪")).toBeNull();

  mock.snapshot.underway_autostart = {
    request_id: "r-wait-gps",
    stage: "waiting_gps",
    detail: "预准备已完成，当前 GPS 无效，已暂停切 AUTO；请等待 GPS 定位就绪后自动起航",
    flight_id: null,
    started_ms: 0,
    stage_ms: 200,
  };
  mock.snapshot.requests[0].event!.attempt_id = "att-real";
  view.rerender(<App />);
  const gpsAlert = screen.getByRole("alert", { hidden: false });
  expect(gpsAlert).toHaveTextContent("已暂停切 AUTO");
  expect(within(checklist).getByText("等待 GPS 定位起航")).toBeInTheDocument();
});
