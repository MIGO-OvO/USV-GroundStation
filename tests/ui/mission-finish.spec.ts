import { test, expect } from "@playwright/test";
import { emptySnapshot } from "../../src/backend";

for (const width of [1280, 600]) {
  test(`survey countdown and confirmed RTL at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 600 ? 900 : 720 });
    const s = structuredClone(emptySnapshot);
    Object.assign(s, { link: "connected", payload_online: true, now_ms: 1000 });
    s.telemetry.system_id = 1;
    s.navigation.rtl = s.navigation.loiter = true;
    const field = (value: number) => ({ value, received_ms: 0, sequence: 1, source_component: 1 });
    s.telemetry.fields = { mode: field(5), armed: field(1), gps_fix: field(4), USV_STAT: field(14) };
    s.mission.verified = true;
    s.mission.draft = { version: 1, kind: "underway_survey", waypoints: [] };
    Object.assign(s, { requests: [{ id: "survey", command: 31015, clock_id: "", generation: 0,
      state: "executing", retired: false, timeline: [{ clock_id: "", name: "progress", at_ms: 0 }],
      event: { phase: "progress", drain_phase: "flushing_oil", flush_remaining_s: 73, attempt_id: "test" } }] });
    await page.addInitScript((initial) => {
      localStorage.setItem("usv.preferences", JSON.stringify({ mapEnabled: false }));
      Object.assign(window, { isTauri: true, __TAURI_INTERNALS__: {
        transformCallback: () => 1, unregisterCallback: () => {},
        invoke: async (cmd: string, args: {channel: {onmessage: (s: unknown) => void}, intent: unknown}) => {
          if (cmd === "station_subscribe") {
            Object.assign(window, { showSnapshot: (s: unknown) => args.channel.onmessage(s) });
            args.channel.onmessage(initial);
            return 1;
          }
          if (cmd === "station_intent") Object.assign(window, { lastIntent: args.intent });
          return {};
        },
      } });
    }, s);
    await page.goto("/");
    const show = () => page.evaluate((snap) => (window as any).showSnapshot(snap), s);
    const countdown = page.getByText(/油相推送 · 剩余 1:12 · LOITER 驻留/);
    await expect(countdown).toBeVisible();
    await expect(page.getByRole("button", { name: "RTL 返航" })).toBeDisabled();
    expect(await countdown.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    s.requests = [];
    s.telemetry.fields.mode = field(10);
    s.telemetry.fields.USV_STAT = field(0);
    s.telemetry.fields.mission_complete = field(1);
    s.mission.draft.kind = "waypoint_sampling";
    await show();
    const strip = page.locator(".survey-complete-strip");
    await expect(strip).toContainText("航点采样航线已完成");
    await strip.getByRole("button", { name: "确认返航" }).click();
    await expect(page.getByRole("dialog")).toContainText("HOME 或集结点");
    await page.getByRole("button", { name: "确认执行" }).click();
    expect(await page.evaluate(() => (window as any).lastIntent)).toMatchObject({ type: "mode", mode: 11, confirmed: true });
    s.telemetry.fields.mode = field(11);
    s.telemetry.fields.rtl_distance = field(48);
    await show();
    await expect(strip).toContainText("距目标 48 米");
    await expect(strip).not.toContainText("已确认到达");
    s.telemetry.fields.rtl_arrived = field(1);
    await show();
    await expect(strip).toContainText("飞控已确认到达返航目标");
    await strip.getByRole("button", { name: "切换驻留" }).click();
    await expect(page.getByRole("dialog")).toContainText("LOITER");
    expect(await strip.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  });
}
