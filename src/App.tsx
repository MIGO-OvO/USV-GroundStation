import { useCallback, useEffect, useRef, useState } from "react";
import { version } from "../package.json";
import {
  Compass,
  Navigation,
  Route,
  FlaskConical,
  Radio,
  Settings2,
  Moon,
  Sun,
  Unplug,
  OctagonAlert,
  ArrowRight,
  Battery,
  Check,
  Circle,
  Satellite,
  X,
  ShieldCheck,
  Waves,
  AlertTriangle,
} from "lucide-react";
import type {
  Snapshot,
  Preferences,
  MissionDraft,
  Intent,
  SendIntent,
  PumpAxis,
} from "./types";
import { useStation, native, android, object, call } from "./backend";
import { useSamplingConfig } from "./SamplingConfiguration";
import {
  SPEED_RATIO_PRESETS,
  activeTaskRequest,
  surveyFinish,
  effectiveMissionKind,
  encodeCalibrationAxesMask,
  field,
  formatCalibrationAxes,
  missionKindLabel,
  modes,
  normalizeCalibrationAxes,
  preflightPhaseNames,
  requestFeedback,
  statuses,
  number,
  ratioFromSpeed,
  resolveReferenceSpeedMps,
  speedFromRatio,
  stateText,
  parseMission,
} from "./format";
import { Confirm, Evidence, Metric, Reading } from "./ui";
import MapView from "./MapView";
import Planner from "./Planner";
import PayloadWorkspace, {
  PayloadControls,
  surveyConfirmation,
  type SignalPoint,
} from "./PayloadWorkspace";
import Diagnostics from "./Diagnostics";
import { useBenchSession } from "./BenchTest";
import Settings from "./Settings";
import WindowControls from "./WindowControls";
import { prepareRecording, recordingKind } from "./recording";

type Workspace =
  | "cockpit"
  | "planner"
  | "sampling"
  | "diagnostics"
  | "settings";
const defaults: Preferences = {
  rosUrl: "http://10.42.0.1:5000",
  mapStyle: "gsatellite",
  mapSource: "google",
  offline: false,
  theme: "light",
  mapEnabled: true,
  calibrationAxes: ["X", "Y", "Z", "A"],
};
function loadPreferences(): Preferences {
  try {
    const saved = JSON.parse(localStorage.getItem("usv.preferences") ?? "{}");
    return {
      ...defaults,
      ...saved,
      calibrationAxes: normalizeCalibrationAxes(saved.calibrationAxes),
      ...(saved.rosUrl === "http://127.0.0.1:5000"
        ? { rosUrl: defaults.rosUrl }
        : {}),
      ...(saved.mapSource
        ? {}
        : { mapSource: "google", mapEnabled: true, mapStyle: "gsatellite" }),
    };
  } catch {
    return defaults;
  }
}
function loadDraft(): MissionDraft {
  try {
    return parseMission(
      localStorage.getItem("usv.mission") ?? '{"version":1,"waypoints":[]}',
    );
  } catch {
    return { version: 1, waypoints: [] };
  }
}

function useSignals(s: Snapshot) {
  const [series, setSeries] = useState<{
    voltage: SignalPoint[];
    absorbance: SignalPoint[];
  }>({ voltage: [], absorbance: [] });
  const seen = useRef({ voltage: "", absorbance: "" });
  useEffect(() => {
    setSeries({ voltage: [], absorbance: [] });
    seen.current = { voltage: "", absorbance: "" };
  }, [s.clock_id, s.telemetry.generation, s.telemetry.system_id]);
  useEffect(() => {
    if (!s.payload_online || field(s, "USV_VLD") !== 1) return;
    for (const [key, name] of [
      ["voltage", "USV_VOLT"],
      ["absorbance", "USV_ABS"],
    ] as const) {
      if (key === "absorbance" && field(s, "USV_BSET") !== 1) continue;
      const value = field(s, name),
        f = s.telemetry.fields[name];
      const identity = `${s.clock_id}/${s.telemetry.generation}/${field(s, "USV_PKT") ?? f?.sequence}`;
      if (f && value !== null && seen.current[key] !== identity) {
        seen.current[key] = identity;
        setSeries((old) => ({
          ...old,
          [key]: [
            ...old[key].filter((p) => p.t >= f.received_ms - 120000),
            { t: f.received_ms, value },
          ].slice(-1200),
        }));
      }
    }
  }, [s]);
  return series;
}

function Cockpit({
  s,
  preferences,
  draft,
  send,
  onRequest,
  onPlan,
  onOpenDataCenter,
  onLocationError,
  onCalibrationAxesChange,
}: {
  s: Snapshot;
  preferences: Preferences;
  draft: MissionDraft;
  send: SendIntent;
  onRequest: (id: string) => void;
  onPlan: () => void;
  onOpenDataCenter: () => void;
  onLocationError: (error: string | null) => void;
  onCalibrationAxesChange?: (axes: PumpAxis[]) => void;
}) {
  const [dismissedSurveyId, setDismissedSurveyId] = useState<string | null>(
    null,
  );
  const [dismissedAlertKey, setDismissedAlertKey] = useState<string | null>(
    null,
  );
  const armed = field(s, "armed"),
    mode = field(s, "mode"),
    status = field(s, "USV_STAT"),
    fix = field(s, "gps_fix"),
    battPct = field(s, "battery_percent");
  const latest = s.flight_requests.at(-1);
  const activeDraft = s.mission.draft ?? draft;
  const activeKind = effectiveMissionKind(activeDraft);
  const missionName =
    s.mission.draft?.name || draft.name || "未命名任务";
  const wpSpeed = s.params.quick.find((p) => p.name === "WP_SPEED")?.value;
  const cruiseSpeed = s.params.quick.find((p) => p.name === "CRUISE_SPEED")?.value;
  const referenceSpeed = resolveReferenceSpeedMps(wpSpeed, cruiseSpeed);
  const missionSpeedMps = activeDraft.speed_mps ?? null;
  const [liveSpeedMps, setLiveSpeedMps] = useState<number>(
    () => missionSpeedMps ?? speedFromRatio(50, referenceSpeed),
  );
  useEffect(() => {
    if (missionSpeedMps !== null) {
      setLiveSpeedMps(missionSpeedMps);
    }
  }, [missionSpeedMps]);
  const inAutoSurvey = mode === 10 && s.payload_online && status === 14;
  const spectroReady =
    s.payload_online &&
    field(s, "USV_ADS") === 3 &&
    field(s, "USV_VLD") === 1;
  const baselineReady = s.payload_online && field(s, "USV_BSET") === 1;
  const gpsReady = fix !== null && fix >= 3;
  const activeTaskReq = activeTaskRequest(s);
  const surveyRunning =
    s.payload_online &&
    (status === 14 || (status === 8 && activeTaskReq?.command === 31015));
  const pointRunning =
    s.payload_online &&
    status !== null &&
    ([1, 2, 11].includes(status) ||
      (status === 8 && activeTaskReq?.command !== 31015));
  const [payloadMode, setPayloadMode] = useState<"survey" | "point">(() =>
    surveyRunning || (!pointRunning && activeKind === "underway_survey")
      ? "survey"
      : "point",
  );
  useEffect(() => {
    if (surveyRunning) {
      setPayloadMode("survey");
    } else if (pointRunning) {
      setPayloadMode("point");
    } else if (activeKind === "underway_survey") {
      setPayloadMode("survey");
    } else if (activeKind === "waypoint_sampling") {
      setPayloadMode("point");
    }
  }, [surveyRunning, pointRunning, activeKind]);
  const latestSurvey = [...s.requests]
    .reverse()
    .find((r) => r.command === 31015);
  const surveyTrulyReady =
    status === 14 &&
    !s.underway_autostart?.preflight_skipped &&
    (!latestSurvey ||
      !latestSurvey.receipt ||
      Boolean(latestSurvey.event?.attempt_id?.trim()));
  const finish = surveyFinish(s);
  const showSurveyDone =
    latestSurvey && latestSurvey.generation === s.telemetry.generation && latestSurvey.clock_id === s.clock_id &&
    activeKind === "underway_survey" &&
    latestSurvey.retired &&
    latestSurvey.state === "succeeded" &&
    dismissedSurveyId !== latestSurvey.id &&
    (latestSurvey.event?.reason === "mission_complete" ||
      latestSurvey.event?.reason === "survey_completed");
  const startSpectroAllowed = s.actions.find((a) => a.command === 31018)?.allowed;
  const setBaselineAllowed = s.actions.find((a) => a.command === 31017)?.allowed;
  const startSurveyAction = s.actions.find((a) => a.command === 31015);
  const calibrateAction = s.actions.find((a) => a.command === 31014);
  const preflightPhase =
    status === 8 ? activeTaskReq?.event?.preflight_phase : undefined;
  const preflightLabel = preflightPhase
    ? `预准备 · ${preflightPhaseNames[preflightPhase] ?? preflightPhase}`
    : "预准备中";
  const returnHome = () => void send(
    { type: "mode", mode: 11, confirmed: true },
    `无人船 ${s.telemetry.system_id} 将按飞控 RTL 设置驶向 HOME 或集结点。请确认返航航路畅通。`,
  );
  const rtlPending = latest?.desired_field === "mode" && latest.desired_value === 11 && ["created", "sent"].includes(latest.state);
  const pointDone = mode === 10 && activeKind === "waypoint_sampling" && s.mission.verified &&
    s.telemetry.fields.mission_complete?.value === 1;
  const rtlDistance = field(s, "rtl_distance");
  const arrived = mode === 11 && s.telemetry.fields.rtl_arrived?.value === 1;
  const returning = mode === 11 || rtlPending;
  const allowRtl = s.navigation.rtl && !returning && !finish;
  const needsPayloadChecklist =
    s.link === "connected" &&
    (activeKind === "underway_survey" || activeKind === "waypoint_sampling") &&
    !finish && !pointDone && !returning && !showSurveyDone &&
    (!s.mission.verified ||
      !gpsReady ||
      !spectroReady ||
      !baselineReady ||
      (activeKind === "underway_survey" && !surveyTrulyReady));
  const latestPayloadReq = s.requests.at(-1);
  const abnormalReq =
    latestPayloadReq &&
    ["failed", "unknown", "cancelled"].includes(latestPayloadReq.state)
      ? latestPayloadReq
      : null;
  const underwayWaitingGps = s.underway_autostart?.stage === "waiting_gps";
  const abnormalFlight =
    latest && ["failed", "unknown"].includes(latest.state) ? latest : null;
  const cockpitAlert = underwayWaitingGps
    ? {
        key: "underway:waiting_gps",
        text:
          s.underway_autostart?.detail ||
          "预准备已完成，GPS 无效，已暂停切 AUTO；请等待 GPS 定位就绪",
        requestId: s.underway_autostart?.request_id ?? null,
        tone: "warn" as const,
      }
    : abnormalReq
      ? {
          key: `req:${abnormalReq.id}:${abnormalReq.state}`,
          text: requestFeedback(abnormalReq),
          requestId: abnormalReq.id,
          tone: "danger" as const,
        }
      : abnormalFlight
        ? {
            key: `flight:${abnormalFlight.id}:${abnormalFlight.state}`,
            text: `${abnormalFlight.name}：${stateText[abnormalFlight.state] ?? abnormalFlight.state}`,
            requestId: null as string | null,
            tone: "danger" as const,
          }
        : null;
  const livePayloadSummary = !s.payload_online
    ? null
    : status === 8
      ? preflightLabel
      : status === 4
        ? "泵组归零校准中"
        : finish
          ? [finish.phase === "flushing_oil" ? "油相推送" : "完成当前循环", finish.timing, finish.loiter].filter(Boolean).join(" · ")
            : status === 14
              ? `连续走航 · 循环 ${number(field(s, "USV_LOOP"), 0)}`
              : status !== null && [1, 2, 11].includes(status)
                ? `${statuses[status] ?? "采样"} · 步骤 ${number(field(s, "USV_STEP"), 0)} / ${number(field(s, "USV_STOT"), 0)}`
                : null;
  const fixState =
    fix === null
      ? "neutral"
      : fix >= 6
        ? "good"
        : fix >= 3
          ? "warn"
          : "danger";
  const battState =
    battPct === null
      ? "neutral"
      : battPct <= 20
        ? "danger"
        : battPct <= 35
          ? "warn"
          : "good";
  return (
    <section className="workspace cockpit" aria-label="驾驶舱">
      <div className="cockpit-body">
        <div className="cockpit-map">
          <MapView
            snapshot={s}
            preferences={preferences}
            waypoints={draft.waypoints}
            surveyPolygon={
              activeKind === "underway_survey" ? draft.survey?.polygon : undefined
            }
            denseRouteMode={activeKind === "underway_survey"}
            onLocationError={onLocationError}
          />
          <div className="cockpit-hud">
            <div className="navigation-metrics">
              <Metric
                label="地速"
                value={number(field(s, "speed"), 2)}
                unit="m/s"
              />
              <Metric
                label="航向"
                value={number(field(s, "heading"), 1)}
                unit="°"
              />
              <Metric
                label="横滚 / 俯仰"
                value={`${number(field(s, "roll"), 1)} / ${number(field(s, "pitch"), 1)}`}
                unit="°"
              />
              <Metric
                label="任务项"
                value={number(field(s, "mission_current"), 0)}
              />
            </div>
            <section className="vessel-status" aria-label="定位与电源">
              <dl className="telemetry-list vessel-telemetry">
                <div>
                  <dt>
                    <Satellite size={14} />
                    GPS
                  </dt>
                  <dd>
                    <span className={`hud-badge ${fixState}`}>
                      {fix === null
                        ? "未更新"
                        : fix >= 6
                          ? "RTK 固定"
                          : fix === 5
                            ? "RTK 浮点"
                            : fix >= 3
                              ? "已定位"
                              : "未定位"}
                    </span>
                    <small>{number(field(s, "satellites"), 0)} 颗卫星</small>
                  </dd>
                </div>
                <div>
                  <dt>HDOP</dt>
                  <dd>
                    <Reading s={s} name="hdop" digits={2} />
                  </dd>
                </div>
                <div>
                  <dt>
                    <Battery size={14} />
                    电池
                  </dt>
                  <dd>
                    <span className="hud-battery-line">
                      <Reading s={s} name="battery_percent" digits={0} unit=" %" />
                      <small>
                        <Reading
                          s={s}
                          name="battery_voltage"
                          digits={2}
                          unit=" V"
                        />
                      </small>
                    </span>
                    <span
                      className={`hud-battery-bar ${battState}`}
                      aria-hidden="true"
                    >
                      <span
                        style={{
                          width: `${battPct !== null ? Math.max(0, Math.min(100, battPct)) : 0}%`,
                        }}
                      />
                    </span>
                  </dd>
                </div>
              </dl>
            </section>
          </div>
        </div>
        <aside className="operations-panel">
          {cockpitAlert && cockpitAlert.key !== dismissedAlertKey && (
            <div
              className={`cockpit-alert-strip${cockpitAlert.tone === "warn" ? " warn" : ""}`}
              role="alert"
            >
              <span className="cockpit-alert-text">
                <AlertTriangle size={14} aria-hidden="true" />
                {cockpitAlert.text}
              </span>
              <div className="button-row">
                {cockpitAlert.requestId && (
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => onRequest(cockpitAlert.requestId!)}
                  >
                    诊断
                  </button>
                )}
                <button
                  type="button"
                  className="icon-button"
                  aria-label="关闭异常提示"
                  onClick={() => setDismissedAlertKey(cockpitAlert.key)}
                >
                  <X size={14} />
                </button>
              </div>
            </div>
          )}

          <section className="ops-card cockpit-mission-card">
            <div className="section-heading">
              <h2>当前任务</h2>
              <div className="cockpit-card-head-actions">
                <span
                  className={`state ${s.mission.verified ? "succeeded" : ""}`}
                >
                  {s.mission.verified
                    ? "回读一致"
                    : draft.waypoints.length > 0
                      ? "待上传"
                      : "未规划"}
                </span>
                <button
                  type="button"
                  className="text-button cockpit-plan"
                  onClick={onPlan}
                >
                  规划航线 <ArrowRight size={13} />
                </button>
              </div>
            </div>
            <div className="cockpit-mission-meta">
              <strong title={missionName}>{missionName}</strong>
              <span className="mission-kind-pill">
                {missionKindLabel[activeKind]}
              </span>
              {draft.waypoints.length > 0 && (
                <span className="caption">
                  {draft.waypoints.length} 航点
                </span>
              )}
              {missionSpeedMps !== null && (
                <span className="caption">
                  {missionSpeedMps.toFixed(2)} m/s ({ratioFromSpeed(missionSpeedMps, referenceSpeed)}%)
                </span>
              )}
            </div>
            {needsPayloadChecklist && (
              <ul className="preflight-checklist" aria-label="走航与采样就绪检查">
                <li className={s.mission.verified ? "ready" : "pending"}>
                  <span className="preflight-label">
                    {s.mission.verified ? (
                      <Check size={12} aria-hidden="true" />
                    ) : (
                      <Circle size={10} aria-hidden="true" />
                    )}
                    航线回读
                  </span>
                  {!s.mission.verified && (
                    <button
                      type="button"
                      className="text-button"
                      title="前往航线页上传并回读校验"
                      onClick={onPlan}
                    >
                      规划
                    </button>
                  )}
                </li>
                <li className={gpsReady ? "ready" : "pending"}>
                  <span className="preflight-label">
                    {gpsReady ? (
                      <Check size={12} aria-hidden="true" />
                    ) : (
                      <Circle size={10} aria-hidden="true" />
                    )}
                    GPS 定位
                  </span>
                </li>
                <li className={spectroReady ? "ready" : "pending"}>
                  <span className="preflight-label">
                    {spectroReady ? (
                      <Check size={12} aria-hidden="true" />
                    ) : (
                      <Circle size={10} aria-hidden="true" />
                    )}
                    分光有效
                  </span>
                  {!spectroReady && startSpectroAllowed && (
                    <button
                      type="button"
                      className="text-button"
                      title="启动分光采集"
                      onClick={() =>
                        void send({
                          type: "payload",
                          command: 31018,
                          param1: 0,
                          param2: 0,
                          confirmed: true,
                        })
                      }
                    >
                      启动
                    </button>
                  )}
                </li>
                <li className={baselineReady ? "ready" : "pending"}>
                  <span className="preflight-label">
                    {baselineReady ? (
                      <Check size={12} aria-hidden="true" />
                    ) : (
                      <Circle size={10} aria-hidden="true" />
                    )}
                    基线设置
                  </span>
                  {!baselineReady && setBaselineAllowed && (
                    <button
                      type="button"
                      className="text-button"
                      title="设置分光基线"
                      onClick={() =>
                        void send({
                          type: "payload",
                          command: 31017,
                          param1: 0,
                          param2: 0,
                          confirmed: true,
                        })
                      }
                    >
                      设置
                    </button>
                  )}
                </li>
                {activeKind === "underway_survey" ? (
                  <li
                    className={`preflight-wide ${underwayWaitingGps ? "warn" : surveyTrulyReady ? "ready" : status === 8 ? "active" : "pending"}`}
                  >
                    <span className="preflight-label">
                      {surveyTrulyReady && !underwayWaitingGps ? (
                        <Check size={12} aria-hidden="true" />
                      ) : (
                        <Circle size={10} aria-hidden="true" />
                      )}
                      {underwayWaitingGps
                        ? "等待 GPS 定位起航"
                        : surveyTrulyReady
                          ? "走航就绪"
                          : s.underway_autostart?.preflight_skipped
                            ? "预准备未执行"
                            : status === 14
                              ? "走航预准备待核验"
                              : status === 8
                                ? preflightLabel
                                : "走航预准备"}
                    </span>
                    {!surveyTrulyReady && status !== 8 && (
                      <button
                        type="button"
                        className="text-button"
                        disabled={!startSurveyAction?.allowed}
                        title={
                          startSurveyAction?.reason ||
                          "原地预准备（不检查 GPS；自动启动分光与基线），完成后检查 GPS 并设 HOME 切 AUTO 起航"
                        }
                        onClick={() =>
                          void send(
                            {
                              type: "payload",
                              command: 31015,
                              param1: 0,
                              param2: 0,
                              confirmed: true,
                            },
                            surveyConfirmation(s.telemetry.system_id),
                          )
                        }
                      >
                        开始走航
                      </button>
                    )}
                    {s.underway_autostart && (
                      <small className="preflight-detail">
                        {s.underway_autostart.detail}
                      </small>
                    )}
                  </li>
                ) : (
                  <li
                    className={`preflight-wide ${status === 4 ? "active" : "pending"}`}
                  >
                    <span className="preflight-label">
                      <Circle size={10} aria-hidden="true" />
                      {status === 4 ? "泵组归零中" : "泵组归零"}
                    </span>
                    {status !== 4 && (
                      <button
                        type="button"
                        className="text-button"
                        disabled={!calibrateAction?.allowed}
                        title={
                          calibrateAction?.reason ||
                          `对 ${formatCalibrationAxes(preferences.calibrationAxes)} 执行相对零点归零`
                        }
                        onClick={() =>
                          void send(
                            {
                              type: "payload",
                              command: 31014,
                              param1: encodeCalibrationAxesMask(
                                preferences.calibrationAxes,
                              ),
                              param2: 0,
                              confirmed: true,
                            },
                            `对无人船 ${s.telemetry.system_id} 执行归零校准（参与轴：${formatCalibrationAxes(preferences.calibrationAxes)}）。`,
                          )
                        }
                      >
                        归零
                      </button>
                    )}
                  </li>
                )}
              </ul>
            )}
          </section>

          {(returning || pointDone || (showSurveyDone && !finish)) && (
            <div className="survey-complete-strip" role="status">
              <div>
                <strong>{arrived ? "飞控已确认到达返航目标" : mode === 11 ? "RTL 返航中" : rtlPending ? "等待飞控确认 RTL" : pointDone ? "航点采样航线已完成" : "连续走航已结束"}</strong>
                <span>{arrived ? "请核对船位与驻留状态" : mode === 11
                  ? `${rtlDistance === null ? "" : `距目标 ${number(rtlDistance, 0)} 米 · `}等待飞控报告到达`
                  : rtlPending ? "正在切换航行模式" : allowRtl ? "确认航路畅通后可返航" : "请检查推进解锁、定位和停止保护"}</span>
              </div>
              <div className="button-row">
                {mode === 11 ? (
                  <button type="button" className="text-button" disabled={!s.navigation.loiter}
                    onClick={() => void send({ type: "mode", mode: 5, confirmed: true }, "退出 RTL，在当前位置切换 LOITER 驻留。")}>切换驻留</button>
                ) : !rtlPending && <button type="button" className="primary" disabled={!allowRtl} onClick={returnHome}>确认返航</button>}
                {!returning && <button type="button" className="text-button" onClick={onOpenDataCenter}>导出数据</button>}
                {!returning && showSurveyDone && <button type="button" className="icon-button" aria-label="关闭走航完成提示"
                  onClick={() => setDismissedSurveyId(latestSurvey.id)}><X size={14} /></button>}
              </div>
            </div>
          )}
          <section className="ops-card">
            <div className="section-heading nav-card-head">
              <h2>航行控制</h2>
              <div className={`arm-inline-pill ${armed === 1 ? "armed" : ""}`}>
                <span
                  className={`status-dot ${armed === 1 ? "warning" : ""}`}
                  aria-hidden="true"
                />
                <span>
                  {armed === null
                    ? "待更新"
                    : armed === 1
                      ? "已解锁"
                      : "已上锁"}
                </span>
                <button
                  type="button"
                  className={armed === 1 ? "arm-toggle-btn armed" : "arm-toggle-btn"}
                  disabled={
                    armed === 1 ? !s.navigation.disarm : !s.navigation.arm
                  }
                  onClick={() =>
                    void send(
                      { type: "arm", armed: armed !== 1, confirmed: true },
                      `对无人船 ${s.telemetry.system_id} 执行${armed === 1 ? "上锁" : "解锁"}。`,
                    )
                  }
                >
                  {armed === 1 ? "上锁" : "解锁"}
                </button>
              </div>
            </div>
            <div className="mode-segmented" role="group" aria-label="航行模式">
              <button
                type="button"
                className={mode === 0 ? "mode-active" : ""}
                aria-pressed={mode === 0}
                disabled={!s.navigation.manual || mode === 0}
                onClick={() =>
                  void send(
                    { type: "mode", mode: 0, confirmed: true },
                    `将无人船 ${s.telemetry.system_id} 切换到 MANUAL 手动模式。切换后由遥控器接管，请先确认油门和转向处于安全位置。`,
                  )
                }
              >
                <span className="mode-code">MANUAL</span>{" "}
                <small className="mode-zh">手动</small>
              </button>
              <button
                type="button"
                className={mode === 5 ? "mode-active" : ""}
                aria-pressed={mode === 5}
                disabled={!s.navigation.loiter}
                onClick={() =>
                  void send(
                    { type: "mode", mode: 5, confirmed: true },
                    inAutoSurvey
                      ? "当前正在 AUTO 连续走航采集中。切出 AUTO 进入 LOITER 将同步结束自动走航并关闭任务级连续进样泵；恢复 AUTO 后需重新启动走航。"
                      : undefined,
                  )
                }
              >
                <span className="mode-code">LOITER</span>{" "}
                <small className="mode-zh">定点</small>
              </button>
              <button
                type="button"
                className={mode === 10 ? "mode-active" : ""}
                aria-pressed={mode === 10}
                disabled={!s.navigation.auto}
                title={s.navigation.auto_reason ?? undefined}
                onClick={() =>
                  void send(
                    { type: "mode", mode: 10, confirmed: true },
                    `无人船 ${s.telemetry.system_id} 切换 AUTO 并执行当前任务。`,
                  )
                }
              >
                <span className="mode-code">AUTO</span>{" "}
                <small className="mode-zh">任务</small>
              </button>
              <button
                type="button"
                className={`mode-rtl ${mode === 11 ? "mode-active" : ""}`}
                aria-pressed={mode === 11}
                disabled={!allowRtl}
                title={finish ? "等待走航收尾完成" : "按飞控 RTL 设置返航"}
                onClick={returnHome}
              >
                <span className="mode-code">RTL</span>{" "}
                <small className="mode-zh">返航</small>
              </button>
            </div>
            {s.navigation.change_speed && (
              <div className="cockpit-speed-control" aria-label="在线航速调节">
                <div className="cockpit-speed-head">
                  <span>目标航速</span>
                  <div
                    className="speed-ratio-chips"
                    role="group"
                    aria-label="在线航速比例"
                  >
                    {SPEED_RATIO_PRESETS.map((pct) => {
                      const presetMps = speedFromRatio(pct, referenceSpeed);
                      const active = Math.abs(liveSpeedMps - presetMps) < 0.015;
                      return (
                        <button
                          key={pct}
                          type="button"
                          className={active ? "active" : ""}
                          aria-pressed={active}
                          onClick={() => setLiveSpeedMps(presetMps)}
                        >
                          {pct}%
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div className="cockpit-speed-row">
                  <label className="speed-number-field">
                    <input
                      aria-label="在线目标航速（m/s）"
                      type="number"
                      min={0.1}
                      max={3.0}
                      step={0.05}
                      value={Number(liveSpeedMps.toFixed(2))}
                      onChange={(e) => {
                        const val = e.target.valueAsNumber;
                        if (Number.isFinite(val) && val >= 0.05 && val <= 20) {
                          setLiveSpeedMps(Math.round(val * 100) / 100);
                        }
                      }}
                    />
                    <span>m/s</span>
                  </label>
                  <button
                    type="button"
                    className="apply-speed-button"
                    title="向飞控下发目标航速"
                    onClick={() =>
                      void send(
                        {
                          type: "set_speed",
                          speed_mps: liveSpeedMps,
                          confirmed: true,
                        },
                        `将无人船 ${s.telemetry.system_id} 当前运行航速调整为 ${liveSpeedMps.toFixed(2)} m/s（约 ${ratioFromSpeed(liveSpeedMps, referenceSpeed)}%）。`,
                      )
                    }
                  >
                    应用航速
                  </button>
                </div>
              </div>
            )}
          </section>

          <section className="ops-card">
            <div className="section-heading cockpit-payload-head">
              <h2>采样载荷</h2>
              <div
                className="segmented cockpit-mode-tabs"
                role="tablist"
                aria-label="驾驶舱采样模式"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={payloadMode === "survey"}
                  className={`cockpit-mode-tab-btn${payloadMode === "survey" ? " active" : ""}`}
                  onClick={() => setPayloadMode("survey")}
                >
                  走航
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={payloadMode === "point"}
                  className={`cockpit-mode-tab-btn${payloadMode === "point" ? " active" : ""}`}
                  onClick={() => setPayloadMode("point")}
                >
                  点采
                </button>
              </div>
              <span
                className={`payload-pill ${s.payload_online ? (status === 3 ? "danger" : [1, 2, 8, 14].includes(status ?? -1) ? "active" : "online") : ""}`}
              >
                <span
                  className={`status-dot ${s.payload_online ? "online" : ""}`}
                />
                {s.payload_online
                  ? status === null
                    ? "状态待更新"
                    : (statuses[status] ?? `状态 ${status}`)
                  : "载荷离线"}
              </span>
            </div>
            {livePayloadSummary && (
              <div className="payload-live-strip" role="status">
                <span>{livePayloadSummary}</span>
              </div>
            )}
            <dl className="telemetry-list compact-list payload-tiles">
              <div>
                <dt>电压</dt>
                <dd>
                  <Reading s={s} name="USV_VOLT" digits={4} unit=" V" />
                </dd>
              </div>
              <div>
                <dt>吸光度</dt>
                <dd>
                  <Reading s={s} name="USV_ABS" digits={4} unit=" AU" />
                </dd>
              </div>
            </dl>
            <PayloadControls
              s={s}
              send={send}
              compact
              missionKind={activeKind}
              modeTab={payloadMode}
              onModeTabChange={setPayloadMode}
              calibrationAxes={preferences.calibrationAxes}
              onCalibrationAxesChange={onCalibrationAxesChange}
            />
          </section>
        </aside>
      </div>
    </section>
  );
}

export default function App() {
  const { snapshot: s, error, send: backendSend } = useStation();
  const samplingConfig = useSamplingConfig(s);
  const bench = useBenchSession(s);
  const [workspace, setWorkspace] = useState<Workspace>("cockpit");
  const [preferences, setPreferences] = useState<Preferences>(loadPreferences);
  const loadedShipAxesKey = samplingConfig.loadedCalibrationAxes
    ? samplingConfig.loadedCalibrationAxes.join(",")
    : "";
  useEffect(() => {
    if (!loadedShipAxesKey) return;
    const synced = normalizeCalibrationAxes(loadedShipAxesKey.split(","));
    setPreferences((prev) =>
      normalizeCalibrationAxes(prev.calibrationAxes).join(",") === synced.join(",")
        ? prev
        : { ...prev, calibrationAxes: synced },
    );
  }, [loadedShipAxesKey]);
  const [draft, setDraft] = useState<MissionDraft>(loadDraft);
  const [selectedRequest, setSelectedRequest] = useState("");
  const [locationError, setLocationError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{
    text: string;
    error: boolean;
    requestId?: string;
  } | null>(null);
  const [confirmation, setConfirmation] = useState<{
    text: string;
    intent: Intent;
  } | null>(null);
  const [confirmationError, setConfirmationError] = useState("");
  const [busy, setBusy] = useState(false);
  const submissionGeneration = useRef(0);
  useEffect(() => {
    submissionGeneration.current += 1;
    setConfirmation(null);
    setBusy(false);
    setNotice((current) => current?.requestId ? null : current);
  }, [s.link, s.telemetry.system_id, s.telemetry.generation, s.clock_id]);
  const series = useSignals(s);
  useEffect(() => {
    document.documentElement.dataset.theme = preferences.theme;
    localStorage.setItem("usv.preferences", JSON.stringify(preferences));
  }, [preferences]);
  const [noticeSeconds, setNoticeSeconds] = useState(5);
  const notify = useCallback((text: string, isError = false, requestId?: string) => {
    setNotice({ text, error: isError, requestId });
  }, []);
  const reply = notice?.requestId
    ? s.requests.find((r) =>
        r.id === notice.requestId && r.clock_id === s.clock_id &&
        r.generation === s.telemetry.generation && r.target_system === s.telemetry.system_id &&
        r.state !== "sent" && r.state !== "created")
    : undefined;
  const noticeError = reply
    ? ["failed", "unknown", "cancelled"].includes(reply.state)
    : notice?.error;
  useEffect(() => {
    if (error) notify(error, true);
  }, [error, notify]);
  useEffect(() => {
    if (!notice) return;
    setNoticeSeconds(5);
    const deadline = Date.now() + 5000;
    const interval = window.setInterval(() => {
      setNoticeSeconds(Math.max(1, Math.ceil((deadline - Date.now()) / 1000)));
    }, 1000);
    const timeout = window.setTimeout(() => {
      setNotice((current) => (current === notice ? null : current));
    }, 5000);
    return () => {
      window.clearInterval(interval);
      window.clearTimeout(timeout);
    };
  }, [notice, reply?.state]);
  useEffect(() => {
    if (native)
      void call("map_set_offline", { offline: preferences.offline }).catch(
        (e) => notify(String(e), true),
      );
  }, [preferences.offline, notify]);
  useEffect(() => {
    localStorage.setItem("usv.mission", JSON.stringify(draft));
  }, [draft]);
  async function execute(intent: Intent, name?: string) {
    const generation = ++submissionGeneration.current;
    setBusy(true);
    try {
      if (recordingKind(intent)) {
        setConfirmationError("");
        try {
          intent = await prepareRecording(intent, name ?? "", preferences.rosUrl);
        } catch (error) {
          if (generation === submissionGeneration.current)
            setConfirmationError(String(error));
          return;
        }
        if (generation !== submissionGeneration.current) return;
        if (recordingKind(intent) === "mission")
          setDraft((draft) => ({ ...draft, name: name?.trim() }));
      }
      setConfirmation(null);
      const result = object(await backendSend(intent));
      if (generation !== submissionGeneration.current) return;
      const failures = Object.entries(result)
        .filter(([, value]) => "Err" in object(value))
        .map(([key, value]) => `${key}：${String(object(value).Err)}`);
      notify(
        failures.length
          ? failures.join("；")
          : intent.type === "connect"
            ? "正在连接，等待飞控心跳"
            : intent.type === "sync_params"
              ? "已请求同步飞控参数"
              : intent.type === "read_params"
                ? "已请求读取飞控参数"
                : intent.type === "set_param"
                  ? "参数写入已提交，等待飞控回读"
                  : intent.type === "set_speed"
                    ? "在线调速命令已提交，等待飞控确认"
                    : intent.type === "motor_test"
                      ? "已提交点动请求，等待飞控应答"
                      : intent.type === "stop_motor_test"
                        ? result.stop_queued
                          ? "已提交台架停转请求"
                          : "没有待停的台架脉冲，请核实实际输出"
                        : "操作已提交，等待设备回执",
        failures.length > 0,
        !failures.length && intent.type === "payload" && typeof result.request_id === "string"
          ? result.request_id
          : undefined,
      );
    } catch (e) {
      if (generation === submissionGeneration.current) notify(String(e), true);
    } finally {
      if (generation === submissionGeneration.current) setBusy(false);
    }
  }
  const send: SendIntent = async (intent, text) => {
    if (text || recordingKind(intent)) {
      submissionGeneration.current += 1;
      setBusy(false);
      setConfirmationError("");
      setConfirmation({ intent, text: text || "开始采样？" });
      return;
    }
    await execute(intent);
  };
  const openRequest = (id: string) => {
    bench.setActive(false);
    setSelectedRequest(id);
    setWorkspace("diagnostics");
  };
  const nav = [
    { key: "cockpit", label: "驾驶舱", icon: Navigation },
    { key: "planner", label: "航线", icon: Route },
    { key: "sampling", label: "采样", icon: FlaskConical },
    { key: "diagnostics", label: "诊断", icon: Radio },
  ] as const;
  const desktopChrome = native && !android;
  const headerMode = field(s, "mode");
  const headerArmed = field(s, "armed");
  const headerBattery = field(s, "battery_percent");
  const headerVoltage = field(s, "battery_voltage");
  const headerPayloadStat = s.payload_online ? field(s, "USV_STAT") : null;
  const samplingMissionKind = effectiveMissionKind(s.mission.draft ?? draft);
  return (
    <div className={`app-shell${locationError ? " has-location-warning" : ""}`}>
      <header
        className={`app-header${desktopChrome ? " app-header-desktop" : ""}`}
        data-tauri-drag-region={desktopChrome ? "deep" : undefined}
      >
        <div className="brand">
          <Compass size={22} strokeWidth={1.7} />
          <strong>
            USV<span>GroundStation</span>
          </strong>
        </div>
        <div className="header-status">
          <button
            className={`connection-indicator ${s.link === "connected" ? "online" : ""}`}
            onClick={() => setWorkspace("settings")}
          >
            <span />
            {s.link === "connected"
              ? `无人船 ${s.telemetry.system_id} 已连接`
              : s.link === "connecting"
                ? "等待飞控心跳"
                : native
                  ? "连接无人船"
                  : "浏览器预览"}
          </button>
          {s.link === "connected" && headerMode !== null && (
            <span className="header-chip header-mode">
              {modes[headerMode] ?? String(headerMode)}
            </span>
          )}
          {s.link === "connected" && headerArmed !== null && (
            <span
              className={`header-chip ${headerArmed === 1 ? "header-armed" : "header-disarmed"}`}
            >
              {headerArmed === 1 ? "已解锁" : "已上锁"}
            </span>
          )}
          {s.link === "connected" &&
            (headerBattery !== null || headerVoltage !== null) && (
              <span
                className={`header-chip header-battery ${headerBattery !== null && headerBattery <= 20 ? "danger" : ""}`}
              >
                <Battery size={13} />
                {headerBattery !== null
                  ? `${Math.round(headerBattery)}%`
                  : ""}
                {headerVoltage !== null && (
                  <small>{headerVoltage.toFixed(1)}V</small>
                )}
              </span>
            )}
          <span
            className={`payload-link ${s.payload_online ? "online-text" : ""}`}
          >
            <Waves size={14} />
            载荷{" "}
            {s.payload_online
              ? headerPayloadStat !== null
                ? (statuses[headerPayloadStat] ?? "在线")
                : "在线"
              : "离线"}
          </span>
        </div>
        <div className="header-emergency">
          <button
            className="emergency-button"
            disabled={s.link !== "connected"}
            onClick={() =>
              void send(
                { type: "emergency_stop", confirmed: true },
                `对无人船 ${s.telemetry.system_id} 执行推进强制上锁和载荷全输出停止，两部分将分别等待真实状态与回执。`,
              )
            }
          >
            <OctagonAlert size={17} />
            急停
          </button>
        </div>
        {desktopChrome && <WindowControls notify={notify} />}
      </header>
      <nav className="app-nav" aria-label="主工作区">
        {nav.map(({ key, label, icon: Icon }) => (
          <button
            key={key}
            aria-current={workspace === key ? "page" : undefined}
            className={workspace === key ? "active" : ""}
            onClick={() => setWorkspace(key)}
          >
            <Icon size={19} strokeWidth={1.6} />
            <span>{label}</span>
          </button>
        ))}
        <div className="nav-bottom">
          <button
            aria-label={
              preferences.theme === "light" ? "切换深色主题" : "切换浅色主题"
            }
            onClick={() =>
              setPreferences({
                ...preferences,
                theme: preferences.theme === "light" ? "dark" : "light",
              })
            }
          >
            {preferences.theme === "light" ? (
              <Moon size={20} />
            ) : (
              <Sun size={20} />
            )}
            <span>
              {preferences.theme === "light" ? "深色主题" : "浅色主题"}
            </span>
          </button>
          <button
            className={workspace === "settings" ? "active" : ""}
            aria-label="连接与设置"
            onClick={() => setWorkspace("settings")}
          >
            <Settings2 size={21} />
            <span>设置</span>
          </button>
        </div>
      </nav>
      <main className="app-main">
        {(s.identity_error || s.log_error) && (
          <div className="notice error" role="alert">
            {s.identity_error
              ? `身份存储：${s.identity_error}`
              : `诊断日志：${s.log_error}`}
          </div>
        )}
        <SafetyBanner s={s} send={send} />
        {workspace === "cockpit" && (
          <Cockpit
            s={s}
            preferences={preferences}
            draft={draft}
            send={send}
            onRequest={openRequest}
            onPlan={() => setWorkspace("planner")}
            onOpenDataCenter={() => {
              setWorkspace("settings");
              window.setTimeout(() => {
                document
                  .getElementById("settings-data-center")
                  ?.scrollIntoView({ behavior: "smooth" });
              }, 80);
            }}
            onLocationError={setLocationError}
            onCalibrationAxesChange={(axes) =>
              setPreferences((prev) => ({ ...prev, calibrationAxes: axes }))
            }
          />
        )}
        {workspace === "planner" && (
          <Planner
            s={s}
            preferences={preferences}
            draft={draft}
            setDraft={setDraft}
            send={send}
            notify={notify}
            onLocationError={setLocationError}
          />
        )}
        {workspace === "sampling" && (
          <PayloadWorkspace
            s={s}
            preferences={preferences}
            send={send}
            samplingConfig={samplingConfig}
            series={series}
            onRequest={openRequest}
            missionKind={samplingMissionKind}
            onCalibrationAxesChange={(axes) =>
              setPreferences((prev) => ({ ...prev, calibrationAxes: axes }))
            }
          />
        )}
        {workspace === "diagnostics" && (
          <Diagnostics
            bench={bench}
            s={s}
            preferences={preferences}
            selected={selectedRequest}
            onSelect={setSelectedRequest}
            send={send}
            onOpenParams={() => {
              setWorkspace("settings");
              window.setTimeout(() => {
                document
                  .getElementById("settings-fcu-params")
                  ?.scrollIntoView({ behavior: "smooth", block: "start" });
              }, 80);
            }}
            notify={notify}
          />
        )}
        {workspace === "settings" && (
          <Settings
            s={s}
            preferences={preferences}
            setPreferences={setPreferences}
            send={send}
            notify={notify}
          />
        )}
      </main>
      <footer className="app-footer">
        <span>
          <span
            className={`status-dot ${s.link === "connected" ? "online" : ""}`}
          />
          {s.link === "connected" ? (
            "MAVLink 2"
          ) : (
            <>
              <Unplug size={12} />
              未连接
            </>
          )}
          <span className="footer-divider" />
          {native ? "本地工作区" : "界面预览，无设备控制"}
        </span>
        {locationError && (
          <span className="footer-location" title={locationError}>
            无法获取本机位置
          </span>
        )}
        <span>
          WGS 84
          <span className="footer-divider" />v{version}
        </span>
      </footer>
      {notice && (
        <div className={`toast${noticeError ? " toast-error" : ""}`}>
          <span
            className="toast-message"
            role={noticeError ? "alert" : "status"}
          >
            {reply ? requestFeedback(reply) : notice.text}
          </span>
          <span className="toast-time" aria-hidden="true">
            {noticeSeconds} s
          </span>
          <button
            type="button"
            className="icon-button"
            aria-label="关闭反馈"
            onClick={() => setNotice(null)}
          >
            <X size={16} />
          </button>
        </div>
      )}
      {confirmation && (
        <Confirm
          key={JSON.stringify(confirmation)}
          text={confirmation.text}
          busy={busy}
          submissionError={confirmationError}
          nameLabel={
            recordingKind(confirmation.intent) === "sample"
              ? "采样名称"
              : recordingKind(confirmation.intent) === "mission"
                ? confirmation.intent.type === "payload" &&
                  confirmation.intent.command === 31015
                  ? "走航任务名称"
                  : "任务名称"
                : undefined
          }
          initialName={
            recordingKind(confirmation.intent) === "sample"
              ? ""
              : confirmation.intent.type === "upload_mission"
                ? confirmation.intent.draft.name
                : s.mission.draft?.name || draft.name
          }
          onClose={() => {
            submissionGeneration.current += 1;
            setConfirmation(null);
            setBusy(false);
          }}
          onConfirm={(name) => void execute(confirmation.intent, name)}
        />
      )}
    </div>
  );
}

export function SafetyBanner({ s, send }: { s: Snapshot; send: SendIntent }) {
  if (!s.safety.emergency_latched && !s.safety.outputs_unknown) return null;
  const stopPayloadAction = s.actions.find((a) => a.command === 31011);
  return (
    <div
      className={`safety-banner ${s.safety.emergency_latched ? "safety-banner-emergency" : ""}`}
    >
      <div className="safety-title">
        <ShieldCheck size={19} />
        <strong>
          {s.safety.emergency_latched
            ? "急停保护保持中"
            : "设备输出状态待同步"}
        </strong>
        <span>
          {s.safety.emergency_latched
            ? "停止结果和后续状态到齐后恢复操作"
            : "等待载荷状态自动同步；若长时间未恢复，可重读状态或执行停止采样及输出"}
        </span>
      </div>
      {s.safety.emergency_latched ? (
        <>
          <div className="safety-evidence">
            <Evidence confirmed={s.safety.propulsion_confirmed}>
              推进上锁
            </Evidence>
            <Evidence confirmed={s.safety.payload_confirmed}>
              载荷全输出停止
            </Evidence>
          </div>
          <button
            className="safety-verify-btn"
            disabled={!s.navigation.verify_stop}
            onClick={() =>
              void send(
                { type: "verify_stop", onsite_confirmed: true },
                "已在现场确认推进和载荷均已停止，解除本次急停保护。",
              )
            }
          >
            确认现场停止
          </button>
        </>
      ) : (
        <div className="safety-actions">
          <button
            type="button"
            disabled={s.link !== "connected"}
            title="通过飞控重新读取 Jetson 载荷状态"
            onClick={() => void send({ type: "refresh_payload" })}
          >
            重读状态
          </button>
          <button
            type="button"
            className="danger-outline"
            disabled={!stopPayloadAction?.allowed}
            title={stopPayloadAction?.reason || "停止采样及输出"}
            onClick={() =>
              void send(
                {
                  type: "payload",
                  command: 31011,
                  param1: 0,
                  param2: 0,
                  confirmed: true,
                },
                `对无人船 ${s.telemetry.system_id} 执行停止采样及输出。`,
              )
            }
          >
            停止采样及输出
          </button>
        </div>
      )}
    </div>
  );
}
