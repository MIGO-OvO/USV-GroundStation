import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import Diagnostics, { Timeline } from "./Diagnostics";
import { emptySnapshot } from "./backend";
import type { Diagnostic, Preferences, RequestRecord, Snapshot } from "./types";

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

function makeRecord(overrides: Partial<RequestRecord>): RequestRecord {
  return {
    id: "req-1",
    target_system: 1,
    sender_system: 254,
    sender_component: 190,
    session: 49,
    request: 1,
    command: 31017,
    params: [0, 0],
    created_unix_ms: 1796806626645,
    clock_id: "clock-a",
    created_ms: 1000,
    last_send_ms: 1000,
    attempts: 1,
    retry_allowed: false,
    generation: 1,
    state: "succeeded",
    receipt: true,
    seq: 1,
    retired: true,
    observed_running: false,
    end_status_seq: null,
    stop_targets: [],
    cleanup_failed: false,
    observed_ack: null,
    event: null,
    timeline: [
      { at_ms: 1000, clock_id: "clock-a", name: "created", detail: "created" },
      { at_ms: 1000, clock_id: "clock-a", name: "sent", detail: "sent" },
      { at_ms: 1243, clock_id: "clock-a", name: "request", detail: "accepted" },
    ],
    ...overrides,
  };
}

function makeDiagnostic(index: number, kind = "mavlink"): Diagnostic {
  return {
    index,
    unix_ms: 1796806626000 + index,
    mono_ms: 1000 + index,
    clock_id: "clock-a",
    kind,
    direction: "rx",
    system: 1,
    component: 240,
    message_id: 111,
    mav_sequence: index % 256,
    command: null,
    request: null,
    session: null,
    detail: { seq_index: index, payload: `msg-${index}` },
  };
}

it("renders 4 stages without unconfirmed progress/terminal for single-step commands and keeps observed ACK green once receipt is confirmed", () => {
  const r = makeRecord({
    command: 31017,
    receipt: true,
    observed_ack: { at_ms: 1189, clock_id: "clock-a", result: 0 },
  });
  const view = render(<Timeline r={r} diagnostics={[]} />);

  const stages = view.container.querySelectorAll(".timeline-stages > li");
  expect(stages).toHaveLength(4);
  expect(view.container.querySelector(".timeline-stages")).toHaveClass(
    "compact",
  );
  expect(screen.queryByText("设备进度")).not.toBeInTheDocument();
  expect(screen.queryByText("终态事件")).not.toBeInTheDocument();
  expect(screen.queryByText("未确认")).not.toBeInTheDocument();

  expect(
    screen.getByText("收到同命令 ACK，无法关联请求身份"),
  ).toBeInTheDocument();
  expect(screen.getByText("ACCEPTED · 本机 +0.189 s")).toBeInTheDocument();
  expect(stages[2]).toHaveClass("observed");
  expect(stages[2]).not.toHaveClass("ack-only");
});

it("renders all 6 stages for task commands and marks observed ACK as ack-only amber before correlated receipt arrives", () => {
  const r = makeRecord({
    command: 31010,
    state: "sent",
    receipt: false,
    retired: false,
    observed_ack: { at_ms: 1150, clock_id: "clock-a", result: 5 },
    timeline: [
      { at_ms: 1000, clock_id: "clock-a", name: "created", detail: "created" },
      { at_ms: 1000, clock_id: "clock-a", name: "sent", detail: "sent" },
    ],
  });
  const view = render(<Timeline r={r} diagnostics={[]} />);

  const stages = view.container.querySelectorAll(".timeline-stages > li");
  expect(stages).toHaveLength(6);
  expect(screen.getByText("设备进度")).toBeInTheDocument();
  expect(screen.getByText("终态事件")).toBeInTheDocument();
  expect(stages[2]).toHaveClass("observed", "ack-only");
  expect(screen.getByText("IN_PROGRESS · 本机 +0.150 s")).toBeInTheDocument();
  expect(screen.getAllByText("未确认")).toHaveLength(3);
});

it("lazily renders packet detail JSON, supports pausing packet updates, and keeps telemetry freshness sorted", () => {
  const s: Snapshot = structuredClone(emptySnapshot);
  s.now_ms = 5000;
  s.diagnostics = [makeDiagnostic(1), makeDiagnostic(2)];
  s.telemetry.fields = {
    USV_VOLT: { value: 1.2, received_ms: 4800, sequence: 2, source_component: 191 },
    PUMP_X: { value: 10, received_ms: 4900, sequence: 1, source_component: 191 },
    armed: { value: 1, received_ms: 4700, sequence: 3, source_component: 1 },
  };

  const view = render(
    <Diagnostics
      s={s}
      preferences={preferences}
      selected=""
      onSelect={() => {}}
      notify={() => {}}
    />,
  );

  // Lazy JSON rendering: collapsed rows should not render <pre> until toggled open.
  expect(view.container.querySelectorAll(".packets pre")).toHaveLength(0);
  const firstDetails = view.container.querySelector(
    ".packets details",
  ) as HTMLDetailsElement;
  firstDetails.open = true;
  fireEvent(firstDetails, new Event("toggle"));
  expect(view.container.querySelectorAll(".packets pre")).toHaveLength(1);
  expect(view.container.querySelector(".packets pre")?.textContent).toContain(
    '"msg-1"',
  );

  // Telemetry freshness fields sorted deterministically by field name.
  const fieldLabels = Array.from(
    view.container.querySelectorAll(".freshness-grid > div > span"),
  ).map((el) => el.textContent);
  expect(fieldLabels).toEqual(["armed", "PUMP_X", "USV_VOLT"]);

  // Pause list freezes diagnostics rows across incoming snapshot updates.
  fireEvent.click(screen.getByRole("button", { name: "暂停列表" }));
  expect(screen.getByText(/已暂停刷新/)).toBeInTheDocument();

  const nextSnapshot: Snapshot = structuredClone(s);
  nextSnapshot.diagnostics = [
    makeDiagnostic(1),
    makeDiagnostic(2),
    makeDiagnostic(3),
  ];
  view.rerender(
    <Diagnostics
      s={nextSnapshot}
      preferences={preferences}
      selected=""
      onSelect={() => {}}
      notify={() => {}}
    />,
  );
  expect(view.container.querySelectorAll(".packets tbody tr")).toHaveLength(2);

  fireEvent.click(screen.getByRole("button", { name: "恢复实时" }));
  expect(view.container.querySelectorAll(".packets tbody tr")).toHaveLength(3);
});
