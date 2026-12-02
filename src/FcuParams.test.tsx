import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Snapshot } from "./types";
import { emptySnapshot } from "./backend";
import App from "./App";
import FcuParams from "./FcuParams";
import { formatParamFile, parseParamFile } from "./fcuParamsCatalog";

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
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
});

afterEach(() => {
  cleanup();
});

it("renders LOIT_USV_MODE missing state cleanly and disables writes while disconnected", () => {
  mock.snapshot.link = "connected";
  mock.snapshot.telemetry.system_id = 1;
  mock.snapshot.params = {
    state: "idle",
    detail: "",
    received: 1,
    total: 0,
    revision: 1,
    stale: false,
    system_id: 1,
    quick: [
      {
        name: "LOIT_RADIUS",
        value: 2.0,
        param_type: "REAL32",
        index: 12,
        updated_ms: 100,
      },
    ],
    missing_quick: ["LOIT_USV_MODE"],
    pending_write: null,
    recent_writes: [],
  };
  const { rerender } = render(
    <FcuParams s={mock.snapshot} send={mock.send} notify={vi.fn()} />,
  );
  expect(screen.getByText("当前固件无此参数")).toBeInTheDocument();
  expect(
    screen.getByRole("combobox", { name: "LOIT_USV_MODE 水面 LOITER 控制律" }),
  ).toBeDisabled();

  mock.snapshot.link = "disconnected";
  rerender(<FcuParams s={mock.snapshot} send={mock.send} notify={vi.fn()} />);
  expect(
    screen.getByText(
      "当前显示断开前的飞控参数缓存，数值仅供参考；重新连接飞控并读取后可修改写入。",
    ),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "读取常用参数" }),
  ).toBeDisabled();
  expect(
    screen.getByRole("button", { name: "同步全部参数" }),
  ).toBeDisabled();
});

it("confirms and dispatches armed LOIT_USV_MODE waterborne hot fallback", async () => {
  mock.snapshot.link = "connected";
  mock.snapshot.telemetry.system_id = 1;
  mock.snapshot.telemetry.fields.armed = {
    value: 1,
    received_ms: 0,
    sequence: 1,
    source_component: 1,
  };
  mock.snapshot.params = {
    state: "ready",
    detail: "已同步 1 项参数",
    received: 1,
    total: 1,
    revision: 2,
    stale: false,
    system_id: 1,
    quick: [
      {
        name: "LOIT_USV_MODE",
        value: 1,
        param_type: "INT8",
        index: 5,
        updated_ms: 100,
      },
    ],
    missing_quick: [],
    pending_write: null,
    recent_writes: [],
  };

  render(<App />);
  fireEvent.click(screen.getByRole("button", { name: "连接与设置" }));
  const select = screen.getByRole("combobox", {
    name: "LOIT_USV_MODE 水面 LOITER 控制律",
  });
  fireEvent.change(select, { target: { value: "0" } });
  const writeBtn = screen.getAllByRole("button", { name: "写入" })[0];
  expect(writeBtn).toBeEnabled();
  fireEvent.click(writeBtn);

  const dialog = screen.getByRole("dialog");
  expect(dialog).toHaveTextContent("LOIT_USV_MODE");
  expect(dialog).toHaveTextContent("当前飞控已解锁");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "确认执行" }));
  });
  expect(mock.send).toHaveBeenCalledExactlyOnceWith({
    type: "set_param",
    name: "LOIT_USV_MODE",
    value: 0,
    confirmed: true,
  });
});

it("shows sending, confirmed, rejected, and unknown write evidence states", () => {
  mock.snapshot.link = "connected";
  mock.snapshot.telemetry.system_id = 1;

  for (const [state, label] of [
    ["sending", "等待回读"],
    ["confirmed", "已回读确认"],
    ["rejected", "回读不匹配"],
    ["unknown", "超时未确认"],
  ] as const) {
    mock.snapshot.params = {
      state: "ready",
      detail: "",
      received: 1,
      total: 1,
      revision: 3,
      stale: false,
      system_id: 1,
      quick: [],
      missing_quick: [],
      pending_write:
        state === "sending"
          ? {
              id: "pw-1",
              name: "LOIT_RADIUS",
              old_value: 2,
              target_value: 3,
              actual_value: null,
              param_type: "REAL32",
              state,
              detail: "等待回读",
              created_ms: 100,
              updated_ms: 100,
            }
          : null,
      recent_writes:
        state === "sending"
          ? []
          : [
              {
                id: "pw-1",
                name: "LOIT_RADIUS",
                old_value: 2,
                target_value: 3,
                actual_value: state === "confirmed" ? 3 : 2,
                param_type: "REAL32",
                state,
                detail: label,
                created_ms: 100,
                updated_ms: 200,
              },
            ],
    };
    const { unmount } = render(
      <FcuParams s={mock.snapshot} send={mock.send} notify={vi.fn()} />,
    );
    expect(screen.getByText(label, { selector: ".state" })).toBeInTheDocument();
    unmount();
  }
});

it("filters all-params table, supports on-demand named read, and parses .param diff files", async () => {
  mock.snapshot.link = "connected";
  mock.snapshot.telemetry.system_id = 1;
  mock.snapshot.params = {
    state: "ready",
    detail: "已同步 2 项参数",
    received: 2,
    total: 2,
    revision: 4,
    stale: false,
    system_id: 1,
    quick: [
      {
        name: "LOIT_RADIUS",
        value: 2,
        param_type: "REAL32",
        index: 10,
        updated_ms: 100,
      },
      {
        name: "CRUISE_SPEED",
        value: 1.5,
        param_type: "REAL32",
        index: 11,
        updated_ms: 100,
      },
    ],
    missing_quick: [],
    pending_write: null,
    recent_writes: [],
  };

  render(<FcuParams s={mock.snapshot} send={mock.send} notify={vi.fn()} />);
  fireEvent.click(screen.getByRole("tab", { name: "全部参数（2）" }));
  const search = screen.getByRole("searchbox", { name: "搜索飞控参数" });
  fireEvent.change(search, { target: { value: "RTL_ALT" } });
  const readBtn = screen.getByRole("button", { name: "读取 RTL_ALT" });
  await act(async () => {
    fireEvent.click(readBtn);
  });
  expect(mock.send).toHaveBeenCalledWith({
    type: "read_params",
    names: ["RTL_ALT"],
  });

  // Verify formatParamFile & parseParamFile roundtrip and comment skipping
  const text = formatParamFile(mock.snapshot.params.quick, 1);
  expect(text).toContain("LOIT_RADIUS,2");
  const parsed = parseParamFile("# comment\nLOIT_RADIUS 3.5\nbad line\nCRUISE_SPEED,1.5\n");
  expect(parsed.skipped).toBe(1);
  expect(parsed.entries).toEqual([
    { name: "CRUISE_SPEED", value: 1.5 },
    { name: "LOIT_RADIUS", value: 3.5 },
  ]);
});
