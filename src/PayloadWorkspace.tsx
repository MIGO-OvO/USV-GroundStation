import { useEffect, useRef, useState } from "react";
import { Play, Pause, Square, RefreshCw, Activity, RotateCcw } from "lucide-react";
import type {
  MissionKind,
  PumpAxis,
  Snapshot,
  Preferences,
  SendIntent,
} from "./types";
import {
  PUMP_AXES,
  activeTaskRequest,
  commands,
  encodeCalibrationAxesMask,
  field,
  formatCalibrationAxes,
  normalizeCalibrationAxes,
  number,
  time,
} from "./format";
import { useRos } from "./backend";
import SamplingConfiguration, {
  type useSamplingConfig,
} from "./SamplingConfiguration";
import { Empty, Reading, RequestSummary } from "./ui";
import {
  PreflightPipeline,
  PumpDetails,
  SamplingProgress,
  pidMode,
} from "./SamplingStatus";
import "./SamplingStatus.css";

export interface SignalPoint {
  t: number;
  value: number;
}
export function SignalChart({
  data,
  unit,
  label,
}: {
  data: SignalPoint[];
  unit: string;
  label: string;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 700, height: 260 });
  useEffect(() => {
    if (!container.current) return;
    const observer = new ResizeObserver(([entry]) =>
      setSize({
        width: Math.max(240, entry.contentRect.width),
        height: entry.contentRect.height,
      }),
    );
    observer.observe(container.current);
    return () => observer.disconnect();
  }, []);
  return (
    <div className="signal-plot" ref={container}>
      {data.length ? (
        <SignalPlot
          data={data}
          unit={unit}
          label={label}
          width={size.width}
          height={size.height}
        />
      ) : (
        <Empty title={`等待有效${label}数据`}>收到有效测量后显示曲线</Empty>
      )}
    </div>
  );
}

function SignalPlot({
  data,
  unit,
  label,
  width,
  height,
}: {
  data: SignalPoint[];
  unit: string;
  label: string;
  width: number;
  height: number;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const end = data[data.length - 1].t,
    start = end - 120000;
  const visible = data.filter((p) => p.t >= start);
  const min = Math.min(...visible.map((p) => p.value)),
    max = Math.max(...visible.map((p) => p.value));
  const padding = Math.max((max - min) * 0.15, 0.005),
    low = min - padding,
    high = max + padding;
  const plotLeft = 56,
    plotRight = width - 16,
    plotTop = 24,
    plotBottom = height - 42;
  const plotW = Math.max(1, plotRight - plotLeft);
  const plotH = Math.max(1, plotBottom - plotTop);
  let previous = -Infinity;
  const coords = visible.map((p) => {
    const x = plotLeft + ((p.t - start) / 120000) * plotW;
    const y = plotBottom - ((p.value - low) / (high - low)) * plotH;
    const command = p.t - previous > 3000 ? "M" : "L";
    previous = p.t;
    return { x, y, command, point: p };
  });
  const path = coords
    .map((c) => `${c.command}${c.x.toFixed(2)},${c.y.toFixed(2)}`)
    .join(" ");
  const last = coords[coords.length - 1];
  const hovered =
    hoverIdx !== null && hoverIdx < coords.length ? coords[hoverIdx] : null;
  function handleMove(event: React.MouseEvent<SVGSVGElement>) {
    if (!coords.length) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const mx = ((event.clientX - rect.left) / Math.max(1, rect.width)) * width;
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < coords.length; i++) {
      const dist = Math.abs(coords[i].x - mx);
      if (dist < bestDist) {
        bestDist = dist;
        best = i;
      }
    }
    setHoverIdx(bestDist <= 28 ? best : null);
  }
  return (
    <svg
      className="signal-chart"
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={`${label}实时曲线，最近 120 秒，共 ${visible.length} 个观测点`}
      onMouseMove={handleMove}
      onMouseLeave={() => setHoverIdx(null)}
    >
      <title>
        {label} / {unit}，地面站接收时间
      </title>
      {[0, 0.25, 0.5, 0.75, 1].map((ratio) => {
        const yPos = plotTop + ratio * plotH;
        return (
          <g key={ratio}>
            <line
              x1={plotLeft}
              x2={plotRight}
              y1={yPos}
              y2={yPos}
              className={`chart-grid ${ratio > 0 && ratio < 1 ? "chart-grid-dashed" : ""}`}
            />
            <text x={plotLeft - 8} y={yPos + 4} textAnchor="end">
              {(high - ratio * (high - low)).toFixed(3)}
            </text>
          </g>
        );
      })}
      <path d={path} className="chart-line" />
      {last && (
        <circle
          cx={last.x}
          cy={last.y}
          r="3.5"
          className="chart-live-dot"
        />
      )}
      {hovered && (
        <g className="chart-hover">
          <line
            x1={hovered.x}
            x2={hovered.x}
            y1={plotTop}
            y2={plotBottom}
            className="chart-crosshair"
          />
          <circle cx={hovered.x} cy={hovered.y} r="4.5" className="chart-live-dot" />
          <text
            x={hovered.x > plotLeft + plotW * 0.65 ? hovered.x - 10 : hovered.x + 10}
            y={Math.max(plotTop + 14, hovered.y - 8)}
            textAnchor={hovered.x > plotLeft + plotW * 0.65 ? "end" : "start"}
            className="chart-tooltip-text"
          >
            {hovered.point.value.toFixed(4)} {unit} ({((hovered.point.t - end) / 1000).toFixed(1)} s)
          </text>
        </g>
      )}
      <text x={plotLeft} y={height - 20}>
        −120 s
      </text>
      <text x={(plotLeft + plotRight) / 2} y={height - 20} textAnchor="middle">
        −60 s
      </text>
      <text x={plotRight} y={height - 20} textAnchor="end">
        最新接收
      </text>
      <text x={plotLeft} y={height - 4} className="chart-meta-text">
        最低 {min.toFixed(4)} · 最高 {max.toFixed(4)} {unit}
      </text>
      <text x={plotRight} y={height - 4} textAnchor="end" className="chart-meta-text">
        {visible.length} 点
      </text>
    </svg>
  );
}

export function PayloadControls({
  s,
  send,
  compact = false,
  missionKind,
  modeTab: controlledModeTab,
  onModeTabChange,
  calibrationAxes: rawCalibrationAxes,
  onCalibrationAxesChange,
  labSimActive = false,
}: {
  s: Snapshot;
  send: SendIntent;
  compact?: boolean;
  missionKind?: MissionKind;
  modeTab?: "survey" | "point";
  onModeTabChange?: (tab: "survey" | "point") => void;
  calibrationAxes?: readonly PumpAxis[];
  onCalibrationAxesChange?: (axes: PumpAxis[]) => void;
  labSimActive?: boolean;
}) {
  const calibrationAxes = normalizeCalibrationAxes(rawCalibrationAxes);
  const calibrationMask = encodeCalibrationAxesMask(calibrationAxes);
  const skippedAxes = PUMP_AXES.filter((a) => !calibrationAxes.includes(a));
  const stat = s.payload_online ? field(s, "USV_STAT") : null;
  const spectroActive = s.payload_online && field(s, "USV_VLD") === 1;
  const activeReq = activeTaskRequest(s);
  const surveyRunning =
    stat === 14 || (stat === 8 && activeReq?.command === 31015);
  const pointRunning =
    stat !== null &&
    ([1, 2, 11].includes(stat) ||
      (stat === 8 && activeReq?.command !== 31015));
  const surveyFocused =
    surveyRunning || (!pointRunning && missionKind === "underway_survey");
  const [uncontrolledModeTab, setUncontrolledModeTab] = useState<
    "survey" | "point"
  >(() => (surveyFocused ? "survey" : "point"));
  const modeTab = controlledModeTab ?? uncontrolledModeTab;
  const setModeTab = onModeTabChange ?? setUncontrolledModeTab;

  useEffect(() => {
    if (controlledModeTab !== undefined) return;
    if (surveyRunning) {
      setUncontrolledModeTab("survey");
    } else if (pointRunning) {
      setUncontrolledModeTab("point");
    } else if (missionKind === "underway_survey") {
      setUncontrolledModeTab("survey");
    } else if (missionKind === "waypoint_sampling") {
      setUncontrolledModeTab("point");
    }
  }, [controlledModeTab, surveyRunning, pointRunning, missionKind]);

  function actionConfirmation(c: number, param2 = 0) {
    if (c === 31015 && param2 === 1) {
      return `对无人船 ${s.telemetry.system_id} 启动实验室预准备测试（31015）。仅在原地依次执行分光、归零、补偿、油相分离、进样、基线校验等载荷预准备流程，绝不联动飞控设 HOME、切 AUTO 或解锁推进；完成后可点击“停止走航”结束测试。`;
    }
    if (c === 31015) {
      return `对无人船 ${s.telemetry.system_id} 启动连续走航采样（31015）。将先在原地完成预准备（必要时自动启动分光并以稳定 10 秒信号设基线），完成后自动把当前位置设为 HOME 并切 AUTO 起航；任务完成并完成原地收尾后自动 RTL 返航。`;
    }
    if (c === 31014) {
      return `对无人船 ${s.telemetry.system_id} 执行归零校准（参与轴：${formatCalibrationAxes(calibrationAxes)}）。`;
    }
    if (c === 31010) {
      return `对无人船 ${s.telemetry.system_id} 执行${commands[c]}。`;
    }
    return undefined;
  }

  function toggleCalibrationAxis(axis: PumpAxis) {
    if (!onCalibrationAxesChange) return;
    const selected = calibrationAxes.includes(axis);
    if (selected && calibrationAxes.length <= 1) return;
    const next = selected
      ? calibrationAxes.filter((item) => item !== axis)
      : normalizeCalibrationAxes([...calibrationAxes, axis]);
    onCalibrationAxesChange(next);
  }

  function renderActionButton(
    c: number,
    options?: {
      className?: string;
      icon?: "play" | "pause" | "square" | "calibrate";
      label?: string;
      param1?: number;
      param2?: number;
      extraDisabled?: boolean;
      disabledTitle?: string;
    },
  ) {
    const action = s.actions.find((a) => a.command === c);
    const stop = [31011, 31016, 31019].includes(c);
    const iconType =
      options?.icon ?? (stop ? "square" : c === 31012 ? "pause" : "play");
    const buttonLabel = options?.label ?? commands[c];
    const param1 = options?.param1 ?? (c === 31014 ? calibrationMask : 0);
    const param2 = options?.param2 ?? 0;
    const disabled = !action?.allowed || Boolean(options?.extraDisabled);
    return (
      <button
        key={`${c}-${param2}-${buttonLabel}`}
        type="button"
        disabled={disabled}
        title={
          (options?.extraDisabled && options?.disabledTitle) ||
          action?.reason ||
          buttonLabel
        }
        className={options?.className ?? (stop ? "danger-outline" : "")}
        onClick={() =>
          void send(
            {
              type: "payload",
              command: c,
              param1,
              param2,
              confirmed: true,
            },
            actionConfirmation(c, param2),
          )
        }
      >
        {iconType === "square" ? (
          <Square size={14} aria-hidden="true" />
        ) : iconType === "pause" ? (
          <Pause size={14} aria-hidden="true" />
        ) : iconType === "calibrate" ? (
          <RotateCcw size={14} aria-hidden="true" />
        ) : (
          <Play size={14} aria-hidden="true" />
        )}
        <span>{buttonLabel}</span>
      </button>
    );
  }

  function renderSpectroToggle(onLabel: string, offLabel: string) {
    const c = spectroActive ? 31019 : 31018;
    const action = s.actions.find((a) => a.command === c);
    return (
      <button
        type="button"
        aria-pressed={spectroActive}
        disabled={!action?.allowed}
        title={action?.reason || commands[c]}
        className={`spectro-toggle ${spectroActive ? "active" : ""}`}
        onClick={() =>
          void send({
            type: "payload",
            command: c,
            param1: 0,
            param2: 0,
            confirmed: true,
          })
        }
      >
        <span
          className={`status-dot ${spectroActive ? "online" : ""}`}
          aria-hidden="true"
        />
        <span>{spectroActive ? onLabel : offLabel}</span>
      </button>
    );
  }

  if (compact) {
    return (
      <div className="payload-controls payload-controls-compact">
        <div className="payload-action-grid">
          {renderSpectroToggle("分光：开", "分光：关")}
          {renderActionButton(31017, { label: "设基线" })}
        </div>
        {modeTab === "survey" ? (
          surveyRunning ? (
            renderActionButton(31016, { className: "stop-soft payload-cta" })
          ) : (
            <div className="payload-primary-split">
              {renderActionButton(31014, {
                className: "payload-prep-btn",
                icon: "calibrate",
                label: "泵组归零",
              })}
              {renderActionButton(31015, { className: "primary payload-cta" })}
            </div>
          )
        ) : pointRunning ? (
          stat === 11 ? (
            renderActionButton(31013, { className: "primary payload-cta" })
          ) : (
            renderActionButton(31012, { className: "stop-soft payload-cta" })
          )
        ) : (
          <div className="payload-primary-split">
            {renderActionButton(31014, {
              className: "payload-prep-btn",
              icon: "calibrate",
              label: "泵组归零",
            })}
            {renderActionButton(31010, { className: "primary payload-cta" })}
          </div>
        )}
        {renderActionButton(31011, {
          className: "danger-outline payload-full-btn",
          label: "载荷全停",
        })}
      </div>
    );
  }

  return (
    <div className="payload-controls payload-controls-structured">
      <section className="payload-section" aria-label="分光与预准备">
        <div className="control-group-head">
          <h3>分光与预准备</h3>
          {stat === 4 ? (
            <span className="control-live-badge">归零中</span>
          ) : spectroActive ? (
            <span className="control-live-badge">采集中</span>
          ) : null}
        </div>
        <div className="payload-action-grid">
          {renderSpectroToggle("分光采集：开", "分光采集：关")}
          {renderActionButton(31017, { className: "" })}
        </div>
        {onCalibrationAxesChange && (
          <div className="calibration-axis-row">
            <div
              className="calibration-axis-chips"
              role="group"
              aria-label="归零参与轴"
            >
              {PUMP_AXES.map((axis) => {
                const selected = calibrationAxes.includes(axis);
                return (
                  <button
                    key={axis}
                    type="button"
                    aria-pressed={selected}
                    className={`axis-chip ${selected ? "selected" : ""}`}
                    disabled={selected && calibrationAxes.length <= 1}
                    onClick={() => toggleCalibrationAxis(axis)}
                  >
                    {axis} 轴
                  </button>
                );
              })}
            </div>
            <span className="caption">
              参与归零：{formatCalibrationAxes(calibrationAxes)}
              {skippedAxes.length
                ? `（已跳过 ${skippedAxes.join("、")}）`
                : ""}
            </span>
          </div>
        )}
        {renderActionButton(31014, {
          className: "payload-full-btn",
          icon: "calibrate",
        })}
      </section>

      <section className="payload-section" aria-label="采样作业">
        <div className="control-group-head payload-mode-head">
          <h3>采样作业</h3>
          <div
            className="segmented payload-mode-tabs"
            role="tablist"
            aria-label="采样作业模式"
          >
            <button
              type="button"
              role="tab"
              aria-selected={modeTab === "survey"}
              className={modeTab === "survey" ? "active" : ""}
              onClick={() => setModeTab("survey")}
            >
              连续走航
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={modeTab === "point"}
              className={modeTab === "point" ? "active" : ""}
              onClick={() => setModeTab("point")}
            >
              定点单采
            </button>
          </div>
        </div>

        {modeTab === "survey" ? (
          <div
            className="payload-mode-body"
            role="tabpanel"
            aria-label="连续走航作业"
          >
            {pointRunning && (
              <p className="payload-mode-notice" role="status">
                当前正在执行点采样，请先停止后再启动走航。
              </p>
            )}
            {renderActionButton(31015, {
              className: surveyRunning
                ? "payload-cta"
                : "primary payload-cta",
            })}
            {renderActionButton(31015, {
              className: "payload-full-btn",
              label: "仅测预准备（实验室）",
              param2: 1,
              extraDisabled: labSimActive,
              disabledTitle:
                "当前处于模拟数据源（lab_mode = simulated），请先关闭模拟模式后再测试真机预准备",
            })}
            {renderActionButton(31016, {
              className: "stop-soft payload-full-btn",
            })}
          </div>
        ) : (
          <div
            className="payload-mode-body"
            role="tabpanel"
            aria-label="定点单采作业"
          >
            {surveyRunning && (
              <p className="payload-mode-notice" role="status">
                当前正在执行连续走航，请先停止走航后再发起点采样。
              </p>
            )}
            {renderActionButton(31010, { className: "primary payload-cta" })}
            <div className="payload-action-grid">
              {renderActionButton(31012, { className: "" })}
              {renderActionButton(31013, { className: "" })}
            </div>
          </div>
        )}
      </section>

      <section
        className="payload-section payload-safety-section"
        aria-label="紧急停止"
      >
        <div className="control-group-head">
          <h3>紧急停止</h3>
        </div>
        {renderActionButton(31011, {
          className: "danger-outline payload-full-btn",
        })}
      </section>
    </div>
  );
}

export default function PayloadWorkspace({
  s,
  preferences,
  send,
  samplingConfig,
  series,
  onRequest,
  missionKind,
  onCalibrationAxesChange,
  labSimActive = false,
}: {
  s: Snapshot;
  preferences: Preferences;
  send: SendIntent;
  samplingConfig: ReturnType<typeof useSamplingConfig>;
  series: { voltage: SignalPoint[]; absorbance: SignalPoint[] };
  onRequest: (id: string) => void;
  missionKind?: MissionKind;
  onCalibrationAxesChange?: (axes: PumpAxis[]) => void;
  labSimActive?: boolean;
}) {
  const [signal, setSignal] = useState<"voltage" | "absorbance">("voltage");
  const health = useRos(
    preferences.rosUrl,
    "/api/diagnostics/system",
    true,
    3000,
  );
  const pumps = useRos(preferences.rosUrl, "/api/manual/status", true, 1500);
  return (
    <section className="workspace sampling">
      <header className="workspace-heading sampling-heading">
        <SamplingProgress s={s} />
        <button
          type="button"
          className={`connection-indicator ${s.payload_online ? "online" : ""}`}
          disabled={s.link !== "connected"}
          onClick={() => void send({ type: "refresh_payload" })}
          title="通过飞控重新读取 Jetson 载荷状态"
        >
          <span />
          {s.payload_online ? "载荷在线" : "载荷离线"}
          <RefreshCw size={14} />
          重读状态
        </button>
      </header>
      <div className="sampling-scroll">
        <PreflightPipeline s={s} />
        <div className="sampling-top">
          <section className="sampling-instruments">
            <div className="instrument-row">
              <div>
                <span>分光电压</span>
                <strong>
                  <Reading s={s} name="USV_VOLT" digits={4} unit=" V" />
                </strong>
              </div>
              <div>
                <span>吸光度</span>
                <strong>
                  <Reading s={s} name="USV_ABS" digits={4} unit=" AU" />
                </strong>
              </div>
              <div>
                <span>采样启动次数</span>
                <strong>
                  <Reading s={s} name="USV_SCNT" digits={0} />
                </strong>
              </div>
            </div>
            <div className="section-heading signal-toolbar">
              <h2>
                <Activity size={17} />
                实时信号
              </h2>
              <div className="signal-toolbar-right">
                <div className="quick-jump-pills" aria-label="快捷跳转">
                  <button
                    type="button"
                    className="jump-pill"
                    onClick={() =>
                      document
                        .getElementById("sampling-pumps")
                        ?.scrollIntoView({ behavior: "smooth" })
                    }
                  >
                    泵组反馈 ↓
                  </button>
                  <button
                    type="button"
                    className="jump-pill"
                    onClick={() =>
                      document
                        .getElementById("sampling-config")
                        ?.scrollIntoView({ behavior: "smooth" })
                    }
                  >
                    采样配置 ↓
                  </button>
                </div>
                <div className="segmented">
                  <button
                    className={signal === "voltage" ? "active" : ""}
                    onClick={() => setSignal("voltage")}
                  >
                    电压
                  </button>
                  <button
                    className={signal === "absorbance" ? "active" : ""}
                    onClick={() => setSignal("absorbance")}
                  >
                    吸光度
                  </button>
                </div>
              </div>
            </div>
            <SignalChart
              data={series[signal]}
              unit={signal === "voltage" ? "V" : "AU"}
              label={signal === "voltage" ? "电压" : "吸光度"}
            />
          </section>
          <aside className="sampling-actions">
            <h2>载荷操作</h2>
            <PayloadControls
              s={s}
              send={send}
              missionKind={missionKind}
              calibrationAxes={preferences.calibrationAxes}
              onCalibrationAxesChange={onCalibrationAxesChange}
              labSimActive={labSimActive}
            />
            <div className="latest-command">
              <h3>最近请求</h3>
              <RequestSummary record={s.requests.at(-1)} onOpen={onRequest} />
            </div>
          </aside>
        </div>
        <section id="sampling-pumps" className="pump-section">
          <div className="section-heading">
            <h2>泵组反馈</h2>
            <span className="caption">相对 Web 保存的校准零点</span>
          </div>
          <div className="pump-readings">
            {["X", "Y", "Z", "A"].map((axis) => {
              const value = field(s, `PUMP_${axis}`);
              return (
                <div key={axis}>
                  <span>泵 {axis}</span>
                  <strong>
                    {value !== null && value < 0
                      ? "未校准"
                      : number(value, 1, "°")}
                  </strong>
                </div>
              );
            })}
            <div>
              <span>PID 模式 / 误差</span>
              <strong>
                {pidMode(s)} / {number(field(s, "USV_PERR"), 2, "°")}
              </strong>
            </div>
          </div>
          <PumpDetails
            s={s}
            health={health.data}
            manual={pumps.data}
            healthError={health.error}
            manualError={pumps.error}
          />
        </section>
        <SamplingConfiguration config={samplingConfig} />
        <div className="health-strip">
          <span>
            Jetson <Reading s={s} name="USV_JTMP" unit=" °C" />
          </span>
          <span>
            ESP32 <Reading s={s} name="USV_ETMP" unit=" °C" />
          </span>
          <span>
            CPU <Reading s={s} name="USV_JCPU" digits={0} unit=" %" />
          </span>
          <span>
            内存 <Reading s={s} name="USV_JMEM" digits={0} unit=" %" />
          </span>
          <span>
            最后请求{" "}
            {s.requests.at(-1)
              ? time(s.requests.at(-1)!.created_unix_ms)
              : "尚无"}
          </span>
        </div>
      </div>
    </section>
  );
}
