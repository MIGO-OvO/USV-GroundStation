import { test, expect } from "@playwright/test";
import { emptySnapshot } from "../../src/backend";

test("underway survey polygon planning and cockpit execution loop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  const snapshot = structuredClone(emptySnapshot);
  snapshot.link = "connected";
  snapshot.payload_online = true;
  snapshot.telemetry.system_id = 1;
  snapshot.navigation.upload = true;
  snapshot.navigation.auto = true;
  snapshot.navigation.loiter = true;
  snapshot.navigation.change_speed = true;
  snapshot.actions = snapshot.actions.map((a) => ({ ...a, allowed: true }));
  snapshot.telemetry.fields = {
    gps_fix: { value: 6, received_ms: 0, sequence: 1, source_component: 1 },
    latitude: { value: 25.314, received_ms: 0, sequence: 1, source_component: 1 },
    longitude: { value: 110.413, received_ms: 0, sequence: 1, source_component: 1 },
    mode: { value: 4, received_ms: 0, sequence: 1, source_component: 1 },
    USV_STAT: { value: 0, received_ms: 0, sequence: 1, source_component: 191 },
    USV_ADS: { value: 3, received_ms: 0, sequence: 1, source_component: 191 },
    USV_VLD: { value: 1, received_ms: 0, sequence: 1, source_component: 191 },
    USV_BSET: { value: 1, received_ms: 0, sequence: 1, source_component: 191 },
    USV_PROTO: { value: 1, received_ms: 0, sequence: 1, source_component: 191 },
  };

  await page.addInitScript((snap) => {
    localStorage.setItem(
      "usv.preferences",
      JSON.stringify({
        mapEnabled: false,
        mapSource: "google",
        mapStyle: "gsatellite",
        theme: "light",
      }),
    );
    const calls: { command: string; args: Record<string, unknown> }[] = [];
    Object.assign(window, {
      isTauri: true,
      underwayCalls: calls,
      __TAURI_INTERNALS__: {
        transformCallback: () => 1,
        unregisterCallback: () => {},
        invoke: async (command: string, args: Record<string, unknown>) => {
          if (command === "station_subscribe") {
            (args.channel as { onmessage: (s: unknown) => void }).onmessage(
              snap,
            );
            return 1;
          }
          if (command === "station_snapshot") return snap;
          calls.push({ command, args });
          if (command === "ros_control") return { success: true, data: {} };
          return {};
        },
      },
    });
  }, snapshot);

  await page.goto("/");
  await page.getByRole("button", { name: "规划航线", exact: true }).click();
  await page.getByRole("tab", { name: "连续走航" }).click();
  await page.getByRole("button", { name: "快速矩形" }).click();

  await expect(page.getByText("水域范围 (4 顶点)")).toBeVisible();
  await expect(page.getByText("扫描测线")).toBeVisible();

  await page.getByRole("button", { name: "密 5m" }).click();
  await expect(page.getByLabel("航线间距（米）")).toHaveValue("5");

  await page.getByRole("button", { name: "50%" }).click();
  await expect(page.getByRole("spinbutton", { name: "任务目标航速（m/s）" })).toHaveValue(
    "0.6",
  );

  await page.getByRole("checkbox", { name: "90° 十字交叉复扫" }).check();
  await page.getByRole("button", { name: /航点明细/ }).click();
  await expect(page.getByRole("checkbox", { name: /采样/ })).toHaveCount(0);

  await page.getByRole("button", { name: "上传并校验" }).click();
  const dialog = page.getByRole("dialog", { name: "确认设备操作" });
  await expect(dialog).toContainText("连续走航采样");
  await expect(dialog).toContainText("目标航速 0.60 m/s（50%）");
  await dialog.getByRole("textbox", { name: "任务名称" }).fill("东湖走航");
  await dialog.getByRole("button", { name: "确认执行" }).click();
  await expect(dialog).not.toBeVisible();

  await page.getByRole("button", { name: "驾驶舱", exact: true }).click();
  await expect(page.getByText("东湖走航")).toBeVisible();
  await expect(page.getByText("连续走航采样")).toBeVisible();
  await expect(page.getByText("0.60 m/s (50%)")).toBeVisible();

  const checklistLayout = await page
    .locator(".preflight-checklist li")
    .evaluateAll((items) => {
      const rects = items.map((el) => el.getBoundingClientRect());
      const rows = new Set(rects.map((r) => Math.round(r.y / 4) * 4));
      const cols = new Set(rects.map((r) => Math.round(r.x / 4) * 4));
      const preflightLabel = items[4]?.querySelector(".preflight-label");
      const truncated = preflightLabel
        ? preflightLabel.scrollWidth > preflightLabel.clientWidth + 1
        : true;
      return {
        count: rects.length,
        rows: rows.size,
        cols: cols.size,
        truncated,
      };
    });
  expect(checklistLayout).toEqual({
    count: 5,
    rows: 3,
    cols: 2,
    truncated: false,
  });
  await expect(page.getByText("走航预准备")).toBeVisible();
  await expect(page.getByRole("button", { name: "开始走航" })).toBeVisible();
  await page.screenshot({
    path: ".impeccable/review/cockpit-underway-1280.png",
    fullPage: true,
  });

  await page.getByRole("button", { name: "启动走航", exact: true }).click();
  await expect(dialog.getByRole("textbox", { name: "走航任务名称" })).toHaveValue(
    "东湖走航",
  );
  await dialog.getByRole("button", { name: "确认执行" }).click();
  await expect(dialog).not.toBeVisible();

  await page.getByRole("group", { name: "在线航速比例" }).getByRole("button", { name: "70%" }).click();
  await page.getByRole("button", { name: "应用航速" }).click();
  await expect(dialog).toContainText("0.84 m/s（约 70%）");
  await dialog.getByRole("button", { name: "确认执行" }).click();
  await expect(dialog).not.toBeVisible();

  const recordedIntents = await page.evaluate(
    () =>
      (
        window as unknown as {
          underwayCalls: { command: string; args: Record<string, unknown> }[];
        }
      ).underwayCalls,
  );
  expect(recordedIntents).toContainEqual(
    expect.objectContaining({
      command: "station_intent",
      args: expect.objectContaining({
        intent: expect.objectContaining({
          type: "set_speed",
          speed_mps: 0.84,
          confirmed: true,
        }),
      }),
    }),
  );

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth,
  );
  expect(overflow).toBe(true);
  expect(errors).toEqual([]);
});
