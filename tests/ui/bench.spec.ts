import { test, expect } from "@playwright/test";
import { emptySnapshot } from "../../src/backend";

for (const width of [1440, 600]) {
  test(`bench retains same-link edits and confirms only the chosen channel at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: width === 600 ? 800 : 850 });
    const snapshot = structuredClone(emptySnapshot);
    snapshot.link = "connected";
    snapshot.telemetry.system_id = 1;
    snapshot.params.system_id = 1;
    snapshot.params.revision = 1;
    for (const [key, value] of Object.entries({
      mode: 0,
      armed: 0,
      servo1_raw: 1550,
      servo3_raw: 1525,
      rc1_raw: 1500,
      rc3_raw: 1550,
      battery_voltage: 11.4,
      battery_current: -12.3,
      throttle: 10,
      yawspeed: 0,
    })) {
      snapshot.telemetry.fields[key] = {
        value,
        received_ms: 0,
        sequence: 1,
        source_component: 1,
      };
    }
    await page.addInitScript((snapshot) => {
      localStorage.setItem(
        "usv.preferences",
        JSON.stringify({
          mapEnabled: false,
          theme: window.innerWidth === 600 ? "dark" : "light",
        }),
      );
      const entries = Object.entries({
        SERVO1_FUNCTION: 73,
        SERVO1_MIN: 1000,
        SERVO1_TRIM: 1500,
        SERVO1_MAX: 2000,
        SERVO1_REVERSED: 0,
        SERVO3_FUNCTION: 74,
        SERVO3_MIN: 1000,
        SERVO3_TRIM: 1500,
        SERVO3_MAX: 1900,
        SERVO3_REVERSED: 0,
        MOT_THR_MAX: 100,
        MOT_STR_THR_MIX: 0.5,
        WP_PIVOT_ANGLE: 45,
        CRUISE_THROTTLE: 50,
      }).map(([name, value]) => ({
        name,
        value,
        param_type: "INT16",
        index: 1,
        updated_ms: 0,
      }));
      const intents: unknown[] = [];
      let publish: () => void;
      Object.assign(window, {
        isTauri: true,
        benchIntents: intents,
        reconnect: () => {
          snapshot.telemetry.generation++;
          publish();
        },
        __TAURI_INTERNALS__: {
          transformCallback: () => 1,
          unregisterCallback: () => {},
          invoke: async (command: string, args: any) => {
            if (command === "station_subscribe") {
              publish = () => args.channel.onmessage(structuredClone(snapshot));
              publish();
              return 1;
            }
            if (command === "station_params") return structuredClone(entries);
            if (command === "station_intent") {
              const intent = args.intent;
              intents.push(intent);
              if (intent.type === "set_param") {
                const source = entries.find((e) => e.name === intent.name)!;
                const old = source.value;
                source.value = intent.value;
                snapshot.params.revision++;
                snapshot.params.recent_writes = [
                  {
                    id: "1",
                    name: intent.name,
                    old_value: old,
                    target_value: intent.value,
                    actual_value: intent.value,
                    state: "confirmed",
                    detail: "",
                    created_ms: 0,
                    updated_ms: 0,
                    param_type: "INT16",
                  },
                ];
                publish();
              }
              return {};
            }
            return null;
          },
        },
      });
    }, snapshot);
    await page.goto("/");
    const click = async (name: string) =>
      page.getByRole("button", { name, exact: true }).click();
    await click("诊断");
    await click("推进台架测试");
    const checkbox = page.getByLabel(/我已确认台架安全/);
    await checkbox.check();
    const input = page.getByLabel("SERVO3_MAX", { exact: true });
    await expect(input).toHaveValue("1900");
    const scroll = page.locator(".diagnostics-scroll");
    await expect
      .poll(() => scroll.evaluate((el) => el.scrollWidth - el.clientWidth))
      .toBeLessThanOrEqual(1);
    await page.screenshot({ path: `.impeccable/review/bench-${width}.png` });
    await input.fill("1837");
    await click("驾驶舱");
    await click("诊断");
    await expect(checkbox).toBeChecked();
    await expect(input).toHaveValue("1837");
    await page
      .locator(".bench-channel")
      .last()
      .evaluate((el) => el.scrollIntoView({ block: "center" }));
    await expect(
      page.getByRole("button", { name: "立即停转" }),
    ).toBeInViewport();
    await page.screenshot({
      path: `.impeccable/review/bench-params-${width}.png`,
    });
    const intents = () => page.evaluate(() => (window as any).benchIntents);
    await click("写入 SERVO3_MAX");
    await expect(page.getByRole("dialog")).toContainText(
      "SERVO3_MAX 从 1900 改为 1837",
    );
    expect(await intents()).toEqual([]);
    await click("确认执行");
    await expect(page.locator(".bench-write-status")).toContainText(
      "已回读确认",
    );
    await expect(
      page.getByRole("button", { name: "写入 SERVO3_MAX" }),
    ).toBeDisabled();
    expect(await intents()).toEqual([
      {
        type: "set_param",
        bench_generation: 0,
        name: "SERVO3_MAX",
        value: 1837,
        confirmed: true,
      },
    ]);
    await click("驾驶舱");
    await page.evaluate(() => (window as any).reconnect());
    await click("诊断");
    await expect(checkbox).not.toBeChecked();
    await expect(page.getByRole("button", { name: "发送脉冲" })).toBeDisabled();
  });
}
