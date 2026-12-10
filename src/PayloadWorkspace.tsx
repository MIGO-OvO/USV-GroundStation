import { useEffect, useRef, useState } from "react";
import { Play, Pause, Square, RefreshCw, Activity, RotateCcw } from "lucide-react";
import type { MissionKind, Snapshot, Preferences, SendIntent } from "./types";
import { field, number, commands, time } from "./format";
import { useRos } from "./backend";
import SamplingConfiguration, {
  type useSamplingConfig,
} from "./SamplingConfiguration";
import { Empty, Reading, RequestSummary } from "./ui";
import { SamplingProgress, PumpDetails, pidMode } from "./SamplingStatus";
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
}: {
  s: Snapshot;
  send: SendIntent;
  compact?: boolean;
  missionKind?: MissionKind;
}) {
  const stat = s.payload_online ? field(s, "USV_STAT") : null;
  const spectroActive = s.payload_online && field(s, "USV_VLD") === 1;
  const pointRunning = stat !== null && [1, 2, 8, 11].includes(stat);
  const surveyRunning = stat === 14;
  const surveyFocused =
    surveyRunning || (!pointRunning && missionKind === "underway_survey");
  const [modeTab, setModeTab] = useState<"survey" | "point">(() =>
    surveyFocused ? "survey" : "point",
  );

  useEffect(() => {
    if (surveyRunning) {
      setModeTab("survey");
    } else if (pointRunning) {
      setModeTab("point");
    } else if (missionKind === "underway_survey") {
      setModeTab("survey");
    } else if (missionKind === "waypoint_sampling") {
      setModeTab("point");
    }
  }, [surveyRunning, pointRunning, missionKind]);

  function renderActionButton(
    c: number,
    options?: {
      className?: string;
      icon?: "play" | "pause" | "square" | "calibrate";
    },
  ) {
    const action = s.actions.find((a) => a.command === c);
    const stop = [31011, 31016, 31019].includes(c);
    const iconType =
      options?.icon ?? (stop ? "square" : c === 31012 ? "pause" : "play");
    const confirmationText =
      c === 31015
        ? `对无人船 ${s.telemetry.system_id} 启动连续走航采样（31015）。推荐先在原地启动走航并等待准备完成，再切 AUTO 起航；结束时将原地停船并完成当前循环与油相推送。`
        : [31010, 31014].includes(c)
          ? `对无人船 ${s.telemetry.system_id} 执行${commands[c]}。`
          : undefined;
    return (
      <button
        key={c}
        type="button"
        disabled={!action?.allowed}
        title={action?.reason || commands[c]}
        className={options?.className ?? (stop ? "danger-outline" : "")}
        onClick={() =>
          void send(
            {
              type: "payload",
              command: c,
              param1: 0,
              param2: 0,
              confirmed: true,
            },
            confirmationText,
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
        <span>{commands[c]}</span>
      </button>
    );
  }

  if (compact) {
    const compactGroups = surveyFocused
      ? [
          [31018, 31017, 31015],
          [31016, 31011, 31019],
        ]
      : [
          [31018, 31017, 31010],
          [31015, 31016],
          [31011, 31019],
        ];
    return (
      <div className="payload-controls">
        {compactGroups.map((group, i) => (
          <div className="control-group" key={i}>
            <div className="button-row wrap">
              {group.map((c) => {
                const stop = [31011, 31016, 31019].includes(c);
                const primaryStart =
                  c === 31010 || (c === 31015 && surveyFocused);
                return renderActionButton(c, {
                  className: stop
                    ? "danger-outline"
                    : primaryStart
                      ? "primary"
                      : "",
                });
              })}
            </div>
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="payload-controls payload-controls-structured">
      <section className="payload-section" aria-label="分光准备">
        <div className="control-group-head">
          <h3>分光准备</h3>
          {spectroActive && <span className="control-live-badge">采集中</span>}
        </div>
        <div className="payload-action-grid">
          {renderActionButton(31018, { className: "" })}
          {renderActionButton(31017, { className: "" })}
        </div>
        {renderActionButton(31019, {
          className: "danger-outline payload-full-btn",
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
            <p className="payload-mode-desc">
              推荐先原地启动走航完成预准备再切 AUTO；停止走航将原地切 LOITER、完成当前循环并仅运行油相泵推送尾部液滴，急停请按停止采样及输出。
            </p>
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
            {renderActionButton(31016, {
              className: "danger-outline payload-full-btn",
            })}
          </div>
        ) : (
          <div
            className="payload-mode-body"
            role="tabpanel"
            aria-label="定点单采作业"
          >
            <p className="payload-mode-desc">
              单点完整进样与检测流程，支持运行中暂停与恢复。
            </p>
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
        aria-label="安全与维护"
      >
        <div className="control-group-head">
          <h3>安全与维护</h3>
          {stat === 4 && <span className="control-live-badge">校准中</span>}
        </div>
        {renderActionButton(31011, {
          className: "danger-outline payload-full-btn",
        })}
        <div className="payload-maintenance-row">
          <span className="muted">设备维护</span>
          {renderActionButton(31014, {
            className: "payload-maintenance-btn",
            icon: "calibrate",
          })}
        </div>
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
}: {
  s: Snapshot;
  preferences: Preferences;
  send: SendIntent;
  samplingConfig: ReturnType<typeof useSamplingConfig>;
  series: { voltage: SignalPoint[]; absorbance: SignalPoint[] };
  onRequest: (id: string) => void;
  missionKind?: MissionKind;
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
            <PayloadControls s={s} send={send} missionKind={missionKind} />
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
