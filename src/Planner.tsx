import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  CheckCircle2,
  Compass,
  Download,
  Upload,
  Plus,
  Trash2,
  FileUp,
  FileDown,
  GripVertical,
  Pentagon,
  Square,
  Undo2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  GeoPoint,
  MissionDraft,
  MissionKind,
  Notify,
  Preferences,
  SendIntent,
  Snapshot,
  SurveyEntryCorner,
  SurveyPlan,
} from "./types";
import MapView from "./MapView";
import {
  SPEED_RATIO_PRESETS,
  effectiveMissionKind,
  estimateThrottlePercent,
  field,
  missionKindLabel,
  parseMission,
  ratioFromSpeed,
  resolveReferenceSpeedMps,
  speedFromRatio,
  stateText,
} from "./format";
import { saveText } from "./backend";
import {
  DEFAULT_SURVEY_PLAN,
  MAX_SURVEY_WAYPOINTS,
  SURVEY_DENSITY_PRESETS,
  createDefaultWaterPolygon,
  densityPresetForSpacing,
  generateSurveyRoute,
  longestEdgeAngleDeg,
  optimizeEntryCorner,
} from "./surveyPlanner";

export function formatCoordinate(value: number): string {
  return value.toFixed(3);
}

function CoordinateInput({
  prefix,
  ariaLabel,
  value,
  min,
  max,
  onChange,
}: {
  prefix: "纬度" | "经度";
  ariaLabel: string;
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
}) {
  const [draftText, setDraftText] = useState<string | null>(null);
  return (
    <label
      className="coord-field"
      title={`精确值：${value.toFixed(7)}°（上传飞控保留完整精度）`}
    >
      <span className="coord-label" aria-hidden="true">
        {prefix}
      </span>
      <input
        className="coord-input"
        aria-label={ariaLabel}
        type="text"
        inputMode="decimal"
        value={draftText ?? formatCoordinate(value)}
        onFocus={() => setDraftText(formatCoordinate(value))}
        onChange={(e) => {
          const text = e.target.value;
          setDraftText(text);
          if (text.trim() === "") return;
          const parsed = Number(text);
          if (Number.isFinite(parsed) && parsed >= min && parsed <= max) {
            onChange(parsed);
          }
        }}
        onBlur={() => setDraftText(null)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.currentTarget.blur();
          } else if (e.key === "Escape") {
            setDraftText(null);
            e.currentTarget.blur();
          }
        }}
      />
      <span className="coord-unit" aria-hidden="true">
        °
      </span>
    </label>
  );
}

function formatDuration(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  if (mins === 0) return `${secs} 秒`;
  return `${mins} 分 ${secs} 秒`;
}

function formatArea(areaM2: number): string {
  if (areaM2 >= 10_000) return `${(areaM2 / 10_000).toFixed(2)} 公顷`;
  return `${Math.round(areaM2)} m²`;
}

function sameOptionalSpeed(a?: number, b?: number): boolean {
  if (a === undefined || a === null) return b === undefined || b === null;
  return b !== undefined && b !== null && Math.abs(a - b) <= 1e-3;
}

function missionDraftsMatch(
  localDraft: MissionDraft,
  verifiedDraft: MissionDraft,
): boolean {
  if (
    effectiveMissionKind(localDraft) !== effectiveMissionKind(verifiedDraft) ||
    !sameOptionalSpeed(localDraft.speed_mps, verifiedDraft.speed_mps) ||
    localDraft.waypoints.length !== verifiedDraft.waypoints.length
  ) {
    return false;
  }
  return localDraft.waypoints.every((w, i) => {
    const v = verifiedDraft.waypoints[i];
    return (
      Math.abs(w.lat - v.lat) <= 1e-6 &&
      Math.abs(w.lon - v.lon) <= 1e-6 &&
      w.sample === v.sample &&
      (!w.sample || w.timeout_s === v.timeout_s) &&
      sameOptionalSpeed(w.speed_mps, v.speed_mps)
    );
  });
}

const ENTRY_CORNER_LABELS: { key: SurveyEntryCorner; label: string }[] = [
  { key: "top_left", label: "左上" },
  { key: "top_right", label: "右上" },
  { key: "bottom_left", label: "左下" },
  { key: "bottom_right", label: "右下" },
];

export default function Planner({
  s,
  preferences,
  draft,
  setDraft,
  send,
  notify,
  onLocationError,
}: {
  s: Snapshot;
  preferences: Preferences;
  draft: MissionDraft;
  setDraft: (d: MissionDraft) => void;
  send: SendIntent;
  notify: Notify;
  onLocationError: (error: string | null) => void;
}) {
  const file = useRef<HTMLInputElement>(null);
  const [editing, setEditing] = useState(true);
  const [selected, setSelected] = useState<number | null>(null);
  const [underwayTab, setUnderwayTab] = useState<"survey" | "waypoints">(
    () => (draft.survey || draft.waypoints.length === 0 ? "survey" : "waypoints"),
  );
  const [surveyMode, setSurveyMode] = useState<
    "none" | "draw_polygon" | "edit_polygon"
  >(() => (draft.survey && draft.survey.polygon.length >= 3 ? "edit_polygon" : "draw_polygon"));

  const activeKind = effectiveMissionKind(draft);
  const surveyPlan: SurveyPlan = draft.survey ?? DEFAULT_SURVEY_PLAN;

  const wpSpeed = s.params.quick.find((p) => p.name === "WP_SPEED")?.value;
  const cruiseSpeed = s.params.quick.find((p) => p.name === "CRUISE_SPEED")?.value;
  const cruiseThrottle = s.params.quick.find(
    (p) => p.name === "CRUISE_THROTTLE",
  )?.value;
  const wpRadius = s.params.quick.find((p) => p.name === "WP_RADIUS")?.value;
  const referenceSpeed = resolveReferenceSpeedMps(wpSpeed, cruiseSpeed);
  const estimatedSpeed = draft.speed_mps ?? referenceSpeed;
  const currentRatio = ratioFromSpeed(estimatedSpeed, referenceSpeed);
  const estimatedThrottle = estimateThrottlePercent(
    estimatedSpeed,
    cruiseSpeed,
    cruiseThrottle,
  );

  const surveyResult = useMemo(() => {
    if (activeKind !== "underway_survey" || surveyPlan.polygon.length < 3) {
      return null;
    }
    return generateSurveyRoute(surveyPlan, { cruiseSpeedMps: estimatedSpeed });
  }, [activeKind, surveyPlan, estimatedSpeed]);

  const vesselLat = field(s, "latitude");
  const vesselLon = field(s, "longitude");
  const vesselGps = field(s, "gps_fix");
  const hasVesselPos =
    vesselLat !== null &&
    vesselLon !== null &&
    vesselGps !== null &&
    vesselGps >= 3;

  const inAutoSurvey =
    field(s, "mode") === 10 && s.payload_online && field(s, "USV_STAT") === 14;

  function switchKind(nextKind: MissionKind) {
    if (nextKind === activeKind && draft.kind === nextKind) return;
    const hadSampling = draft.waypoints.some((w) => w.sample);
    const waypoints =
      nextKind === "waypoint_sampling"
        ? draft.waypoints
        : draft.waypoints.map((w) => ({ ...w, sample: false }));
    setDraft({
      ...draft,
      kind: nextKind,
      waypoints,
      ...(nextKind === "underway_survey" && !draft.survey
        ? { survey: DEFAULT_SURVEY_PLAN }
        : {}),
    });
    if (nextKind === "underway_survey") {
      setUnderwayTab("survey");
      setSurveyMode(
        (draft.survey?.polygon.length ?? 0) >= 3 ? "edit_polygon" : "draw_polygon",
      );
    }
    if (hadSampling && nextKind !== "waypoint_sampling") {
      notify(`已切换为${missionKindLabel[nextKind]}，并清除航点定点采样标记`);
    }
  }

  function applySurveyPlan(nextPlan: SurveyPlan) {
    if (nextPlan.polygon.length < 3) {
      setDraft({
        ...draft,
        kind: "underway_survey",
        survey: nextPlan,
        waypoints: nextPlan.polygon.length === 0 ? [] : draft.waypoints,
      });
      setSelected(null);
      return;
    }
    const res = generateSurveyRoute(nextPlan, { cruiseSpeedMps: estimatedSpeed });
    setDraft({
      ...draft,
      kind: "underway_survey",
      survey: nextPlan,
      waypoints: res.ok ? res.waypoints : [],
    });
    setSelected(null);
  }

  function addPolygonVertex(lat: number, lon: number) {
    if (surveyPlan.polygon.length >= 64) {
      notify("水域多边形顶点数不能超过 64 个", true);
      return;
    }
    const nextPolygon: GeoPoint[] = [...surveyPlan.polygon, { lat, lon }];
    applySurveyPlan({ ...surveyPlan, polygon: nextPolygon });
  }

  function movePolygonVertex(index: number, lat: number, lon: number) {
    const nextPolygon = surveyPlan.polygon.map((p, i) =>
      i === index ? { lat, lon } : p,
    );
    applySurveyPlan({ ...surveyPlan, polygon: nextPolygon });
  }

  function insertPolygonVertex(afterIndex: number, lat: number, lon: number) {
    if (surveyPlan.polygon.length >= 64) {
      notify("水域多边形顶点数不能超过 64 个", true);
      return;
    }
    const nextPolygon = [...surveyPlan.polygon];
    nextPolygon.splice(afterIndex + 1, 0, { lat, lon });
    applySurveyPlan({ ...surveyPlan, polygon: nextPolygon });
  }

  function deletePolygonVertex(index: number) {
    if (surveyPlan.polygon.length <= 3) {
      notify("水域多边形至少保留 3 个顶点", true);
      return;
    }
    const nextPolygon = surveyPlan.polygon.filter((_, i) => i !== index);
    applySurveyPlan({ ...surveyPlan, polygon: nextPolygon });
  }

  function move(index: number, to: number) {
    if (to < 0 || to >= draft.waypoints.length) return;
    const waypoints = [...draft.waypoints];
    const [item] = waypoints.splice(index, 1);
    waypoints.splice(to, 0, item);
    setDraft({ ...draft, waypoints });
    if (selected === index) setSelected(to);
  }

  function update(
    index: number,
    patch: Partial<MissionDraft["waypoints"][number]>,
  ) {
    setDraft({
      ...draft,
      waypoints: draft.waypoints.map((p, i) =>
        i === index ? { ...p, ...patch } : p,
      ),
    });
  }

  const add = (lat: number, lon: number) => {
    if (draft.waypoints.length >= MAX_SURVEY_WAYPOINTS) {
      notify(`航点不能超过 ${MAX_SURVEY_WAYPOINTS} 个`, true);
      return;
    }
    const nextIndex = draft.waypoints.length;
    setDraft({
      ...draft,
      waypoints: [
        ...draft.waypoints,
        { lat, lon, altitude: 0, sample: false, timeout_s: 1800 },
      ],
    });
    setSelected(nextIndex);
  };

  async function importFile(selectedFile?: File) {
    if (!selectedFile) return;
    try {
      const parsed = parseMission(await selectedFile.text());
      setDraft(parsed);
      setSelected(null);
      if (effectiveMissionKind(parsed) === "underway_survey") {
        setUnderwayTab(parsed.survey ? "survey" : "waypoints");
        setSurveyMode(
          (parsed.survey?.polygon.length ?? 0) >= 3
            ? "edit_polygon"
            : "draw_polygon",
        );
      }
      notify("任务草稿已导入");
    } catch (e) {
      notify(String(e), true);
    }
  }

  const activeSelected =
    selected !== null && selected < draft.waypoints.length ? selected : null;
  const samplingCount = draft.waypoints.filter((w) => w.sample).length;
  const isMissionBusy = ["uploading", "awaiting_count", "reading"].includes(
    s.mission.state,
  );
  const isMissionVerified = s.mission.state === "verified" && s.mission.verified;
  const isMissionDownloaded = s.mission.state === "downloaded";
  const isMissionFailed = s.mission.state === "failed";
  const showSyncStatus = s.mission.state !== "idle" || s.mission.total > 0;
  const prevMissionState = useRef<string>(s.mission.state);
  useEffect(() => {
    const prev = prevMissionState.current;
    const next = s.mission.state;
    prevMissionState.current = next;
    const wasBusy =
      prev === "uploading" || prev === "awaiting_count" || prev === "reading";
    if (!wasBusy || prev === next) return;
    if (next === "verified" && s.mission.verified) {
      const count = s.mission.draft?.waypoints.length ?? draft.waypoints.length;
      notify(`任务上传成功，已逐项回读一致（${count} 个航点）`);
    } else if (next === "downloaded") {
      notify("飞控任务已完整下载");
    } else if (next === "failed") {
      notify(s.mission.detail || "任务上传或回读校验失败", true);
    }
  }, [
    s.mission.state,
    s.mission.verified,
    s.mission.detail,
    s.mission.draft,
    draft.waypoints.length,
    notify,
  ]);
  const isPolygonSurveyView =
    activeKind === "underway_survey" && underwayTab === "survey";
  const surveyBlocked =
    activeKind === "underway_survey" &&
    ((surveyResult !== null && !surveyResult.ok) ||
      (surveyResult?.ok === true && surveyResult.stats.exceeds_waypoint_limit) ||
      draft.waypoints.length > MAX_SURVEY_WAYPOINTS);

  const uploadDraft: MissionDraft = {
    ...draft,
    kind: activeKind,
    waypoints:
      activeKind === "waypoint_sampling"
        ? draft.waypoints
        : draft.waypoints.map((w) => ({ ...w, sample: false })),
  };
  const draftDirty =
    isMissionVerified &&
    s.mission.draft !== null &&
    !missionDraftsMatch(uploadDraft, s.mission.draft);

  const densityPreset = densityPresetForSpacing(surveyPlan.spacing_m);
  const allSampleChecked =
    draft.waypoints.length > 0 && draft.waypoints.every((w) => w.sample);

  const downloadedNeedsKindHint =
    s.mission.draft !== null &&
    s.mission.draft.waypoints.length > 0 &&
    !s.mission.draft.kind &&
    !s.mission.draft.waypoints.some((w) => w.sample) &&
    !draft.kind;

  return (
    <section className="workspace planner" aria-label="航线">
      <header className="workspace-heading planner-heading">
        <div className="planner-toolbar">
          <div className="planner-toolbar-group" role="group" aria-label="任务同步">
            <button
              className="primary"
              disabled={
                !s.navigation.upload ||
                !draft.waypoints.length ||
                surveyBlocked
              }
              title={
                surveyBlocked
                  ? "请先修正水域扫描参数或航点数量限制"
                  : s.mission.detail || "飞控上锁后可上传任务"
              }
              onClick={() => {
                const distanceSummary = surveyResult?.ok
                  ? `，航程约 ${Math.round(surveyResult.stats.total_distance_m)} m`
                  : "";
                const speedSummary =
                  uploadDraft.speed_mps !== undefined
                    ? `，目标航速 ${uploadDraft.speed_mps.toFixed(2)} m/s（${ratioFromSpeed(uploadDraft.speed_mps, referenceSpeed)}%）`
                    : "";
                void send(
                  { type: "upload_mission", draft: uploadDraft, confirmed: true },
                  `将${missionKindLabel[activeKind]}任务（${uploadDraft.waypoints.length} 个航点${distanceSummary}${speedSummary}）上传至无人船 ${s.telemetry.system_id}，替换当前飞控任务。完成后会逐项回读校验。`,
                );
              }}
            >
              <Upload size={15} />
              上传并校验
            </button>
            <button
              disabled={s.link !== "connected"}
              onClick={() => void send({ type: "download_mission" })}
            >
              <Download size={15} />
              下载任务
            </button>
            {s.mission.draft && (
              <button
                onClick={() => {
                  setDraft(s.mission.draft!);
                  notify("已将完整回读任务载入草稿");
                }}
              >
                载入回读
              </button>
            )}
            {showSyncStatus && (
              <span
                role="status"
                className={`planner-sync-pill ${
                  isMissionBusy
                    ? "is-busy"
                    : isMissionVerified
                      ? draftDirty
                        ? "is-dirty"
                        : "is-verified"
                      : isMissionDownloaded
                        ? "is-downloaded"
                        : isMissionFailed
                          ? "is-failed"
                          : ""
                }`}
                title={
                  isMissionVerified
                    ? draftDirty
                      ? "本地航线或航速已改动，需重新上传并校验后生效"
                      : `已逐项回读一致 · ${s.mission.draft?.waypoints.length ?? 0} 航点`
                    : s.mission.detail || undefined
                }
              >
                {isMissionBusy ? (
                  <>
                    <span>{stateText[s.mission.state] ?? s.mission.state}</span>
                    {s.mission.total > 0 && (
                      <>
                        <span className="planner-sync-count">
                          {s.mission.completed}/{s.mission.total}
                        </span>
                        <progress max={s.mission.total} value={s.mission.completed} />
                      </>
                    )}
                  </>
                ) : isMissionVerified ? (
                  draftDirty ? (
                    <>
                      <AlertCircle size={13} aria-hidden="true" />
                      <span>草稿已修改 · 待重传</span>
                    </>
                  ) : (
                    <>
                      <CheckCircle2 size={13} aria-hidden="true" />
                      <span>任务上传成功</span>
                    </>
                  )
                ) : isMissionDownloaded ? (
                  <>
                    <CheckCircle2 size={13} aria-hidden="true" />
                    <span>任务已下载</span>
                  </>
                ) : isMissionFailed ? (
                  <>
                    <AlertCircle size={13} aria-hidden="true" />
                    <span>传输失败</span>
                  </>
                ) : (
                  <span>{stateText[s.mission.state] ?? s.mission.state}</span>
                )}
              </span>
            )}
          </div>
          <div
            className="planner-toolbar-group"
            role="group"
            aria-label="现场航行控制"
          >
            <button
              disabled={!s.navigation.auto}
              title={s.navigation.auto_reason ?? undefined}
              onClick={() =>
                void send(
                  { type: "mode", mode: 10, confirmed: true },
                  `将无人船 ${s.telemetry.system_id} 切换至 AUTO，执行或继续当前${missionKindLabel[activeKind]}任务。`,
                )
              }
            >
              AUTO 执行 / 继续
            </button>
            <button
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
              LOITER 定点驻留
            </button>
            <button
              className="danger-outline"
              disabled={!s.navigation.hold}
              onClick={() =>
                void send(
                  { type: "stop_mission", confirmed: true },
                  "切换 HOLD 停止推进，同时停止采样及载荷输出。飞控保留当前任务进度。",
                )
              }
            >
              停止任务与采样
            </button>
          </div>
          <div
            className="planner-toolbar-group planner-draft-tools"
            role="group"
            aria-label="航线草稿"
          >
            <input
              ref={file}
              type="file"
              accept=".json,application/json"
              className="visually-hidden"
              aria-label="导入任务文件"
              onChange={(e) => {
                void importFile(e.target.files?.[0]);
                e.target.value = "";
              }}
            />
            {draft.waypoints.length >= 2 && (
              <button
                onClick={() => {
                  setDraft({
                    ...draft,
                    waypoints: [...draft.waypoints].reverse(),
                  });
                  setSelected(null);
                }}
                title="反转航点顺序"
              >
                <ArrowUpDown size={15} />
                反转
              </button>
            )}
            <button onClick={() => file.current?.click()}>
              <FileUp size={15} />
              导入
            </button>
            <button
              disabled={!draft.waypoints.length}
              onClick={() =>
                void saveText(
                  "usv-mission.json",
                  JSON.stringify(uploadDraft, null, 2),
                )
                  .then((p) => notify(`任务已导出：${p}`))
                  .catch((e) => notify(String(e), true))
              }
            >
              <FileDown size={15} />
              导出
            </button>
          </div>
        </div>
      </header>
      <div className="planner-content">
        <div className="planning-map">
          <MapView
            snapshot={s}
            preferences={preferences}
            waypoints={draft.waypoints}
            onLocationError={onLocationError}
            editing={isPolygonSurveyView ? false : editing}
            selectedWaypoint={activeSelected}
            onSelectWaypoint={setSelected}
            onAdd={add}
            onMove={(i, lat, lon) => update(i, { lat, lon })}
            surveyPolygon={
              activeKind === "underway_survey" ? surveyPlan.polygon : []
            }
            surveyTurnarounds={
              activeKind === "underway_survey" && surveyResult?.ok
                ? surveyResult.turnaroundSegments
                : []
            }
            surveyDrawingMode={isPolygonSurveyView ? surveyMode : "none"}
            denseRouteMode={activeKind === "underway_survey"}
            onPolygonAddVertex={addPolygonVertex}
            onPolygonMoveVertex={movePolygonVertex}
            onPolygonInsertVertex={insertPolygonVertex}
            onPolygonDeleteVertex={deletePolygonVertex}
            topLeftExtra={
              isPolygonSurveyView ? (
                <div className="planning-toggle planning-survey-tools">
                  <button
                    type="button"
                    className={
                      surveyMode === "draw_polygon" ? "active-tool" : ""
                    }
                    onClick={() => setSurveyMode("draw_polygon")}
                  >
                    <Pentagon size={13} />
                    绘制水域
                  </button>
                  <button
                    type="button"
                    disabled={surveyPlan.polygon.length < 3}
                    className={
                      surveyMode === "edit_polygon" ? "active-tool" : ""
                    }
                    onClick={() => setSurveyMode("edit_polygon")}
                  >
                    调整顶点
                  </button>
                  <button
                    type="button"
                    className={surveyMode === "none" ? "active-tool" : ""}
                    onClick={() => setSurveyMode("none")}
                  >
                    仅查看航线
                  </button>
                </div>
              ) : (
                <div className="planning-toggle">
                  <label>
                    <input
                      type="checkbox"
                      checked={editing}
                      onChange={(e) => setEditing(e.target.checked)}
                    />
                    地图编辑
                  </label>
                </div>
              )
            }
          />
        </div>
        <div className="plan-editor">
          <div className="mission-kind-bar">
            <div
              className="segmented mission-kind-tabs"
              role="tablist"
              aria-label="任务类型"
            >
              {(
                [
                  ["underway_survey", "连续走航"],
                  ["waypoint_sampling", "定点采样"],
                  ["navigation", "纯航行"],
                ] as const
              ).map(([kind, label]) => (
                <button
                  key={kind}
                  type="button"
                  role="tab"
                  aria-selected={activeKind === kind}
                  className={activeKind === kind ? "active" : ""}
                  onClick={() => switchKind(kind)}
                >
                  {label}
                </button>
              ))}
            </div>
            {downloadedNeedsKindHint && (
              <div className="download-kind-hint">
                <span>飞控回读含纯航点，可指派用途：</span>
                <button
                  type="button"
                  className="text-button"
                  onClick={() => switchKind("underway_survey")}
                >
                  设为连续走航
                </button>
                <button
                  type="button"
                  className="text-button"
                  onClick={() => switchKind("navigation")}
                >
                  设为纯航行
                </button>
              </div>
            )}
          </div>

          <div className="planner-speed-bar" aria-label="任务航速设置">
            <div className="planner-speed-head">
              <div className="planner-speed-title">
                <span>目标航速</span>
                <small className="muted">
                  {draft.speed_mps !== undefined
                    ? `${currentRatio}% · ${draft.speed_mps.toFixed(2)} m/s（随任务写入 178）`
                    : `沿用飞控 WP_SPEED（参考满速 ${referenceSpeed.toFixed(2)} m/s）`}
                  {estimatedThrottle !== null
                    ? ` · 约 ${estimatedThrottle}% 基准油门`
                    : ""}
                </small>
              </div>
              {draft.speed_mps !== undefined && (
                <button
                  type="button"
                  className="text-button"
                  onClick={() => {
                    const { speed_mps: _, ...rest } = draft;
                    setDraft(rest);
                  }}
                >
                  恢复默认
                </button>
              )}
            </div>
            <div className="planner-speed-controls">
              <div className="speed-ratio-chips" role="group" aria-label="航速满速比例预设">
                {SPEED_RATIO_PRESETS.map((pct) => {
                  const presetMps = speedFromRatio(pct, referenceSpeed);
                  const active =
                    draft.speed_mps !== undefined &&
                    Math.abs(draft.speed_mps - presetMps) < 0.015;
                  return (
                    <button
                      key={pct}
                      type="button"
                      className={active ? "active" : ""}
                      aria-pressed={active}
                      onClick={() =>
                        setDraft({ ...draft, speed_mps: presetMps })
                      }
                    >
                      {pct}%
                    </button>
                  );
                })}
              </div>
              <div className="speed-slider-input">
                <input
                  aria-label="任务航速比例（%）"
                  type="range"
                  min={20}
                  max={100}
                  step={5}
                  value={Math.min(100, Math.max(20, currentRatio))}
                  onChange={(e) => {
                    const ratio = e.target.valueAsNumber;
                    if (Number.isFinite(ratio)) {
                      setDraft({
                        ...draft,
                        speed_mps: speedFromRatio(ratio, referenceSpeed),
                      });
                    }
                  }}
                />
                <label className="speed-number-field">
                  <input
                    aria-label="任务目标航速（m/s）"
                    type="number"
                    min={0.1}
                    max={3.0}
                    step={0.05}
                    value={Number(estimatedSpeed.toFixed(2))}
                    onChange={(e) => {
                      const val = e.target.valueAsNumber;
                      if (Number.isFinite(val) && val >= 0.05 && val <= 20) {
                        setDraft({
                          ...draft,
                          speed_mps: Math.round(val * 100) / 100,
                        });
                      }
                    }}
                  />
                  <span>m/s</span>
                </label>
              </div>
            </div>
          </div>

          {activeKind === "underway_survey" && (
            <div className="underway-subtabs">
              <button
                type="button"
                className={underwayTab === "survey" ? "active" : ""}
                onClick={() => setUnderwayTab("survey")}
              >
                水域扫描
              </button>
              <button
                type="button"
                className={underwayTab === "waypoints" ? "active" : ""}
                onClick={() => setUnderwayTab("waypoints")}
              >
                航点明细 ({draft.waypoints.length})
              </button>
            </div>
          )}

          {isPolygonSurveyView ? (
            <div className="survey-panel">
              <div className="survey-block">
                <div className="survey-block-head">
                  <h2>水域范围 ({surveyPlan.polygon.length} 顶点)</h2>
                  <div className="button-row">
                    <button
                      type="button"
                      className="text-button"
                      onClick={() => {
                        const centerLat = hasVesselPos
                          ? vesselLat!
                          : draft.waypoints[0]?.lat ?? 25.314167;
                        const centerLon = hasVesselPos
                          ? vesselLon!
                          : draft.waypoints[0]?.lon ?? 110.412778;
                        const rect = createDefaultWaterPolygon(
                          centerLat,
                          centerLon,
                          80,
                          60,
                        );
                        setSurveyMode("edit_polygon");
                        applySurveyPlan({ ...surveyPlan, polygon: rect });
                      }}
                    >
                      <Square size={14} />
                      快速矩形
                    </button>
                    {surveyPlan.polygon.length > 0 && (
                      <button
                        type="button"
                        className="text-button"
                        onClick={() =>
                          applySurveyPlan({
                            ...surveyPlan,
                            polygon: surveyPlan.polygon.slice(0, -1),
                          })
                        }
                      >
                        <Undo2 size={14} />
                        撤销点
                      </button>
                    )}
                    {surveyPlan.polygon.length > 0 && (
                      <button
                        type="button"
                        className="text-button danger-text"
                        onClick={() => {
                          setSurveyMode("draw_polygon");
                          applySurveyPlan({ ...surveyPlan, polygon: [] });
                        }}
                      >
                        清空水域
                      </button>
                    )}
                  </div>
                </div>
                {surveyPlan.polygon.length < 3 && (
                  <p className="caption">
                    点击左侧地图依次添加至少 3 个顶点划定走航水域，或点击「快速矩形」生成可拖拽水区。
                  </p>
                )}
              </div>

              <div className="survey-block">
                <div className="survey-block-head">
                  <h2>扫描疏密与间距</h2>
                  <div className="density-presets" role="group" aria-label="航线疏密程度">
                    {(
                      [
                        ["dense", "密 5m"],
                        ["medium", "中 10m"],
                        ["sparse", "疏 20m"],
                      ] as const
                    ).map(([preset, text]) => (
                      <button
                        key={preset}
                        type="button"
                        className={`density-chip ${densityPreset === preset ? "active" : ""}`}
                        onClick={() =>
                          applySurveyPlan({
                            ...surveyPlan,
                            spacing_m: SURVEY_DENSITY_PRESETS[preset],
                          })
                        }
                      >
                        {text}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="survey-field-row">
                  <label className="survey-number-field">
                    <span>航线间距 (m)</span>
                    <input
                      aria-label="航线间距（米）"
                      type="number"
                      min={1}
                      max={200}
                      step={0.5}
                      value={surveyPlan.spacing_m}
                      onChange={(e) => {
                        const val = e.target.valueAsNumber;
                        if (Number.isFinite(val) && val >= 1 && val <= 200) {
                          applySurveyPlan({ ...surveyPlan, spacing_m: val });
                        }
                      }}
                    />
                  </label>
                  <input
                    aria-label="航线间距滑块"
                    type="range"
                    min={2}
                    max={50}
                    step={0.5}
                    value={Math.min(50, Math.max(2, surveyPlan.spacing_m))}
                    onChange={(e) =>
                      applySurveyPlan({
                        ...surveyPlan,
                        spacing_m: e.target.valueAsNumber,
                      })
                    }
                  />
                </div>

                <div className="survey-field-row">
                  <label className="survey-number-field">
                    <span>扫描角度 (°)</span>
                    <input
                      aria-label="扫描角度（度）"
                      type="number"
                      min={0}
                      max={359}
                      step={1}
                      value={surveyPlan.angle_deg}
                      onChange={(e) => {
                        const val = e.target.valueAsNumber;
                        if (Number.isFinite(val)) {
                          const normalized = ((Math.round(val) % 360) + 360) % 360;
                          applySurveyPlan({ ...surveyPlan, angle_deg: normalized });
                        }
                      }}
                    />
                  </label>
                  <input
                    aria-label="扫描角度滑块"
                    type="range"
                    min={0}
                    max={359}
                    step={1}
                    value={surveyPlan.angle_deg}
                    onChange={(e) =>
                      applySurveyPlan({
                        ...surveyPlan,
                        angle_deg: e.target.valueAsNumber,
                      })
                    }
                  />
                  <button
                    type="button"
                    className="text-button"
                    disabled={surveyPlan.polygon.length < 3}
                    onClick={() =>
                      applySurveyPlan({
                        ...surveyPlan,
                        angle_deg: longestEdgeAngleDeg(surveyPlan.polygon),
                      })
                    }
                    title="对齐水域最长边界方向，减少掉头次数"
                  >
                    <Compass size={14} />
                    沿最长边
                  </button>
                </div>
              </div>

              <div className="survey-block">
                <div className="survey-block-head">
                  <h2>岸线安全与入水点</h2>
                  <button
                    type="button"
                    className="text-button"
                    disabled={!hasVesselPos || surveyPlan.polygon.length < 3}
                    title={
                      hasVesselPos
                        ? "按当前无人船 GPS 选择最近入水角"
                        : "连接并获取有效 GPS 后可用"
                    }
                    onClick={() => {
                      if (!hasVesselPos) return;
                      const best = optimizeEntryCorner(surveyPlan, {
                        lat: vesselLat!,
                        lon: vesselLon!,
                      });
                      applySurveyPlan({ ...surveyPlan, entry_corner: best });
                    }}
                  >
                    就近船位
                  </button>
                </div>

                <div className="survey-safety-grid">
                  <label className="survey-number-field">
                    <span>
                      安全内缩 (m)
                      {wpRadius !== undefined && (
                        <small className="muted"> · WP_RADIUS {wpRadius}m</small>
                      )}
                    </span>
                    <input
                      aria-label="岸线安全内缩（米）"
                      type="number"
                      min={0}
                      max={100}
                      step={0.5}
                      value={surveyPlan.inward_margin_m}
                      onChange={(e) => {
                        const val = e.target.valueAsNumber;
                        if (Number.isFinite(val) && val >= 0 && val <= 100) {
                          applySurveyPlan({
                            ...surveyPlan,
                            inward_margin_m: val,
                          });
                        }
                      }}
                    />
                  </label>
                  <div className="corner-selector">
                    <span>入水起点角</span>
                    <div className="corner-grid" role="group" aria-label="入水起点角">
                      {ENTRY_CORNER_LABELS.map(({ key, label }) => (
                        <button
                          key={key}
                          type="button"
                          className={
                            surveyPlan.entry_corner === key ? "active" : ""
                          }
                          onClick={() =>
                            applySurveyPlan({ ...surveyPlan, entry_corner: key })
                          }
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="survey-checkboxes">
                  <label className="checkbox">
                    <input
                      type="checkbox"
                      checked={surveyPlan.alternate_transects}
                      onChange={(e) =>
                        applySurveyPlan({
                          ...surveyPlan,
                          alternate_transects: e.target.checked,
                        })
                      }
                    />
                    隔行扫描（增大掉头半径）
                  </label>
                  <label className="checkbox">
                    <input
                      type="checkbox"
                      checked={surveyPlan.refly_90_deg}
                      onChange={(e) =>
                        applySurveyPlan({
                          ...surveyPlan,
                          refly_90_deg: e.target.checked,
                        })
                      }
                    />
                    90° 十字交叉复扫
                  </label>
                </div>

                <details className="survey-advanced">
                  <summary>高级：QGC 外扩掉头</summary>
                  <div className="survey-advanced-body">
                    <label className="survey-number-field">
                      <span>外扩掉头距离 (m)</span>
                      <input
                        aria-label="外扩掉头距离（米）"
                        type="number"
                        min={0}
                        max={50}
                        step={1}
                        value={surveyPlan.turnaround_m}
                        onChange={(e) => {
                          const val = e.target.valueAsNumber;
                          if (Number.isFinite(val) && val >= 0 && val <= 50) {
                            applySurveyPlan({
                              ...surveyPlan,
                              turnaround_m: val,
                            });
                          }
                        }}
                      />
                    </label>
                    {surveyPlan.turnaround_m > 0 && (
                      <p className="survey-warning">
                        外扩掉头段（琥珀色虚线）会伸出划定水域边界，仅限开阔无岸线障碍水域使用。
                      </p>
                    )}
                  </div>
                </details>
              </div>

              <div className="survey-block survey-stats-block">
                {surveyResult === null ? (
                  <p className="caption">完成水域划定后自动计算测线条数与预计航程。</p>
                ) : !surveyResult.ok ? (
                  <p className="inline-error">{surveyResult.error}</p>
                ) : (
                  <>
                    <dl className="survey-stats-grid">
                      <div>
                        <dt>水域面积</dt>
                        <dd>{formatArea(surveyResult.stats.area_m2)}</dd>
                      </div>
                      <div>
                        <dt>扫描测线</dt>
                        <dd>{surveyResult.stats.transect_count} 条</dd>
                      </div>
                      <div>
                        <dt>预计航程</dt>
                        <dd>{Math.round(surveyResult.stats.total_distance_m)} m</dd>
                      </div>
                      <div>
                        <dt>航点数</dt>
                        <dd
                          className={
                            surveyResult.stats.exceeds_waypoint_limit
                              ? "danger-text"
                              : ""
                          }
                        >
                          {surveyResult.stats.waypoint_count} / {MAX_SURVEY_WAYPOINTS}
                        </dd>
                      </div>
                    </dl>
                    {surveyResult.stats.estimated_duration_s !== null && (
                      <p className="caption">
                        按当前目标航速（{estimatedSpeed.toFixed(2)} m/s，{currentRatio}%）预计航时约{" "}
                        {formatDuration(surveyResult.stats.estimated_duration_s)}。
                      </p>
                    )}
                    {surveyResult.stats.exceeds_waypoint_limit && (
                      <p className="inline-error">
                        航点数已超出飞控 {MAX_SURVEY_WAYPOINTS} 点上限，请增大航线间距或关闭十字交叉复扫。
                      </p>
                    )}
                  </>
                )}
              </div>
            </div>
          ) : (
            <>
              <div className="section-heading plan-editor-header">
                <div className="plan-editor-title">
                  <h2>
                    {activeKind === "waypoint_sampling"
                      ? "航点与采样"
                      : activeKind === "underway_survey"
                        ? "走航航点"
                        : "巡航航点"}
                  </h2>
                  {draft.waypoints.length > 0 && (
                    <span className="plan-count">
                      {draft.waypoints.length} 点
                      {activeKind === "waypoint_sampling" && samplingCount > 0
                        ? ` · ${samplingCount} 采样`
                        : ""}
                    </span>
                  )}
                </div>
                <div className="button-row">
                  {activeKind === "waypoint_sampling" &&
                    draft.waypoints.length > 0 && (
                      <button
                        type="button"
                        className="text-button"
                        onClick={() =>
                          setDraft({
                            ...draft,
                            waypoints: draft.waypoints.map((w) => ({
                              ...w,
                              sample: !allSampleChecked,
                            })),
                          })
                        }
                      >
                        {allSampleChecked ? "取消全选" : "全部采样"}
                      </button>
                    )}
                  {draft.waypoints.length > 0 && (
                    <button
                      className="text-button danger-text"
                      onClick={() => {
                        setDraft({ ...draft, waypoints: [] });
                        setSelected(null);
                      }}
                    >
                      清空
                    </button>
                  )}
                  <button
                    className="text-button"
                    onClick={() =>
                      add(
                        field(s, "latitude") ?? 25.314167,
                        field(s, "longitude") ?? 110.412778,
                      )
                    }
                  >
                    <Plus size={16} />
                    添加航点
                  </button>
                </div>
              </div>
              {activeKind === "underway_survey" &&
                surveyPlan.polygon.length >= 3 && (
                  <p className="waypoint-subnotice">
                    当前航点由水域扫描生成；增删或拖动单点后，切回「水域扫描」修改参数将重新生成覆盖航线。
                  </p>
                )}
              <div className="waypoint-list-scroll">
                {draft.waypoints.length > 0 ? (
                  <ol className="waypoint-list">
                    {draft.waypoints.map((w, i) => (
                      <li
                        key={i}
                        className={`waypoint-item ${activeSelected === i ? "selected-row" : ""}`}
                        onClick={() => setSelected(i)}
                        draggable
                        onDragStart={(e) =>
                          e.dataTransfer.setData("text/plain", String(i))
                        }
                        onDragOver={(e) => e.preventDefault()}
                        onDrop={(e) => {
                          e.preventDefault();
                          const from = Number(
                            e.dataTransfer.getData("text/plain"),
                          );
                          if (Number.isInteger(from)) move(from, i);
                        }}
                      >
                        <div className="waypoint-id-cell">
                          <GripVertical
                            size={13}
                            className="drag-grip"
                            aria-hidden="true"
                          />
                          <span
                            className={`waypoint-number ${w.sample ? "sampling" : ""}`}
                          >
                            {i + 1}
                          </span>
                        </div>
                        <div className="waypoint-body">
                          <div className="waypoint-coords">
                            <CoordinateInput
                              prefix="纬度"
                              ariaLabel={`航点 ${i + 1} 纬度`}
                              value={w.lat}
                              min={-90}
                              max={90}
                              onChange={(lat) => update(i, { lat })}
                            />
                            <CoordinateInput
                              prefix="经度"
                              ariaLabel={`航点 ${i + 1} 经度`}
                              value={w.lon}
                              min={-180}
                              max={180}
                              onChange={(lon) => update(i, { lon })}
                            />
                          </div>
                          <div className="waypoint-controls">
                            {activeKind === "waypoint_sampling" ? (
                              <>
                                <label className="checkbox waypoint-sample-toggle">
                                  <input
                                    aria-label={`航点 ${i + 1} 采样`}
                                    type="checkbox"
                                    checked={w.sample}
                                    onChange={(e) =>
                                      update(i, { sample: e.target.checked })
                                    }
                                  />
                                  定点采样
                                </label>
                                <label
                                  className={`waypoint-timeout ${w.sample ? "" : "is-disabled"}`}
                                  title="旧固件采样时限（秒）"
                                >
                                  <span
                                    className="waypoint-timeout-label"
                                    aria-hidden="true"
                                  >
                                    时限
                                  </span>
                                  <input
                                    aria-label={`航点 ${i + 1} 旧固件采样时限`}
                                    disabled={!w.sample}
                                    type="number"
                                    min="1"
                                    max="2048"
                                    step="1"
                                    value={w.timeout_s}
                                    onChange={(e) => {
                                      if (Number.isFinite(e.target.valueAsNumber))
                                        update(i, {
                                          timeout_s: e.target.valueAsNumber,
                                        });
                                    }}
                                  />
                                  <span
                                    className="waypoint-timeout-unit"
                                    aria-hidden="true"
                                  >
                                    秒
                                  </span>
                                </label>
                              </>
                            ) : (
                              <span className="caption">
                                {activeKind === "underway_survey"
                                  ? "连续走航航点（不驻留）"
                                  : "纯导航航点"}
                              </span>
                            )}
                            <div className="reorder">
                              <button
                                className="icon-button"
                                aria-label={`上移航点 ${i + 1}`}
                                disabled={i === 0}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  move(i, i - 1);
                                }}
                              >
                                <ArrowUp size={15} />
                              </button>
                              <button
                                className="icon-button"
                                aria-label={`下移航点 ${i + 1}`}
                                disabled={i === draft.waypoints.length - 1}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  move(i, i + 1);
                                }}
                              >
                                <ArrowDown size={15} />
                              </button>
                              <button
                                className="icon-button danger-text"
                                aria-label={`删除航点 ${i + 1}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setDraft({
                                    ...draft,
                                    waypoints: draft.waypoints.filter(
                                      (_, index) => index !== i,
                                    ),
                                  });
                                  if (selected === i) {
                                    setSelected(null);
                                  } else if (selected !== null && selected > i) {
                                    setSelected(selected - 1);
                                  }
                                }}
                              >
                                <Trash2 size={15} />
                              </button>
                            </div>
                          </div>
                        </div>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="empty-plan">
                    {activeKind === "waypoint_sampling"
                      ? "点击地图或添加航点，然后打开对应航点的定点采样开关。"
                      : activeKind === "underway_survey"
                        ? "可在「水域扫描」划定水域自动生成航线，或点击地图手动标绘折线航线。"
                        : "点击地图或添加航点，规划纯航行巡航路线（不触发自动采样）。"}
                  </p>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
