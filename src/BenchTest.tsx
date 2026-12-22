import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Gauge,
  OctagonAlert,
  Play,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  StepForward,
} from "lucide-react";
import type { Notify, ParamEntry, SendIntent, Snapshot } from "./types";
import { call, native, object } from "./backend";
import { field, mavResultText, modes, number, stateText } from "./format";
import "./BenchTest.css";

const NEUTRAL_PWM = 1500;
const SERVO_MIN_SCALE = 1000;
const SERVO_MAX_SCALE = 2000;
const SAFE_PWM_MIN = 1300;
const SAFE_PWM_MAX = 1700;
const FULL_PWM_MIN = 1050;
const FULL_PWM_MAX = 1950;

export const BENCH_EXTRA_PARAMS = [
  "MOT_PWM_TYPE",
  "MOT_THR_MIN",
  "MOT_THR_MAX",
  "MOT_STR_THR_MIX",
  "MOT_THST_EXPO",
  "MOT_THST_ASYM",
  "CRUISE_SPEED",
  "CRUISE_THROTTLE",
  "WP_SPEED",
  "WP_PIVOT_ANGLE",
  "BATT_MONITOR",
  "BATT_VOLT_MULT",
  "BATT_AMP_PERVLT",
] as const;

export const BENCH_PARAM_NAMES = [
  "SERVO1_FUNCTION",
  "SERVO1_MIN",
  "SERVO1_TRIM",
  "SERVO1_MAX",
  "SERVO1_REVERSED",
  "SERVO3_FUNCTION",
  "SERVO3_MIN",
  "SERVO3_TRIM",
  "SERVO3_MAX",
  "SERVO3_REVERSED",
  ...BENCH_EXTRA_PARAMS,
] as const;

export interface DeadbandRecords {
  leftForward: number | null;
  rightForward: number | null;
  leftReverse: number | null;
  rightReverse: number | null;
}

export type SweepSlot = keyof DeadbandRecords;

const SWEEP_SLOTS: {
  key: SweepSlot;
  label: string;
  side: "left" | "right";
  dir: 1 | -1;
}[] = [
  { key: "leftForward", label: "左桨正转", side: "left", dir: 1 },
  { key: "rightForward", label: "右桨正转", side: "right", dir: 1 },
  { key: "leftReverse", label: "左桨反转", side: "left", dir: -1 },
  { key: "rightReverse", label: "右桨反转", side: "right", dir: -1 },
];

export function analyzeServoSymmetry(paramMap: Record<string, ParamEntry>): {
  issues: string[];
  complete: boolean;
} {
  const issues: string[] = [];
  let loadedServoPairs = 0;

  for (const suffix of ["MIN", "TRIM", "MAX", "REVERSED"] as const) {
    const left = paramMap[`SERVO1_${suffix}`];
    const right = paramMap[`SERVO3_${suffix}`];
    if (left && right) {
      loadedServoPairs += 1;
      if (Math.abs(left.value - right.value) > 1e-4) {
        issues.push(
          `SERVO1_${suffix}=${formatShortParam(left.value)} 与 SERVO3_${suffix}=${formatShortParam(right.value)} 不一致`,
        );
      }
    }
  }

  const f1 = paramMap.SERVO1_FUNCTION;
  const f3 = paramMap.SERVO3_FUNCTION;
  if (f1 && Math.round(f1.value) !== 73) {
    issues.push(
      `SERVO1_FUNCTION=${formatShortParam(f1.value)}（通常应为 73 = ThrottleLeft）`,
    );
  }
  if (f3 && Math.round(f3.value) !== 74) {
    issues.push(
      `SERVO3_FUNCTION=${formatShortParam(f3.value)}（通常应为 74 = ThrottleRight）`,
    );
  }

  return {
    issues,
    complete: loadedServoPairs === 4 && Boolean(f1) && Boolean(f3),
  };
}

export function summarizeDeadband(records: DeadbandRecords): {
  forwardDiff: number | null;
  reverseDiff: number | null;
  diagnosis: string;
  severity: "ok" | "warn" | "idle";
} {
  const forwardDiff =
    records.leftForward != null && records.rightForward != null
      ? records.leftForward - records.rightForward
      : null;
  const reverseDiff =
    records.leftReverse != null && records.rightReverse != null
      ? Math.abs(records.leftReverse - NEUTRAL_PWM) -
        Math.abs(records.rightReverse - NEUTRAL_PWM)
      : null;

  if (forwardDiff == null && reverseDiff == null) {
    return {
      forwardDiff: null,
      reverseDiff: null,
      diagnosis: "分别标记左右桨的起转值，即可比较同一方向的起转差。",
      severity: "idle",
    };
  }

  const maxSkew = Math.max(
    forwardDiff != null ? Math.abs(forwardDiff) : 0,
    reverseDiff != null ? Math.abs(reverseDiff) : 0,
  );
  if (maxSkew >= 15) {
    const parts: string[] = [];
    if (forwardDiff != null && Math.abs(forwardDiff) >= 15) {
      parts.push(
        `正转门槛差 left-right=${forwardDiff > 0 ? `+${forwardDiff}` : forwardDiff} µs（${
          forwardDiff > 0 ? "右" : "左"
        }桨明显更早起转）`,
      );
    }
    if (reverseDiff != null && Math.abs(reverseDiff) >= 15) {
      parts.push(
        `反转偏移差 left-right=${reverseDiff > 0 ? `+${reverseDiff}` : reverseDiff} µs`,
      );
    }
    return {
      forwardDiff,
      reverseDiff,
      diagnosis: `${parts.join("；")}。建议对两台电调重新同步校准油门行程与中位死区。`,
      severity: "warn",
    };
  }

  return {
    forwardDiff,
    reverseDiff,
    diagnosis: "左右推进器起转门槛接近（差值 < 15 µs），起转死区基本对称。",
    severity: "ok",
  };
}

function formatShortParam(value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (Math.abs(value - Math.round(value)) < 1e-4) {
    return String(Math.round(value));
  }
  return value.toFixed(3).replace(/\.?0+$/, "");
}

function clamp(v: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, v));
}

function BidirectionalGauge({
  label,
  pwm,
}: {
  label: string;
  pwm: number | null;
}) {
  const valid = pwm != null && Number.isFinite(pwm);
  const clamped = valid
    ? clamp(pwm, SERVO_MIN_SCALE, SERVO_MAX_SCALE)
    : NEUTRAL_PWM;
  const delta = valid ? Math.round(pwm - NEUTRAL_PWM) : null;
  const offsetPct =
    ((clamped - NEUTRAL_PWM) / (SERVO_MAX_SCALE - SERVO_MIN_SCALE)) * 100;
  const leftPct = offsetPct >= 0 ? 50 : 50 + offsetPct;
  const widthPct = Math.abs(offsetPct);
  const directionClass =
    delta == null || Math.abs(delta) <= 5
      ? "neutral"
      : delta > 0
        ? "forward"
        : "reverse";

  return (
    <div className="bench-gauge-row">
      <div className="bench-gauge-head">
        <strong>{label}</strong>
        <span className="bench-gauge-reading reading">
          {valid ? `${Math.round(pwm)} µs` : "未更新"}
          {delta != null && (
            <small> ({delta >= 0 ? `+${delta}` : delta} µs)</small>
          )}
        </span>
      </div>
      <div
        className="bench-gauge-track"
        role="progressbar"
        aria-label={label}
        aria-valuemin={SERVO_MIN_SCALE}
        aria-valuemax={SERVO_MAX_SCALE}
        aria-valuenow={valid ? Math.round(pwm) : undefined}
      >
        <div className="bench-gauge-center" />
        {valid && widthPct > 0 && (
          <div
            className={`bench-gauge-fill ${directionClass}`}
            style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
          />
        )}
      </div>
      <div className="bench-gauge-scale reading">
        <span>1000</span>
        <span>1500 参考</span>
        <span>2000</span>
      </div>
    </div>
  );
}

const travelFields = { MIN: "下限", TRIM: "中位", MAX: "上限" } as const;
const standardPwm = { MIN: "1000", TRIM: "1500", MAX: "2000" };
type TravelField = keyof typeof travelFields;
const channels = ["SERVO1", "SERVO3"] as const;

function newForm() {
  return {
    benchConfirmed: false,
    pulseSide: "left" as "left" | "right",
    pwm: "1550",
    seconds: "1.2",
    drafts: {} as Record<string, string>,
    deadband: {
      leftForward: null,
      rightForward: null,
      leftReverse: null,
      rightReverse: null,
    } as DeadbandRecords,
  };
}

export function useBenchSession(s: Snapshot) {
  const [active, setActive] = useState(false);
  const blocked = s.safety.emergency_latched || s.safety.outputs_unknown;
  const identity = `${s.clock_id}/${s.telemetry.generation}/${s.telemetry.system_id}/${s.link}/${blocked}`;
  const [form, setForm] = useState(() => ({ identity, ...newForm() }));
  if (form.identity !== identity) setForm({ identity, ...newForm() });
  function update(patch: Partial<ReturnType<typeof newForm>>) {
    setForm((previous) =>
      previous.identity === identity ? { ...previous, ...patch } : previous,
    );
  }
  return { ...form, update, active, setActive };
}

export type BenchSession = ReturnType<typeof useBenchSession>;

const BENCH_TUNE_SPECS = [
  {
    name: "MOT_STR_THR_MIX",
    label: "转向/油门混控权重",
    min: 0.2,
    max: 1,
    step: 0.01,
  },
  {
    name: "MOT_THR_MAX",
    label: "最大油门上限 (%)",
    min: 5,
    max: 100,
    step: 1,
  },
  {
    name: "WP_PIVOT_ANGLE",
    label: "原地转向触发角 (°)",
    min: 0,
    max: 360,
    step: 1,
  },
  {
    name: "CRUISE_THROTTLE",
    label: "巡航基准油门 (%)",
    min: 0,
    max: 100,
    step: 1,
  },
] as const;

function writeStateText(state: string): string {
  switch (state) {
    case "confirmed":
      return "已回读确认";
    case "rejected":
      return "回读不匹配";
    case "unknown":
      return "超时未确认";
    default:
      return "等待回读";
  }
}

function writeStateClass(state: string): string {
  switch (state) {
    case "confirmed":
      return "succeeded";
    case "rejected":
      return "failed";
    case "unknown":
      return "unknown";
    default:
      return "accepted";
  }
}

export default function BenchTest({
  session,
  s,
  send,
  notify,
  onOpenParams,
}: {
  session: BenchSession;
  s: Snapshot;
  send?: SendIntent;
  notify: Notify;
  onOpenParams?: () => void;
}) {
  const { benchConfirmed, pulseSide, pwm, seconds, drafts, deadband, update } =
    session;
  const [fullRange, setFullRange] = useState(false);
  const allowFullRange = benchConfirmed && fullRange;
  const pulsePwm = Number(pwm);
  const pulseDuration = Number(seconds);
  const [sweepStep, setSweepStep] = useState(10);
  const [sweepMaxDelta, setSweepMaxDelta] = useState("150");
  const [sweepSlot, setSweepSlot] = useState<SweepSlot>("leftForward");
  const [sweepDelta, setSweepDelta] = useState(10);
  const [paramItems, setParamItems] = useState<ParamEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const hasIssuedMotorTestRef = useRef(false);
  const sendRef = useRef(send);
  sendRef.current = send;

  useEffect(() => {
    if (!native || s.params.revision === 0 || s.params.stale) return;
    let active = true;
    void call<ParamEntry[]>("station_params")
      .then((list) => {
        if (active)
          setParamItems(
            list.filter((item) =>
              BENCH_PARAM_NAMES.some((name) => item.name === name),
            ),
          );
      })
      .catch((error) => {
        if (active) notify(String(error), true);
      });
    return () => {
      active = false;
    };
  }, [s.params.revision, s.params.stale, notify]);

  useEffect(() => {
    return () => {
      if (hasIssuedMotorTestRef.current && sendRef.current) {
        void sendRef.current({ type: "stop_motor_test" }).catch(() => {});
      }
    };
  }, []);

  const paramMap = useMemo(() => {
    const map: Record<string, ParamEntry> = {};
    if (
      s.params.stale ||
      (s.params.system_id != null &&
        s.params.system_id !== s.telemetry.system_id)
    )
      return map;
    for (const entry of paramItems) map[entry.name] = entry;
    for (const q of s.params.quick) {
      if (!(q.name in map) || q.updated_ms > map[q.name].updated_ms) {
        map[q.name] = q;
      }
    }
    return map;
  }, [
    paramItems,
    s.params.quick,
    s.params.stale,
    s.params.system_id,
    s.telemetry.system_id,
  ]);

  const symmetry = useMemo(() => analyzeServoSymmetry(paramMap), [paramMap]);
  const deadbandSummary = useMemo(
    () => summarizeDeadband(deadband),
    [deadband],
  );
  const latestParamWrite =
    s.params.pending_write ?? s.params.recent_writes[0] ?? null;
  const writeBusy = Boolean(s.params.pending_write);

  const connected = s.link === "connected";
  const modeVal = field(s, "mode");
  const armedVal = field(s, "armed");
  const autoBlocked = modeVal !== 0 && modeVal !== 4;
  const safetyBlocked = s.safety.emergency_latched || s.safety.outputs_unknown;
  const canConfirm =
    connected && s.telemetry.system_id != null && !safetyBlocked;
  const validDuration = pulseDuration >= 0.5 && pulseDuration <= 5;
  const motorActionReady =
    canConfirm &&
    Boolean(send) &&
    benchConfirmed &&
    !autoBlocked &&
    validDuration &&
    !writeBusy;
  const canWrite =
    canConfirm && Boolean(send) && !busy && !writeBusy && armedVal === 0;
  function edit(name: string, value: string) {
    update({ drafts: { ...drafts, [name]: value } });
  }

  const servo1 = field(s, "servo1_raw");
  const servo3 = field(s, "servo3_raw");
  const servoDiff =
    servo1 != null && servo3 != null ? Math.round(servo1 - servo3) : null;
  const rc1 = field(s, "rc1_raw");
  const rc3 = field(s, "rc3_raw");
  const volt = field(s, "battery_voltage");
  const curr = field(s, "battery_current");
  const yawspeed = field(s, "yawspeed");
  const throttle = field(s, "throttle");

  const activeSlotSpec =
    SWEEP_SLOTS.find((item) => item.key === sweepSlot) ?? SWEEP_SLOTS[0];
  const minPwm = allowFullRange ? FULL_PWM_MIN : SAFE_PWM_MIN;
  const maxPwm = allowFullRange ? FULL_PWM_MAX : SAFE_PWM_MAX;
  const maxDeltaCap = allowFullRange ? 450 : 200;
  const validPwm =
    Number.isInteger(pulsePwm) && pulsePwm >= minPwm && pulsePwm <= maxPwm;
  const sweepLimit = Number(sweepMaxDelta);
  const validLimit =
    Number.isInteger(sweepLimit) &&
    sweepLimit >= sweepStep &&
    sweepLimit <= maxDeltaCap;
  const currentDelta = validLimit
    ? Math.min(sweepDelta, sweepLimit)
    : sweepStep;
  const sweepPwm = NEUTRAL_PWM + activeSlotSpec.dir * currentDelta;

  function renderTravel(channel: (typeof channels)[number]) {
    const min = paramMap[`${channel}_MIN`]?.value;
    const trim = paramMap[`${channel}_TRIM`]?.value;
    const max = paramMap[`${channel}_MAX`]?.value;
    const loaded = min != null && trim != null && max != null;
    const reversed = paramMap[`${channel}_REVERSED`]?.value;
    const fn = paramMap[`${channel}_FUNCTION`]?.value;
    return (
      <div className="bench-channel" key={channel}>
        <div className="bench-subhead">
          <h3>
            {channel === "SERVO1" ? "左桨" : "右桨"} {channel}
          </h3>
          <span className="caption">
            功能 {fn ?? "—"} · 反向{" "}
            {reversed == null ? "—" : reversed ? "是" : "否"}
          </span>
          <button
            type="button"
            disabled={!loaded}
            onClick={() =>
              update({
                drafts: {
                  ...drafts,
                  [`${channel}_MIN`]: standardPwm.MIN,
                  [`${channel}_TRIM`]: standardPwm.TRIM,
                  [`${channel}_MAX`]: standardPwm.MAX,
                },
              })
            }
          >
            填入标准值
          </button>
        </div>
        <div className="bench-travel-row caption">
          <span>参数</span>
          <span>当前 µs</span>
          <span>目标 µs</span>
        </div>
        {(Object.keys(travelFields) as TravelField[]).map((suffix) => {
          const name = `${channel}_${suffix}`;
          const current = paramMap[name]?.value;
          const text = drafts[name] ?? String(current ?? "");
          const target = Number(text);
          const low =
            suffix === "MIN" ? 800 : (suffix === "TRIM" ? min : trim) + 1;
          const high =
            suffix === "MAX" ? 2200 : (suffix === "TRIM" ? max : trim) - 1;
          const valid =
            loaded &&
            Number.isInteger(target) &&
            target >= low &&
            target <= high;
          const changed = loaded && target !== current;
          return (
            <div key={suffix} className="bench-travel-row">
              <label htmlFor={name}>
                {travelFields[suffix]} <code>{suffix}</code>
              </label>
              <span className="reading">{current ?? "—"}</span>
              <input
                type="number"
                aria-label={name}
                id={name}
                disabled={!loaded}
                min={loaded ? low : undefined}
                max={loaded ? high : undefined}
                step={1}
                placeholder={loaded ? "" : "未读取"}
                value={text}
                aria-invalid={loaded && !valid}
                onChange={(e) => edit(name, e.target.value)}
              />
              <button
                type="button"
                aria-label={`写入 ${name}`}
                className={valid && changed ? "primary" : ""}
                disabled={!canWrite || !valid || !changed}
                onClick={() => void writeBenchParam(name, target)}
              >
                写入
              </button>
              {loaded && !valid && (
                <small className="inline-error">
                  请输入 {low} 至 {high} 的整数
                </small>
              )}
            </div>
          );
        })}
      </div>
    );
  }

  const latestMotorFlight = useMemo(
    () =>
      [...s.flight_requests].reverse().find((req) => req.command === 209) ??
      null,
    [s.flight_requests],
  );

  const fcuMessages = useMemo(
    () =>
      s.diagnostics
        .filter((d) => d.kind === "fcu_statustext")
        .slice(-4)
        .reverse(),
    [s.diagnostics],
  );

  async function issueMotorPulse(
    side: "left" | "right",
    pwm: number,
    durationS: number,
  ) {
    if (
      !send ||
      !motorActionReady ||
      !Number.isInteger(pwm) ||
      pwm < minPwm ||
      pwm > maxPwm
    )
      return;
    setBusy(true);
    try {
      hasIssuedMotorTestRef.current = true;
      await send({
        type: "motor_test",
        generation: s.telemetry.generation,
        side,
        pwm,
        duration_s: durationS,
        allow_full_range: allowFullRange,
        confirmed: true,
      });
    } catch (e) {
      notify(String(e), true);
    } finally {
      setBusy(false);
    }
  }

  async function stopAllMotors() {
    if (!send) return;
    try {
      hasIssuedMotorTestRef.current = false;
      await send({ type: "stop_motor_test" });
    } catch (e) {
      notify(String(e), true);
    }
  }

  async function readBenchParams() {
    if (!send) return;
    setBusy(true);
    try {
      await send({ type: "read_params", names: [...BENCH_PARAM_NAMES] });
    } catch (e) {
      notify(String(e), true);
    } finally {
      setBusy(false);
    }
  }

  async function writeBenchParam(name: string, targetValue: number) {
    if (!send || !canWrite || !paramMap[name] || !Number.isFinite(targetValue))
      return;
    const oldText = formatShortParam(paramMap[name].value);
    const newText = formatShortParam(targetValue);
    const prompt = `将无人船 ${s.telemetry.system_id} 的 ${name} 从 ${oldText} 改为 ${newText}？飞控将保存此值，地面站会回读核对。`;
    setBusy(true);
    try {
      await send(
        {
          type: "set_param",
          bench_generation: s.telemetry.generation,
          name,
          value: targetValue,
          confirmed: true,
        },
        prompt,
      );
    } catch (e) {
      notify(String(e), true);
    } finally {
      setBusy(false);
    }
  }

  function recordCurrentThreshold() {
    const nextRecords = { ...deadband, [sweepSlot]: sweepPwm };
    update({ deadband: nextRecords });
    const nextEmpty = SWEEP_SLOTS.find(
      (slot) => slot.key !== sweepSlot && nextRecords[slot.key] == null,
    );
    if (nextEmpty) {
      setSweepSlot(nextEmpty.key);
      setSweepDelta(sweepStep);
    }
  }

  return (
    <div className="bench-test">
      <div className="bench-safety-bar">
        <div className="bench-status-pills">
          <span className={`state ${connected ? "succeeded" : "unknown"}`}>
            {connected ? "飞控已连接" : "未连接飞控"}
          </span>
          <span className="bench-chip">
            模式{" "}
            <strong>
              {modeVal != null
                ? (modes[Math.round(modeVal)] ?? `MODE ${Math.round(modeVal)}`)
                : "未更新"}
            </strong>
          </span>
          <span className="bench-chip">
            状态{" "}
            <strong>
              {armedVal == null ? "未知" : armedVal === 1 ? "已解锁" : "已上锁"}
            </strong>
          </span>
        </div>
        <label className="bench-confirm-box">
          <input
            type="checkbox"
            checked={benchConfirmed}
            disabled={!canConfirm}
            onChange={(e) => {
              update({ benchConfirmed: e.target.checked });
              if (!e.target.checked) {
                setFullRange(false);
                if (hasIssuedMotorTestRef.current) void stopAllMotors();
              }
            }}
          />
          <span>
            我已确认台架安全。周围无人、无异物，空气中仅低油门点动（≤3
            秒），中高油门测试已拆桨或在水中固定。
          </span>
        </label>
        <button
          type="button"
          className="bench-stop-btn"
          disabled={!connected || !send}
          onClick={() => void stopAllMotors()}
        >
          <OctagonAlert size={16} />
          立即停转
        </button>
      </div>

      {(safetyBlocked || autoBlocked || !connected) && (
        <div className="bench-warning" role="alert">
          <AlertTriangle size={16} />
          <span>
            {!connected
              ? "请先在设置页通过数传串口、USB 或 UDP/TCP 连接飞控，连接后即可查看实时 PWM 并执行台架测试。"
              : safetyBlocked
                ? "停止保护尚未解除（emergency_latched 或输出状态待同步），请先解除停止保护后再运行台架脉冲。"
                : "仅 MANUAL 或 HOLD 模式可点动，请先核对飞控模式。"}
          </span>
        </div>
      )}

      <section className="bench-panel">
        <div className="section-heading">
          <div>
            <h2>
              <Gauge size={17} />
              实时推进器与遥控器监视（只读）
            </h2>
            <p className="caption">
              对比左右桨输出和遥控器输入。刻度以 1500 µs 为参考。
            </p>
          </div>
          <span
            className={`state ${
              servoDiff == null
                ? ""
                : Math.abs(servoDiff) >= 10
                  ? "unknown"
                  : "succeeded"
            }`}
          >
            Δ (左 - 右){" "}
            {servoDiff == null
              ? "未更新"
              : `${servoDiff >= 0 ? `+${servoDiff}` : servoDiff} µs`}
          </span>
        </div>

        <div className="bench-gauges">
          <BidirectionalGauge label="左桨 SERVO1" pwm={servo1} />
          <BidirectionalGauge label="右桨 SERVO3" pwm={servo3} />
        </div>

        <div className="bench-telemetry-grid">
          <div>
            <span>RC 转向 (CH1)</span>
            <strong className="reading">
              {rc1 != null ? `${Math.round(rc1)} µs` : "未更新"}
            </strong>
          </div>
          <div>
            <span>RC 油门 (CH3)</span>
            <strong className="reading">
              {rc3 != null ? `${Math.round(rc3)} µs` : "未更新"}
            </strong>
          </div>
          <div>
            <span>电池电压</span>
            <strong className="reading">{number(volt, 2, " V")}</strong>
          </div>
          <div>
            <span>电池电流</span>
            <strong className="reading">{number(curr, 2, " A")}</strong>
          </div>
          <div>
            <span>偏航角速度</span>
            <strong className="reading">
              {yawspeed != null
                ? `${yawspeed >= 0 ? "+" : ""}${yawspeed.toFixed(1)} °/s`
                : "未更新"}
            </strong>
          </div>
          <div>
            <span>当前油门输出</span>
            <strong className="reading">
              {throttle != null ? `${Math.round(throttle)} %` : "未更新"}
            </strong>
          </div>
        </div>
      </section>

      <div className="bench-two-col">
        <section className="bench-panel">
          <div className="section-heading">
            <div>
              <h2>单桨点动</h2>
              <p className="caption">
                点动直接发送 PWM，飞控会尝试解锁。离开本页会请求停转。
              </p>
            </div>
            <label className="checkbox">
              <input
                type="checkbox"
                checked={allowFullRange}
                disabled={!benchConfirmed}
                onChange={(e) => setFullRange(e.target.checked)}
              />
              允许全量程（拆桨/水中）
            </label>
          </div>

          <div
            className="bench-side-toggle"
            role="group"
            aria-label="选择推进器"
          >
            <button
              type="button"
              aria-pressed={pulseSide === "left"}
              className={pulseSide === "left" ? "active" : ""}
              onClick={() => update({ pulseSide: "left" })}
            >
              左桨 SERVO1
            </button>
            <button
              type="button"
              aria-pressed={pulseSide === "right"}
              className={pulseSide === "right" ? "active" : ""}
              onClick={() => update({ pulseSide: "right" })}
            >
              右桨 SERVO3
            </button>
          </div>

          <div className="bench-form-grid">
            <label>
              目标 PWM ({minPwm}~{maxPwm} µs)
              <input
                type="number"
                min={minPwm}
                max={maxPwm}
                step={1}
                value={pwm}
                aria-invalid={!validPwm}
                onChange={(e) => update({ pwm: e.target.value })}
              />
            </label>
            <label>
              脉冲时长 (s, 0.5~5.0)
              <input
                type="number"
                min={0.5}
                max={5.0}
                step={0.1}
                value={seconds}
                aria-invalid={!validDuration}
                onChange={(e) => update({ seconds: e.target.value })}
              />
            </label>
          </div>

          {(!validPwm || !validDuration) && (
            <small className="inline-error">
              {!validPwm
                ? `请输入 ${minPwm} 至 ${maxPwm} 的整数 PWM`
                : "点动时长应为 0.5 至 5 秒"}
            </small>
          )}
          <input
            aria-label="PWM 滑块"
            className="bench-slider"
            type="range"
            min={minPwm}
            max={maxPwm}
            step={1}
            value={clamp(pulsePwm, minPwm, maxPwm)}
            onChange={(e) => update({ pwm: e.target.value })}
          />

          <div className="bench-presets">
            {[1400, 1450, 1520, 1550, 1600].map((preset) => (
              <button
                key={preset}
                type="button"
                className={pulsePwm === preset ? "active" : ""}
                onClick={() => update({ pwm: String(preset) })}
              >
                {preset}
              </button>
            ))}
            <button
              type="button"
              className="primary"
              disabled={!motorActionReady || busy || !validPwm}
              onClick={() =>
                void issueMotorPulse(pulseSide, pulsePwm, pulseDuration)
              }
            >
              <Play size={15} />
              发送脉冲
            </button>
          </div>

          {(latestMotorFlight || fcuMessages.length > 0) && (
            <div className="bench-feedback">
              {latestMotorFlight && (
                <div className="bench-feedback-line">
                  <span>{latestMotorFlight.name}</span>
                  <span
                    className={`state ${
                      latestMotorFlight.state === "accepted"
                        ? "succeeded"
                        : latestMotorFlight.state === "failed"
                          ? "failed"
                          : "accepted"
                    }`}
                  >
                    {stateText[latestMotorFlight.state] ??
                      latestMotorFlight.state}
                    {latestMotorFlight.ack_result != null
                      ? ` · ${mavResultText[latestMotorFlight.ack_result] ?? latestMotorFlight.ack_result}`
                      : ""}
                  </span>
                </div>
              )}
              {fcuMessages.map((msg) => {
                const detail = object(msg.detail);
                return (
                  <p key={msg.index} className="bench-fcu-text">
                    FCU：{String(detail.text ?? "")}
                  </p>
                );
              })}
            </div>
          )}
        </section>

        <section className="bench-panel">
          <div className="section-heading">
            <div>
              <h2>起转死区测试</h2>
              <p className="caption">
                每档点动 {validDuration ? seconds + " 秒" : "时长无效"}
                。观察到起转后，手动标记当前档位。
              </p>
            </div>
            <button
              type="button"
              onClick={() =>
                update({
                  deadband: {
                    leftForward: null,
                    rightForward: null,
                    leftReverse: null,
                    rightReverse: null,
                  },
                })
              }
            >
              清空记录
            </button>
          </div>

          <div className="bench-sweep-slots">
            {SWEEP_SLOTS.map((slot) => {
              const recorded = deadband[slot.key];
              return (
                <button
                  key={slot.key}
                  type="button"
                  className={`bench-slot-btn${sweepSlot === slot.key ? " active" : ""}`}
                  onClick={() => {
                    setSweepSlot(slot.key);
                    setSweepDelta(sweepStep);
                  }}
                >
                  <span>{slot.label}</span>
                  <strong className="reading">
                    {recorded != null ? `${recorded} µs` : "未测"}
                  </strong>
                </button>
              );
            })}
          </div>

          <div className="bench-form-grid three">
            <label>
              步长 (µs)
              <select
                value={sweepStep}
                onChange={(e) => {
                  const next = Number(e.target.value);
                  setSweepStep(next);
                  setSweepDelta(next);
                }}
              >
                <option value={5}>5 µs</option>
                <option value={10}>10 µs</option>
                <option value={20}>20 µs</option>
              </select>
            </label>
            <label>
              最大偏移 ({sweepStep}~{maxDeltaCap} µs)
              <input
                type="number"
                min={sweepStep}
                max={maxDeltaCap}
                step={1}
                value={sweepMaxDelta}
                aria-invalid={!validLimit}
                onChange={(e) => setSweepMaxDelta(e.target.value)}
              />
            </label>
            <label>
              当前档位
              <input
                readOnly
                value={`${sweepPwm} µs (${activeSlotSpec.dir * currentDelta >= 0 ? "+" : ""}${activeSlotSpec.dir * currentDelta})`}
              />
            </label>
          </div>

          <div className="bench-presets">
            <button
              type="button"
              className="primary"
              disabled={!motorActionReady || busy || !validLimit}
              onClick={() =>
                void issueMotorPulse(
                  activeSlotSpec.side,
                  sweepPwm,
                  pulseDuration,
                )
              }
            >
              <Play size={15} />
              发送当前档 ({sweepPwm})
            </button>
            <button
              type="button"
              disabled={
                !motorActionReady ||
                busy ||
                !validLimit ||
                currentDelta + sweepStep > sweepLimit
              }
              onClick={() => {
                const nextDelta = currentDelta + sweepStep;
                setSweepDelta(nextDelta);
                const nextPwm = NEUTRAL_PWM + activeSlotSpec.dir * nextDelta;
                void issueMotorPulse(
                  activeSlotSpec.side,
                  nextPwm,
                  pulseDuration,
                );
              }}
            >
              <StepForward size={15} />
              步进下一档
            </button>
            <button
              type="button"
              disabled={!validLimit}
              onClick={recordCurrentThreshold}
            >
              <CheckCircle2 size={15} />
              标记已起转
            </button>
            <button type="button" onClick={() => setSweepDelta(sweepStep)}>
              <RotateCcw size={15} />
              重置档位
            </button>
          </div>

          <div className={`bench-diagnosis ${deadbandSummary.severity}`}>
            {deadbandSummary.severity === "warn" ? (
              <AlertTriangle size={15} />
            ) : (
              <CheckCircle2 size={15} />
            )}
            <span>{deadbandSummary.diagnosis}</span>
          </div>
        </section>
      </div>

      <section className="bench-panel">
        <div className="section-heading">
          <div>
            <h2>
              <SlidersHorizontal size={17} />
              左右桨行程与动力参数
            </h2>
            <p className="caption">
              先读取台架参数。修改或填入标准值后，逐项写入并核对回读。下限 &lt;
              中位 &lt; 上限。
            </p>
          </div>
          <div className="bench-panel-actions">
            <button
              type="button"
              disabled={!Object.keys(drafts).length}
              onClick={() => update({ drafts: {} })}
            >
              撤销编辑
            </button>
            <button
              type="button"
              disabled={!connected || !send || busy || writeBusy}
              onClick={() => void readBenchParams()}
            >
              <RefreshCw size={15} />
              读取台架参数
            </button>
            {onOpenParams && (
              <button type="button" onClick={onOpenParams}>
                <SlidersHorizontal size={15} />
                全部飞控参数
              </button>
            )}
          </div>
        </div>

        {latestParamWrite && (
          <div className="bench-write-status" aria-live="polite">
            <span
              className={`state ${writeStateClass(latestParamWrite.state)}`}
            >
              {writeStateText(latestParamWrite.state)}
            </span>
            <code>{latestParamWrite.name}</code>
            <span className="reading">
              {latestParamWrite.old_value !== null
                ? formatShortParam(latestParamWrite.old_value)
                : "—"}{" "}
              {"->"} {formatShortParam(latestParamWrite.target_value)}
              {latestParamWrite.actual_value !== null
                ? `（回读 ${formatShortParam(latestParamWrite.actual_value)}）`
                : ""}
            </span>
            <span className="muted">{latestParamWrite.detail}</span>
          </div>
        )}

        {armedVal !== 0 && (
          <p className="bench-warning">飞控上锁后才可写入参数。</p>
        )}
        <div className="bench-two-col">{channels.map(renderTravel)}</div>
        {symmetry.issues.length > 0 ? (
          <div className="bench-diagnosis warn">
            <AlertTriangle size={15} />
            <span>{symmetry.issues.join("，")}。</span>
          </div>
        ) : symmetry.complete ? (
          <div className="bench-diagnosis ok">
            <CheckCircle2 size={15} />
            <span>左右桨的行程、中位和反向设置一致。</span>
          </div>
        ) : (
          <p className="caption">等待读取左右通道参数。</p>
        )}

        <div className="bench-tune-box">
          <div className="bench-subhead">
            <h3>转向与油门</h3>
          </div>
          <div className="bench-tune-grid">
            {BENCH_TUNE_SPECS.map((spec) => {
              const entry = paramMap[spec.name];
              const currentText = entry
                ? formatShortParam(entry.value)
                : "未读取";
              const draftVal = drafts[spec.name] ?? (entry ? currentText : "");
              const parsed = Number(draftVal);
              const validVal =
                draftVal.trim().length > 0 &&
                Number.isFinite(parsed) &&
                parsed >= spec.min &&
                parsed <= spec.max &&
                (spec.step < 1 || Number.isInteger(parsed)) &&
                (spec.name !== "MOT_THR_MAX" ||
                  parsed > (paramMap.MOT_THR_MIN?.value ?? 0));
              return (
                <div key={spec.name} className="bench-tune-row">
                  <div className="bench-tune-meta">
                    <strong>{spec.label}</strong>
                    <small>
                      <code>{spec.name}</code> · 当前 {currentText} · {spec.min}{" "}
                      ~ {spec.max}
                    </small>
                  </div>
                  <div className="bench-tune-ctrl">
                    <input
                      type="number"
                      aria-label={`${spec.name} 快捷值`}
                      min={spec.min}
                      max={spec.max}
                      step={spec.step}
                      value={draftVal}
                      disabled={!entry}
                      aria-invalid={Boolean(entry) && !validVal}
                      onChange={(e) => edit(spec.name, e.target.value)}
                    />
                    <button
                      type="button"
                      disabled={
                        !canWrite ||
                        !entry ||
                        !validVal ||
                        parsed === Number(currentText)
                      }
                      aria-label={`写入 ${spec.name}`}
                      onClick={() => void writeBenchParam(spec.name, parsed)}
                    >
                      写入
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
        <details>
          <summary>查看全部动力与电池读数</summary>
          <div className="bench-extra-params">
            {BENCH_EXTRA_PARAMS.map((name) => {
              const entry = paramMap[name];
              return (
                <div key={name} className="bench-extra-item">
                  <span>{name}</span>
                  <strong className="reading">
                    {entry ? formatShortParam(entry.value) : "未读取"}
                  </strong>
                </div>
              );
            })}
          </div>
        </details>
      </section>
    </div>
  );
}
