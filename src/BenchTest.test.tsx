import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import BenchView, {
  BENCH_PARAM_NAMES,
  analyzeServoSymmetry,
  useBenchSession,
  summarizeDeadband,
} from "./BenchTest";
import Diagnostics from "./Diagnostics";
import { emptySnapshot } from "./backend";
import type { ParamEntry, Preferences, Snapshot } from "./types";

function BenchTest(
  props: Omit<React.ComponentProps<typeof BenchView>, "session">,
) {
  const session = useBenchSession(props.s);
  return <BenchView key={session.identity} session={session} {...props} />;
}
const button = (name: string) =>
  name.startsWith("写入 ")
    ? screen.getByLabelText(name)
    : screen.getByRole("button", { name });
const confirmation = () => screen.getByLabelText(/我已确认台架安全/);
const change = (label: string | RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

afterEach(() => {
  cleanup();
});

const preferences: Preferences = {
  rosUrl: "http://10.42.0.1:5000",
  mapStyle: "gsatellite",
  mapSource: "google",
  offline: false,
  theme: "light",
  mapEnabled: true,
};

function makeConnectedSnapshot(): Snapshot {
  const s = structuredClone(emptySnapshot);
  s.now_ms = 5000;
  s.unix_ms = 1797238200000;
  s.link = "connected";
  s.telemetry.system_id = 1;
  s.telemetry.component_id = 1;
  s.telemetry.heartbeat_ms = 4900;
  const put = (name: string, value: number) => {
    s.telemetry.fields[name] = {
      value,
      received_ms: 4950,
      sequence: 1,
      source_component: 1,
    };
  };
  put("mode", 0);
  put("armed", 0);
  put("servo1_raw", 1560);
  put("servo3_raw", 1545);
  put("rc1_raw", 1501);
  put("rc3_raw", 1625);
  put("battery_voltage", 7.32);
  put("battery_current", -12.47);
  put("yawspeed", -24.5);
  put("throttle", 35);
  return s;
}

function makeParamMap(
  overrides: Record<string, number> = {},
): Record<string, ParamEntry> {
  const base: Record<string, number> = {
    SERVO1_FUNCTION: 73,
    SERVO1_MIN: 1000,
    SERVO1_TRIM: 1500,
    SERVO1_MAX: 2000,
    SERVO1_REVERSED: 0,
    SERVO3_FUNCTION: 74,
    SERVO3_MIN: 1000,
    SERVO3_TRIM: 1500,
    SERVO3_MAX: 2000,
    SERVO3_REVERSED: 0,
    ...overrides,
  };
  const map: Record<string, ParamEntry> = {};
  for (const [name, value] of Object.entries(base)) {
    map[name] = {
      name,
      value,
      param_type: "INT16",
      index: 1,
      updated_ms: 4800,
    };
  }
  return map;
}

it("analyzeServoSymmetry flags trim mismatch and wrong function", () => {
  expect(analyzeServoSymmetry(makeParamMap())).toEqual({
    issues: [],
    complete: true,
  });

  const mismatch = analyzeServoSymmetry(makeParamMap({ SERVO1_TRIM: 1530 }));
  expect(mismatch.complete).toBe(true);
  expect(mismatch.issues.some((x) => x.includes("SERVO1_TRIM=1530"))).toBe(
    true,
  );

  const wrongFn = analyzeServoSymmetry(makeParamMap({ SERVO3_FUNCTION: 70 }));
  expect(wrongFn.issues.some((x) => x.includes("SERVO3_FUNCTION=70"))).toBe(
    true,
  );
});

it("summarizeDeadband reports asymmetry when forward diff >= 15 us", () => {
  const res = summarizeDeadband({
    leftForward: 1560,
    rightForward: 1525,
    leftReverse: null,
    rightReverse: null,
  });
  expect(res.forwardDiff).toBe(35);
  expect(res.severity).toBe("warn");
  expect(res.diagnosis).toContain("+35 µs");
  expect(res.diagnosis).toContain("右桨明显更早起转");

  const ok = summarizeDeadband({
    leftForward: 1530,
    rightForward: 1525,
    leftReverse: 1470,
    rightReverse: 1475,
  });
  expect(ok.severity).toBe("ok");
});

it("renders live SERVO1/SERVO3 gauges, RC, battery, and yawspeed telemetry", () => {
  const s = makeConnectedSnapshot();
  render(<BenchTest s={s} send={vi.fn()} notify={vi.fn()} />);

  expect(screen.getByText("飞控已连接")).toBeInTheDocument();
  expect(screen.getByText("MANUAL")).toBeInTheDocument();
  expect(screen.getByText(/1560 µs/)).toBeInTheDocument();
  expect(screen.getByText(/1545 µs/)).toBeInTheDocument();
  expect(screen.getByText(/Δ \(左 - 右\) \+15 µs/)).toBeInTheDocument();
  expect(screen.getByText("1501 µs")).toBeInTheDocument();
  expect(screen.getByText("1625 µs")).toBeInTheDocument();
  expect(screen.getByText("7.32 V")).toBeInTheDocument();
  expect(screen.getByText("-24.5 °/s")).toBeInTheDocument();
});

it("enforces safety confirmation and mode gating while keeping emergency stop usable", async () => {
  const s = makeConnectedSnapshot();
  const send = vi.fn().mockResolvedValue({});
  render(<BenchTest s={s} send={send} notify={vi.fn()} />);

  const pulseBtn = screen.getByRole("button", { name: "发送脉冲" });
  const stopBtn = screen.getByRole("button", { name: "立即停转" });

  expect(pulseBtn).toBeDisabled();
  expect(stopBtn).toBeEnabled();

  fireEvent.click(stopBtn);
  await waitFor(() => {
    expect(send).toHaveBeenCalledWith({ type: "stop_motor_test" });
    expect(stopBtn).toBeEnabled();
  });

  fireEvent.click(screen.getByRole("checkbox", { name: /我已确认台架安全/ }));
  await waitFor(() => expect(pulseBtn).toBeEnabled());

  fireEvent.click(pulseBtn);
  await waitFor(() =>
    expect(send).toHaveBeenCalledWith({
      type: "motor_test",
      generation: 0,
      side: "left",
      pwm: 1550,
      duration_s: 1.2,
      allow_full_range: false,
      confirmed: true,
    }),
  );

  await waitFor(() => expect(pulseBtn).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "读取台架参数" }));
  await waitFor(() =>
    expect(send).toHaveBeenCalledWith({
      type: "read_params",
      names: [...BENCH_PARAM_NAMES],
    }),
  );
});

it("blocks motor test in AUTO mode and displays FCU STATUSTEXT feedback", () => {
  const s = makeConnectedSnapshot();
  s.telemetry.fields.mode.value = 10;
  s.diagnostics = [
    {
      index: 7,
      unix_ms: s.unix_ms,
      mono_ms: 4960,
      clock_id: s.clock_id,
      kind: "fcu_statustext",
      direction: "rx",
      system: 1,
      component: 1,
      message_id: 253,
      mav_sequence: 1,
      command: null,
      request: null,
      session: null,
      detail: { severity: 2, text: "Motor Test: Safety switch" },
    },
  ];
  render(<BenchTest s={s} send={vi.fn()} notify={vi.fn()} />);

  expect(screen.getByRole("alert")).toHaveTextContent(/MANUAL 或 HOLD/);
  expect(
    screen.getByText(/FCU：Motor Test: Safety switch/),
  ).toBeInTheDocument();

  fireEvent.click(screen.getByRole("checkbox", { name: /我已确认台架安全/ }));
  expect(screen.getByRole("button", { name: "发送脉冲" })).toBeDisabled();
});

it("keeps confirmation, drafts and records on tab changes but stops and never replays a pulse", async () => {
  const s = makeConnectedSnapshot();
  s.params.quick = Object.values(makeParamMap());
  const send = vi.fn().mockResolvedValue({});
  function Host() {
    const bench = useBenchSession(s);
    return (
      <Diagnostics
        bench={bench}
        s={s}
        preferences={preferences}
        selected=""
        onSelect={vi.fn()}
        send={send}
        notify={vi.fn()}
      />
    );
  }
  render(<Host />);
  fireEvent.click(button("推进台架测试"));
  fireEvent.click(confirmation());
  fireEvent.click(screen.getByLabelText(/允许全量程/));
  change("SERVO3_MAX", "1857");
  fireEvent.click(button("右桨 SERVO3"));
  fireEvent.click(button("标记已起转"));
  fireEvent.click(button("发送脉冲"));
  await waitFor(() => expect(button("发送脉冲")).toBeEnabled());
  fireEvent.click(button("地面站通信"));
  expect(screen.getByText("结构化通信记录")).toBeInTheDocument();
  expect(send).toHaveBeenLastCalledWith({ type: "stop_motor_test" });
  fireEvent.click(button("推进台架测试"));
  expect(confirmation()).toBeChecked();
  expect(screen.getByLabelText(/允许全量程/)).not.toBeChecked();
  expect(screen.getByLabelText("SERVO3_MAX")).toHaveValue(1857);
  expect(button("右桨 SERVO3")).toHaveClass("active");
  expect(screen.getByText("1510 µs")).toBeVisible();
  expect(send).toHaveBeenCalledTimes(2);
});

it.each(["generation", "vehicle", "disconnect", "stop", "unknown"])(
  "forgets safety and travel edits after %s",
  (event) => {
    const s = makeConnectedSnapshot();
    s.params.quick = Object.values(makeParamMap());
    const send = vi.fn();
    const view = (s: Snapshot) => (
      <BenchTest s={s} send={send} notify={vi.fn()} />
    );
    const { rerender } = render(view(s));
    fireEvent.click(confirmation());
    change("SERVO1_MIN", "1170");
    const next = structuredClone(s);
    if (event === "generation") next.telemetry.generation++;
    if (event === "vehicle") next.telemetry.system_id = 2;
    if (event === "disconnect") next.link = "disconnected";
    if (event === "stop") next.safety.emergency_latched = true;
    if (event === "unknown") next.safety.outputs_unknown = true;
    rerender(view(next));
    expect(confirmation()).not.toBeChecked();
    rerender(view(s));
    expect(confirmation()).not.toBeChecked();
    expect(screen.getByLabelText("SERVO1_MIN")).toHaveValue(1000);
    expect(button("发送脉冲")).toBeDisabled();
    expect(send).not.toHaveBeenCalled();
  },
);

it("uses readback and validates each proposed travel value against the live neighbours", async () => {
  const s = makeConnectedSnapshot();
  const send = vi.fn().mockResolvedValue({});
  const onOpenParams = vi.fn();
  const view = (s: Snapshot) => (
    <BenchTest s={s} send={send} notify={vi.fn()} onOpenParams={onOpenParams} />
  );
  const { rerender } = render(view(s));
  expect(screen.getByLabelText("SERVO1_MIN")).toBeDisabled();
  expect(screen.queryByText(/电调实测/)).toBeNull();
  s.params.quick = Object.values(
    makeParamMap({ SERVO3_TRIM: 1510, SERVO3_MAX: 1930, MOT_STR_THR_MIX: 0.5 }),
  );
  rerender(view(s));
  expect(screen.getByLabelText("SERVO3_MAX")).toHaveValue(1930);
  expect(button("写入 SERVO3_MAX")).toBeDisabled();
  fireEvent.click(screen.getAllByRole("button", { name: "填入标准值" })[1]);
  expect(screen.getByLabelText("SERVO3_MAX")).toHaveValue(2000);
  fireEvent.click(button("撤销编辑"));
  expect(screen.getByLabelText("SERVO3_MAX")).toHaveValue(1930);
  change("SERVO3_TRIM", "1480");
  for (const invalid of ["", "1490", "1510", "1999.1", "2201"]) {
    change("SERVO3_MAX", invalid);
    expect(button("写入 SERVO3_MAX")).toBeDisabled();
  }
  change("SERVO1_MIN", "799");
  expect(button("写入 SERVO1_MIN")).toBeDisabled();
  change("SERVO1_TRIM", "2000");
  expect(button("写入 SERVO1_TRIM")).toBeDisabled();
  change("SERVO3_MAX", "1873");
  expect(send).not.toHaveBeenCalled();
  const armed = structuredClone(s);
  armed.telemetry.fields.armed.value = 1;
  rerender(view(armed));
  expect(button("写入 SERVO3_MAX")).toBeDisabled();
  rerender(view(s));
  fireEvent.click(button("写入 SERVO3_MAX"));
  await waitFor(() => expect(button("写入 SERVO3_MAX")).toBeEnabled());
  expect(send).toHaveBeenCalledWith(
    {
      type: "set_param",
      bench_generation: 0,
      name: "SERVO3_MAX",
      value: 1873,
      confirmed: true,
    },
    expect.stringContaining("SERVO3_MAX 从 1930 改为 1873"),
  );
  change("MOT_STR_THR_MIX 快捷值", "0.9");
  fireEvent.click(button("写入 MOT_STR_THR_MIX"));
  await waitFor(() =>
    expect(send).toHaveBeenCalledWith(
      {
        type: "set_param",
        bench_generation: 0,
        name: "MOT_STR_THR_MIX",
        value: 0.9,
        confirmed: true,
      },
      expect.any(String),
    ),
  );
  fireEvent.click(button("全部飞控参数"));
  expect(onOpenParams).toHaveBeenCalledTimes(1);
});

it("prevents out of range pulses and keeps stop available during reads", () => {
  const s = makeConnectedSnapshot();
  const send = vi.fn(() => new Promise<void>(() => {}));
  render(<BenchTest s={s} send={send} notify={vi.fn()} />);
  fireEvent.click(confirmation());
  change(/目标 PWM/, "1701");
  expect(button("发送脉冲")).toBeDisabled();
  fireEvent.click(screen.getByLabelText(/允许全量程/));
  expect(button("发送脉冲")).toBeEnabled();
  change(/脉冲时长/, "");
  expect(button("发送脉冲")).toBeDisabled();
  expect(button("步进下一档")).toBeDisabled();
  fireEvent.click(button("读取台架参数"));
  fireEvent.click(button("立即停转"));
  expect(send).toHaveBeenLastCalledWith({ type: "stop_motor_test" });
});
