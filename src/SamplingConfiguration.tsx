import { useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Plus,
  RefreshCw,
  Save,
  Settings2,
  Trash2,
} from "lucide-react";
import { call, native, object, unpack } from "./backend";
import { PUMP_AXES, normalizeCalibrationAxes } from "./format";
import { isConfig } from "./RosConfigEditor";
import { controlArgs } from "./rosAccess";
import type { PumpAxis, Snapshot } from "./types";
import "./SamplingConfiguration.css";

const path = "/api/config";
const axes = PUMP_AXES;
type Axis = PumpAxis;
type Step = Record<string, unknown>;
type Sequence = { steps: Step[]; loop_count: number };
type Preflight = {
  oil_axis: Axis | null;
  separation_turns: number;
  separation_rpm: number;
};
type SurveyFinish = {
  survey_reaction_lag_s: number;
  survey_tail_flush_margin_s: number;
  survey_tail_flush_rpm: number;
};
type LabModeConfig = {
  enabled: boolean;
  data_source: "real" | "simulated";
  bypass_pid_wait: boolean;
};
type SamplingPayload = {
  sampling_sequence: Sequence;
  preflight: Preflight;
  hasPreflight: boolean;
  calibrationAxes: Axis[];
  hasCalibrationAxes: boolean;
  surveyFinish: SurveyFinish;
  hasSurveyFinish: boolean;
  labMode: LabModeConfig;
  hasLabMode: boolean;
};
type SavePayload = {
  sampling_sequence: Sequence;
  pump_settings?: { preflight: Preflight; calibration_axes?: Axis[] };
  mapping_profile?: SurveyFinish;
  lab_mode?: LabModeConfig;
};
type Draft = {
  steps: Step[];
  loops: string;
  infinite: boolean;
  calibrationAxes: Axis[];
  oilAxis: Axis | "";
  separationTurns: string;
  separationRpm: string;
  reactionLagS: string;
  tailFlushMarginS: string;
  tailFlushRpm: string;
  labEnabled: boolean;
  labDataSource: "real" | "simulated";
  labBypassPidWait: boolean;
};

const defaultPreflight: Preflight = {
  oil_axis: null,
  separation_turns: 0,
  separation_rpm: 5,
};
const defaultSurveyFinish: SurveyFinish = {
  survey_reaction_lag_s: 0,
  survey_tail_flush_margin_s: 5,
  survey_tail_flush_rpm: 0,
};
const defaultLabMode: LabModeConfig = {
  enabled: false,
  data_source: "simulated",
  bypass_pid_wait: true,
};

function readConfig(result: unknown): SamplingPayload {
  const root = object(unpack(result));
  const { steps, loop_count } = object(root.sampling_sequence);
  if (
    !Array.isArray(steps) ||
    !steps.every(isConfig) ||
    typeof loop_count !== "number" ||
    !Number.isInteger(loop_count) ||
    loop_count < 0
  ) {
    throw new Error("船端返回的采样配置无效");
  }
  const pumpSettings = isConfig(root.pump_settings) ? root.pump_settings : null;
  const hasCalibrationAxes = Boolean(
    pumpSettings && "calibration_axes" in pumpSettings,
  );
  const calibrationAxes = hasCalibrationAxes
    ? normalizeCalibrationAxes(pumpSettings?.calibration_axes)
    : [...axes];
  const rawLabMode = isConfig(root.lab_mode) ? root.lab_mode : null;
  const hasLabMode = Boolean(rawLabMode);
  const rawDataSource = String(rawLabMode?.data_source ?? "simulated")
    .trim()
    .toLowerCase();
  const labMode: LabModeConfig = rawLabMode
    ? {
        enabled: Boolean(rawLabMode.enabled),
        data_source: rawDataSource === "real" ? "real" : "simulated",
        bypass_pid_wait: rawLabMode.bypass_pid_wait !== false,
      }
    : { ...defaultLabMode };
  const rawPreflight =
    pumpSettings && isConfig(pumpSettings.preflight)
      ? pumpSettings.preflight
      : null;
  const rawMappingProfile = isConfig(root.mapping_profile)
    ? root.mapping_profile
    : null;
  const hasSurveyFinish = Boolean(
    rawMappingProfile &&
      ("survey_reaction_lag_s" in rawMappingProfile ||
        "survey_tail_flush_margin_s" in rawMappingProfile ||
        "survey_tail_flush_rpm" in rawMappingProfile),
  );
  const survey_reaction_lag_s =
    rawMappingProfile?.survey_reaction_lag_s ??
    defaultSurveyFinish.survey_reaction_lag_s;
  const survey_tail_flush_margin_s =
    rawMappingProfile?.survey_tail_flush_margin_s ??
    defaultSurveyFinish.survey_tail_flush_margin_s;
  const survey_tail_flush_rpm =
    rawMappingProfile?.survey_tail_flush_rpm ??
    defaultSurveyFinish.survey_tail_flush_rpm;
  if (
    typeof survey_reaction_lag_s !== "number" ||
    !Number.isFinite(survey_reaction_lag_s) ||
    survey_reaction_lag_s < 0 ||
    survey_reaction_lag_s > 600 ||
    typeof survey_tail_flush_margin_s !== "number" ||
    !Number.isFinite(survey_tail_flush_margin_s) ||
    survey_tail_flush_margin_s < 0 ||
    survey_tail_flush_margin_s > 120 ||
    typeof survey_tail_flush_rpm !== "number" ||
    !Number.isFinite(survey_tail_flush_rpm) ||
    survey_tail_flush_rpm < 0 ||
    (survey_tail_flush_rpm > 0 && survey_tail_flush_rpm < 0.1) ||
    survey_tail_flush_rpm > 20
  ) {
    throw new Error("船端返回的走航收尾推送参数无效");
  }
  const surveyFinish: SurveyFinish = {
    survey_reaction_lag_s,
    survey_tail_flush_margin_s,
    survey_tail_flush_rpm,
  };

  if (!rawPreflight) {
    return {
      sampling_sequence: { steps, loop_count },
      preflight: { ...defaultPreflight },
      hasPreflight: false,
      calibrationAxes,
      hasCalibrationAxes,
      surveyFinish,
      hasSurveyFinish,
      labMode,
      hasLabMode,
    };
  }
  const oil_axis =
    rawPreflight.oil_axis === undefined || rawPreflight.oil_axis === null
      ? null
      : typeof rawPreflight.oil_axis === "string" &&
          axes.includes(rawPreflight.oil_axis as Axis)
        ? (rawPreflight.oil_axis as Axis)
        : (() => {
            throw new Error("船端返回的油相泵轴无效");
          })();
  const separation_turns = rawPreflight.separation_turns ?? 0;
  const separation_rpm = rawPreflight.separation_rpm ?? 5;
  if (
    typeof separation_turns !== "number" ||
    !Number.isFinite(separation_turns) ||
    separation_turns < 0 ||
    separation_turns > 10 ||
    typeof separation_rpm !== "number" ||
    !Number.isFinite(separation_rpm) ||
    separation_rpm < 0.1 ||
    separation_rpm > 20
  ) {
    throw new Error("船端返回的油相间隔参数无效");
  }
  return {
    sampling_sequence: { steps, loop_count },
    preflight: { oil_axis, separation_turns, separation_rpm },
    hasPreflight: true,
    calibrationAxes,
    hasCalibrationAxes,
    surveyFinish,
    hasSurveyFinish,
    labMode,
    hasLabMode,
  };
}

function toDraft(payload: SamplingPayload): Draft {
  return {
    steps: payload.sampling_sequence.steps,
    loops: String(payload.sampling_sequence.loop_count || 1),
    infinite: payload.sampling_sequence.loop_count === 0,
    calibrationAxes: [...payload.calibrationAxes],
    oilAxis: payload.preflight.oil_axis ?? "",
    separationTurns: String(payload.preflight.separation_turns),
    separationRpm: String(payload.preflight.separation_rpm),
    reactionLagS: String(payload.surveyFinish.survey_reaction_lag_s),
    tailFlushMarginS: String(payload.surveyFinish.survey_tail_flush_margin_s),
    tailFlushRpm: String(payload.surveyFinish.survey_tail_flush_rpm),
    labEnabled: payload.labMode.enabled,
    labDataSource: payload.labMode.data_source,
    labBypassPidWait: payload.labMode.bypass_pid_wait,
  };
}

function configJSON(value: unknown) {
  return JSON.stringify(value, (_, entry: unknown) =>
    isConfig(entry)
      ? Object.fromEntries(
          Object.keys(entry)
            .sort()
            .map((key) => [key, entry[key]]),
        )
      : entry,
  );
}

function inputValue(value: unknown, fallback = "") {
  return typeof value === "number" || typeof value === "string"
    ? String(value)
    : fallback;
}

function nonnegative(value: unknown, integer = false) {
  const text = inputValue(value).trim();
  const number = Number(text);
  return (
    text !== "" &&
    Number.isFinite(number) &&
    number >= 0 &&
    (!integer || Number.isSafeInteger(number))
  );
}

function toSaveBody(draft: Draft, loaded: SamplingPayload): SavePayload {
  const loop_count = draft.infinite ? 0 : Number(draft.loops);
  if (!draft.infinite && (!Number.isSafeInteger(loop_count) || loop_count < 1))
    throw new Error("循环次数须为正整数");
  if (!draft.steps.length) throw new Error("至少添加一个采样步骤");
  const steps = draft.steps.map((step, index) => {
    if (!nonnegative(step.interval ?? 0, true))
      throw new Error(`步骤 ${index + 1} 的等待时间须为非负整数`);
    for (const axis of axes) {
      const pump = object(step[axis]);
      if (pump.enable !== "E") continue;
      if (
        !nonnegative(pump.speed ?? 0) ||
        (pump.continuous !== true && !nonnegative(pump.angle ?? 0))
      )
        throw new Error(`检查步骤 ${index + 1} 的 ${axis} 轴转速和角度`);
    }
    return { ...step, interval: Number(step.interval ?? 0) };
  });
  const turnsText = draft.separationTurns.trim();
  const separation_turns = Number(turnsText);
  if (
    turnsText === "" ||
    !Number.isFinite(separation_turns) ||
    separation_turns < 0 ||
    separation_turns > 10
  ) {
    throw new Error("油相间隔圈数须在 0 至 10 之间");
  }
  if (separation_turns > 0 && separation_turns < 0.01) {
    throw new Error("启用油相间隔时圈数至少为 0.01");
  }
  const oil_axis: Axis | null = draft.oilAxis ? draft.oilAxis : null;
  if (separation_turns > 0 && oil_axis === null) {
    throw new Error("启用油相间隔前请先选择油相泵轴");
  }
  const rpmText = draft.separationRpm.trim();
  const separation_rpm = Number(rpmText);
  if (
    rpmText === "" ||
    !Number.isFinite(separation_rpm) ||
    separation_rpm < 0.1 ||
    separation_rpm > 20
  ) {
    throw new Error("油相间隔转速须在 0.1 至 20 RPM 之间");
  }
  const lagText = draft.reactionLagS.trim();
  const survey_reaction_lag_s = Number(lagText);
  if (
    lagText === "" ||
    !Number.isFinite(survey_reaction_lag_s) ||
    survey_reaction_lag_s < 0 ||
    survey_reaction_lag_s > 600
  ) {
    throw new Error("走航反应滞后时长须在 0 至 600 秒之间");
  }
  if (survey_reaction_lag_s > 0 && oil_axis === null) {
    throw new Error("启用走航反应滞后推送前请先选择油相泵轴");
  }
  const marginText = draft.tailFlushMarginS.trim();
  const survey_tail_flush_margin_s = Number(marginText);
  if (
    marginText === "" ||
    !Number.isFinite(survey_tail_flush_margin_s) ||
    survey_tail_flush_margin_s < 0 ||
    survey_tail_flush_margin_s > 120
  ) {
    throw new Error("走航收尾额外裕量须在 0 至 120 秒之间");
  }
  const flushRpmText = draft.tailFlushRpm.trim();
  const survey_tail_flush_rpm = Number(flushRpmText);
  if (
    flushRpmText === "" ||
    !Number.isFinite(survey_tail_flush_rpm) ||
    survey_tail_flush_rpm < 0 ||
    (survey_tail_flush_rpm > 0 && survey_tail_flush_rpm < 0.1) ||
    survey_tail_flush_rpm > 20
  ) {
    throw new Error("走航收尾油相转速须为 0（沿用间隔转速）或 0.1 至 20 RPM");
  }
  const calibration_axes = axes.filter((axis) =>
    draft.calibrationAxes.includes(axis),
  );
  if (!calibration_axes.length) {
    throw new Error("至少选择一个归零参与轴");
  }
  const labMode: LabModeConfig = {
    enabled: draft.labEnabled,
    data_source: draft.labDataSource,
    bypass_pid_wait: draft.labBypassPidWait,
  };
  const preflight: Preflight = {
    oil_axis,
    separation_turns,
    separation_rpm,
  };
  const surveyFinish: SurveyFinish = {
    survey_reaction_lag_s,
    survey_tail_flush_margin_s,
    survey_tail_flush_rpm,
  };
  const includeCalibrationAxes =
    loaded.hasCalibrationAxes ||
    configJSON(calibration_axes) !== configJSON(loaded.calibrationAxes);
  const includePreflight =
    loaded.hasPreflight ||
    configJSON(preflight) !== configJSON(loaded.preflight);
  const includeSurveyFinish =
    loaded.hasSurveyFinish ||
    configJSON(surveyFinish) !== configJSON(loaded.surveyFinish);
  const includeLabMode =
    loaded.hasLabMode || configJSON(labMode) !== configJSON(loaded.labMode);
  const pumpSettingsBody: { preflight: Preflight; calibration_axes?: Axis[] } | undefined =
    includePreflight || includeCalibrationAxes
      ? {
          preflight,
          ...(includeCalibrationAxes ? { calibration_axes } : {}),
        }
      : undefined;
  return {
    sampling_sequence: { steps, loop_count },
    ...(pumpSettingsBody ? { pump_settings: pumpSettingsBody } : {}),
    ...(includeSurveyFinish ? { mapping_profile: surveyFinish } : {}),
    ...(includeLabMode ? { lab_mode: labMode } : {}),
  };
}

export function useSamplingConfig(s: Snapshot) {
  const system = s.link === "connected" ? s.telemetry.system_id : null;
  const vessel =
    system === null ? null : JSON.stringify([system, s.connection]);
  const [loaded, setLoaded] = useState<{
    vessel: string;
    payload: SamplingPayload;
  } | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [pending, setPending] = useState<SavePayload | null>(null);
  const [busy, setBusy] = useState<"read" | "save" | null>(null);
  const [notice, setNotice] = useState({ vessel, text: "", error: false });
  const ready = native && vessel !== null;
  const sameVessel = vessel !== null && loaded?.vessel === vessel;
  const visibleDraft = vessel === null || sameVessel ? draft : null;
  const dirty =
    draft !== null &&
    loaded !== null &&
    JSON.stringify(draft) !== JSON.stringify(toDraft(loaded.payload));

  function report(text = "", error = false) {
    setNotice({ vessel, text, error });
  }

  function request(method: "GET" | "POST", body?: unknown) {
    return call<unknown>("ros_control", {
      ...controlArgs("", method, path, body),
      transport: "mavlink",
      expectedSystem: system,
    });
  }

  function acceptRead(
    target: string,
    payload: SamplingPayload,
    sent: SavePayload | null,
    retain = false,
  ) {
    setLoaded({ vessel: target, payload });
    setPending(null);
    const verified =
      sent !== null &&
      (!sent.pump_settings ||
        (payload.hasPreflight &&
          configJSON(payload.preflight) ===
            configJSON(sent.pump_settings.preflight) &&
          (!sent.pump_settings.calibration_axes ||
            configJSON(payload.calibrationAxes) ===
              configJSON(sent.pump_settings.calibration_axes)))) &&
      (!sent.mapping_profile ||
        (payload.hasSurveyFinish &&
          configJSON(payload.surveyFinish) ===
            configJSON(sent.mapping_profile))) &&
      (!sent.lab_mode ||
        (payload.hasLabMode &&
          configJSON(payload.labMode) === configJSON(sent.lab_mode))) &&
      configJSON(payload.sampling_sequence) ===
        configJSON(sent.sampling_sequence);
    if (!retain || verified) setDraft(toDraft(payload));
    if (!sent) report("已读取船端配置");
    else if (verified) report("采样配置已保存并核对");
    else report("船端配置与草稿不同，草稿已保留", true);
  }

  async function read() {
    if (vessel === null || busy) return;
    setBusy("read");
    report();
    try {
      const payload = readConfig(await request("GET"));
      acceptRead(
        vessel,
        payload,
        sameVessel ? pending : null,
        sameVessel && dirty,
      );
    } catch (error) {
      report(String(error), true);
    } finally {
      setBusy(null);
    }
  }

  async function save() {
    if (vessel === null || !sameVessel || !draft || !loaded || busy || pending)
      return;
    let body: SavePayload;
    try {
      body = toSaveBody(draft, loaded.payload);
    } catch (error) {
      report((error as Error).message, true);
      return;
    }
    setPending(body);
    setBusy("save");
    report();
    try {
      await request("POST", body);
      acceptRead(vessel, readConfig(await request("GET")), body, true);
    } catch (error) {
      report(`保存结果待核对。请读取船端配置。 ${String(error)}`, true);
    } finally {
      setBusy(null);
    }
  }

  return {
    draft: visibleDraft,
    loadedCalibrationAxes: sameVessel && loaded?.payload.hasCalibrationAxes ? loaded.payload.calibrationAxes : null,
    ready,
    busy,
    notice:
      vessel === null || vessel === notice.vessel
        ? notice
        : { text: "", error: false },
    dirty,
    pending: Boolean(pending && (sameVessel || vessel === null)),
    read,
    save,
    edit(value: Draft) {
      setDraft(value);
      report();
    },
    discard() {
      if (!loaded) return;
      setDraft(toDraft(loaded.payload));
      report();
    },
  };
}

function PumpFields({
  axis,
  pump,
  edit,
}: {
  axis: (typeof axes)[number];
  pump: Record<string, unknown>;
  edit: (changes: Record<string, unknown>) => void;
}) {
  const enabled = pump.enable === "E";
  const continuous = pump.continuous === true;
  return (
    <fieldset className="sampling-pump">
      <legend>{axis} 轴</legend>
      <label className="checkbox">
        <input
          aria-label={`启用 ${axis} 轴`}
          type="checkbox"
          checked={enabled}
          onChange={(e) => edit({ enable: e.target.checked ? "E" : "D" })}
        />
        启用
      </label>
      {enabled && (
        <>
          <label className="ros-config-field">
            方向
            <select
              value={pump.direction === "B" ? "B" : "F"}
              onChange={(e) => edit({ direction: e.target.value })}
            >
              <option value="F">正转</option>
              <option value="B">反转</option>
            </select>
          </label>
          <label className="ros-config-field">
            转速（RPM）
            <input
              type="number"
              min="0"
              step="any"
              value={inputValue(pump.speed, "5")}
              onChange={(e) => edit({ speed: e.target.value })}
            />
          </label>
          {continuous ? (
            <span className="caption">连续转动</span>
          ) : (
            <label className="ros-config-field">
              角度（°）
              <input
                type="number"
                min="0"
                step="any"
                value={inputValue(pump.angle, "0")}
                onChange={(e) => edit({ angle: e.target.value })}
              />
            </label>
          )}
        </>
      )}
    </fieldset>
  );
}

export default function SamplingConfiguration({
  config,
}: {
  config: ReturnType<typeof useSamplingConfig>;
}) {
  const [selected, setSelected] = useState(0);
  const {
    draft,
    ready,
    busy,
    notice,
    dirty,
    pending,
    read,
    save,
    edit,
    discard,
  } = config;
  const steps = draft?.steps ?? [];
  const index = Math.min(selected, steps.length - 1);
  const step = steps[index];
  const editable = ready && !busy && !pending;

  function setSteps(steps: Step[]) {
    if (draft) edit({ ...draft, steps });
  }
  function editStep(changes: Step) {
    setSteps(
      steps.map((item, i) => (i === index ? { ...item, ...changes } : item)),
    );
  }
  function moveStep(offset: number) {
    const next = index + offset;
    const ordered = [...steps];
    [ordered[index], ordered[next]] = [ordered[next], ordered[index]];
    setSteps(ordered);
    setSelected(next);
  }

  return (
    <section
      id="sampling-config"
      className="sampling-config"
      aria-labelledby="sampling-config-title"
    >
      <div className="section-heading">
        <h2 id="sampling-config-title">
          <Settings2 size={18} />
          采样配置
        </h2>
        <div className="sampling-config-actions">
          {dirty && draft && !pending && (
            <button
              type="button"
              className="text-button"
              disabled={!!busy}
              onClick={discard}
            >
              放弃修改
            </button>
          )}
          <button
            type="button"
            disabled={!ready || !!busy}
            onClick={() => void read()}
          >
            <RefreshCw size={15} />
            {busy === "read" ? "读取中" : "读取船端配置"}
          </button>
          <button
            type="button"
            className="primary"
            disabled={!editable || !draft || !dirty}
            onClick={() => void save()}
          >
            <Save size={15} />
            {busy === "save" ? "保存并核对中" : "保存采样配置"}
          </button>
        </div>
      </div>
      <p className="caption">
        通过 MAVLink 数传读写。保存的设置在下一次采样开始时生效。
      </p>
      {!ready && (
        <p className="caption">连接数传并收到飞控心跳后可读取和保存。</p>
      )}
      {ready && !draft && !busy && !notice.text && (
        <p className="caption">读取船端配置后即可编辑。</p>
      )}
      {dirty && draft && !pending && !busy && (
        <p className="caption">有未保存的修改。</p>
      )}
      {pending && !busy && !notice.text && (
        <p className="caption">请读取船端配置，核对上次保存结果。</p>
      )}
      {notice.text && (
        <p
          className={notice.error ? "inline-error" : "caption"}
          role={notice.error ? "alert" : "status"}
        >
          {notice.text}
        </p>
      )}
      {draft && (
        <fieldset className="sampling-config-form" disabled={!editable}>
          <div className="sampling-loop">
            <label className="ros-config-field">
              循环次数
              <input
                type="number"
                min="1"
                step="1"
                value={draft.infinite ? "" : draft.loops}
                disabled={draft.infinite}
                onChange={(e) => edit({ ...draft, loops: e.target.value })}
              />
            </label>
            <label className="checkbox">
              <input
                type="checkbox"
                checked={draft.infinite}
                onChange={(e) => edit({ ...draft, infinite: e.target.checked })}
              />
              无限循环
            </label>
          </div>
          <div className="sampling-preflight">
            <label className="ros-config-field">
              油相泵轴
              <select
                value={draft.oilAxis}
                onChange={(e) =>
                  edit({ ...draft, oilAxis: e.target.value as Axis | "" })
                }
              >
                <option value="">未选择</option>
                {axes.map((axis) => (
                  <option key={axis} value={axis}>
                    {axis} 轴
                  </option>
                ))}
              </select>
            </label>
            <label className="ros-config-field">
              油相间隔圈数
              <input
                type="number"
                min="0"
                max="10"
                step="0.1"
                title="0 圈跳过，支持 0.01 至 10 圈"
                value={draft.separationTurns}
                onChange={(e) =>
                  edit({ ...draft, separationTurns: e.target.value })
                }
              />
            </label>
            <label className="ros-config-field">
              油相间隔转速（RPM）
              <input
                type="number"
                min="0.1"
                max="20"
                step="0.1"
                value={draft.separationRpm}
                onChange={(e) =>
                  edit({ ...draft, separationRpm: e.target.value })
                }
              />
            </label>
            <span className="caption">
              0 圈跳过；启动前由油相泵按设定圈数和转速运行
            </span>
          </div>
          <div className="sampling-preflight">
            <label className="ros-config-field">
              走航反应滞后时长（秒）
              <input
                type="number"
                min="0"
                max="600"
                step="0.1"
                value={draft.reactionLagS}
                onChange={(e) =>
                  edit({ ...draft, reactionLagS: e.target.value })
                }
              />
            </label>
            <label className="ros-config-field">
              走航收尾额外裕量（秒）
              <input
                type="number"
                min="0"
                max="120"
                step="0.1"
                value={draft.tailFlushMarginS}
                onChange={(e) =>
                  edit({ ...draft, tailFlushMarginS: e.target.value })
                }
              />
            </label>
            <label className="ros-config-field">
              走航收尾油相转速（RPM）
              <input
                type="number"
                min="0"
                max="20"
                step="0.1"
                title="0 表示沿用油相间隔转速"
                value={draft.tailFlushRpm}
                onChange={(e) =>
                  edit({ ...draft, tailFlushRpm: e.target.value })
                }
              />
            </label>
            <span className="caption">
              {Number(draft.reactionLagS) > 0
                ? `走航结束原地停船并完成当前循环后，仅运行油相泵推送 ${(
                    Number(draft.reactionLagS) +
                    Math.max(0, Number(draft.tailFlushMarginS) || 0)
                  ).toFixed(1)} 秒；转速 0 沿用间隔转速`
                : "0 秒跳过；大于 0 时走航结束原地停船并完成当前循环后仅运行油相泵将尾部液滴推至检测窗"}
            </span>
          </div>
          <div className="sampling-preflight">
            <div className="sampling-axis-picker">
              <span>默认归零参与轴</span>
              <div className="sampling-axis-checks" role="group" aria-label="默认归零参与轴">
                {axes.map((axis) => {
                  const checked = draft.calibrationAxes.includes(axis);
                  return (
                    <label key={axis} className="checkbox">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) => {
                          const next = e.target.checked
                            ? axes.filter((item) => item === axis || draft.calibrationAxes.includes(item))
                            : draft.calibrationAxes.filter((item) => item !== axis);
                          edit({ ...draft, calibrationAxes: next });
                        }}
                      />
                      {axis} 轴
                    </label>
                  );
                })}
              </div>
            </div>
            <span className="caption">
              取消未安装电机的空置轴（如 X 轴），避免归零触发 SENSOR_ERR
            </span>
          </div>
          <div className="sampling-preflight">
            <label className="checkbox">
              <input
                type="checkbox"
                checked={draft.labEnabled}
                onChange={(e) =>
                  edit({ ...draft, labEnabled: e.target.checked })
                }
              />
              启用实验模式（lab_mode）
            </label>
            <label className="ros-config-field">
              实验数据源
              <select
                value={draft.labDataSource}
                onChange={(e) =>
                  edit({
                    ...draft,
                    labDataSource: e.target.value === "real" ? "real" : "simulated",
                  })
                }
              >
                <option value="real">真机硬件数据（real）</option>
                <option value="simulated">模拟数据（simulated）</option>
              </select>
            </label>
            <label className="checkbox">
              <input
                type="checkbox"
                checked={draft.labBypassPidWait}
                onChange={(e) =>
                  edit({ ...draft, labBypassPidWait: e.target.checked })
                }
              />
              实验手动单采跳过 PID 等待
            </label>
            {draft.labEnabled && draft.labDataSource === "simulated" ? (
              <p className="payload-mode-notice" role="status">
                注意：当前为模拟数据源（simulated），走航 31015 将跳过真实泵组与预准备直接完成。实船或真机预准备测试请关闭实验模式，或切为真机硬件数据（real）。
              </p>
            ) : (
              <span className="caption">
                实船走航建议关闭实验模式；仅台架虚拟航行时按需开启
              </span>
            )}
          </div>
          <div className="sampling-steps">
            <div className="sampling-step-list">
              <h3>采样步骤</h3>
              {steps.length > 0 && (
                <ol>
                  {steps.map((item, i) => (
                    <li key={i}>
                      <button
                        type="button"
                        aria-pressed={i === index}
                        onClick={() => setSelected(i)}
                      >
                        <span>{i + 1}</span>
                        {inputValue(item.name).trim() || "未命名步骤"}
                      </button>
                    </li>
                  ))}
                </ol>
              )}
              <button
                type="button"
                onClick={() => {
                  setSteps([...steps, { name: "新步骤", interval: 0 }]);
                  setSelected(steps.length);
                }}
              >
                <Plus size={15} />
                添加步骤
              </button>
            </div>
            {step && (
              <div className="sampling-step-detail">
                <div className="sampling-step-fields">
                  <label className="ros-config-field">
                    步骤名称
                    <input
                      value={inputValue(step.name)}
                      onChange={(e) => editStep({ name: e.target.value })}
                    />
                  </label>
                  <label className="ros-config-field">
                    完成后等待（毫秒）
                    <input
                      type="number"
                      min="0"
                      step="1"
                      value={inputValue(step.interval, "0")}
                      onChange={(e) => editStep({ interval: e.target.value })}
                    />
                  </label>
                  <div className="sampling-config-actions">
                    <button
                      type="button"
                      aria-label="上移步骤"
                      title="上移步骤"
                      disabled={index === 0}
                      onClick={() => moveStep(-1)}
                    >
                      <ArrowUp size={15} />
                    </button>
                    <button
                      type="button"
                      aria-label="下移步骤"
                      title="下移步骤"
                      disabled={index === steps.length - 1}
                      onClick={() => moveStep(1)}
                    >
                      <ArrowDown size={15} />
                    </button>
                    <button
                      type="button"
                      aria-label="删除步骤"
                      title="删除步骤"
                      onClick={() => {
                        setSteps(steps.filter((_, i) => i !== index));
                        setSelected(Math.max(0, index - 1));
                      }}
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                </div>
                <div className="sampling-pump-grid">
                  {axes.map((axis) => (
                    <PumpFields
                      key={axis}
                      axis={axis}
                      pump={object(step[axis])}
                      edit={(changes) => {
                        editStep({
                          [axis]: {
                            direction: "F",
                            speed: "5",
                            angle: "0",
                            ...object(step[axis]),
                            ...changes,
                          },
                        });
                      }}
                    />
                  ))}
                </div>
              </div>
            )}
          </div>
        </fieldset>
      )}
    </section>
  );
}
