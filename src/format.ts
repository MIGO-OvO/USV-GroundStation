import type {
  Snapshot,
  PumpAxis,
  RequestRecord,
  MissionDraft,
  MissionKind,
  SurveyEntryCorner,
  SurveyPlan,
} from "./types";
import { recordingName } from "./recording";

export function field(s: Snapshot, name: string): number | null {
  const f = s.telemetry.fields[name];
  return f && s.now_ms - f.received_ms <= 3000 ? f.value : null;
}
export const number = (
  value: number | null | undefined,
  digits = 1,
  suffix = "",
) =>
  value == null || !Number.isFinite(value)
    ? "未更新"
    : `${value.toLocaleString("zh-CN", { minimumFractionDigits: digits, maximumFractionDigits: digits })}${suffix}`;
export const modes: Record<number, string> = {
  0: "MANUAL",
  1: "ACRO",
  3: "STEERING",
  4: "HOLD",
  5: "LOITER",
  6: "FOLLOW",
  7: "SIMPLE",
  10: "AUTO",
  11: "RTL",
  12: "SMART RTL",
  15: "GUIDED",
  16: "初始化",
};
export const statuses: Record<number, string> = {
  0: "空闲",
  1: "采样中",
  2: "检测中",
  3: "设备异常",
  4: "归零校准",
  5: "航行中",
  6: "已到航点",
  7: "保持位置",
  8: "自动化准备",
  9: "采样完成",
  10: "恢复航线",
  11: "采样已暂停",
  12: "已停止",
  13: "已取消",
  14: "走航检测",
};
export const commands: Record<number, string> = {
  31010: "点采样",
  31011: "停止采样及输出",
  31012: "暂停采样",
  31013: "恢复采样",
  31014: "归零校准",
  31015: "启动走航",
  31016: "停止走航",
  31017: "设置分光基线",
  31018: "启动分光采集",
  31019: "停止分光采集",
};
export function isTaskCommand(command: number): boolean {
  return command === 31010 || command === 31014 || command === 31015;
}
export const mavResultText: Record<number, string> = {
  0: "ACCEPTED",
  1: "TEMPORARILY_REJECTED",
  2: "DENIED",
  3: "UNSUPPORTED",
  4: "FAILED",
  5: "IN_PROGRESS",
  6: "CANCELLED",
};
export const stateText: Record<string, string> = {
  created: "已创建",
  sent: "已发送",
  accepted: "已接单",
  executing: "执行中",
  succeeded: "已成功",
  failed: "失败",
  cancelled: "已取消",
  unknown: "状态未知",
  confirmed: "状态已确认",
  idle: "未传输",
  uploading: "正在上传",
  awaiting_count: "等待任务数量",
  reading: "逐项回读",
  verified: "回读一致",
  downloaded: "下载完成",
};
export const missionKindLabel: Record<MissionKind, string> = {
  underway_survey: "连续走航采样",
  waypoint_sampling: "航点定点采样",
  navigation: "纯航行",
};
export function effectiveMissionKind(draft: MissionDraft): MissionKind {
  if (draft.kind) return draft.kind;
  if (draft.survey && draft.survey.polygon.length >= 3) {
    return "underway_survey";
  }
  return "waypoint_sampling";
}
export const PUMP_AXES: readonly PumpAxis[] = ["X", "Y", "Z", "A"];
export function normalizeCalibrationAxes(value: unknown): PumpAxis[] {
  const rawList = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split("")
      : [];
  const chosen = new Set<PumpAxis>();
  for (const item of rawList) {
    if (typeof item !== "string") continue;
    const upper = item.trim().toUpperCase();
    if (PUMP_AXES.includes(upper as PumpAxis)) {
      chosen.add(upper as PumpAxis);
    }
  }
  const ordered = PUMP_AXES.filter((axis) => chosen.has(axis));
  return ordered.length ? ordered : [...PUMP_AXES];
}
export function encodeCalibrationAxesMask(axes?: readonly PumpAxis[]): number {
  const normalized = normalizeCalibrationAxes(axes);
  return normalized.reduce((mask, axis) => {
    const bit = PUMP_AXES.indexOf(axis);
    return bit >= 0 ? mask | (1 << bit) : mask;
  }, 0);
}
export function formatCalibrationAxes(axes?: readonly PumpAxis[]): string {
  return normalizeCalibrationAxes(axes).join(" / ");
}
export const PREFLIGHT_STEPS = [
  { key: "spectro_start", label: "启动分光" },
  { key: "checking", label: "检查设备" },
  { key: "homing", label: "泵组归零" },
  { key: "compensating", label: "管路补偿" },
  { key: "separating", label: "油相分离" },
  { key: "injection", label: "进样准备" },
  { key: "spectro_wait", label: "分光与基线" },
  { key: "verifying", label: "信号校验" },
  { key: "complete", label: "走航就绪" },
] as const;
export const preflightPhaseNames: Record<string, string> = {
  spectro_start: "启动分光",
  checking: "检查设备",
  homing: "泵组归零",
  compensating: "管路补偿",
  separating: "油相分离",
  injection: "进样准备",
  spectro_wait: "等待分光基线",
  verifying: "检查分光信号",
  complete: "准备完成",
  idle: "待机",
  cancelled: "已取消",
};
export function activeTaskRequest(s: Snapshot): RequestRecord | undefined {
  return [...s.requests]
    .reverse()
    .find(
      (r) =>
        !r.retired &&
        r.generation === s.telemetry.generation &&
        r.clock_id === s.clock_id &&
        ["accepted", "executing"].includes(r.state) &&
        r.timeline.at(-1)?.clock_id === s.clock_id &&
        s.now_ms - r.timeline.at(-1)!.at_ms <= 6000 &&
        [31010, 31014, 31015].includes(r.command),
    );
}
export function surveyFinish(s: Snapshot) {
  if (!s.payload_online) return null;
  const r = [...s.requests].reverse().find((r) => r.command === 31015);
  if (!r || r.retired || r.state !== "executing" || r.clock_id !== s.clock_id ||
      r.generation !== s.telemetry.generation || r.event?.phase !== "progress") return null;
  const phase = r.event.drain_phase ?? r.event.state;
  if (phase !== "flushing_oil" && phase !== "draining_loop") return null;
  const seconds = r.event.flush_remaining_s;
  const known = typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0;
  const last = [...r.timeline].reverse().find((stage) => stage.name === "progress" && stage.clock_id === s.clock_id);
  const age = last ? Math.max(0, s.now_ms - last.at_ms) : Infinity;
  let timing = "";
  if (phase === "draining_loop") {
    if (known && seconds > 0) timing = `随后推送 ${Math.ceil(seconds)} 秒`;
  } else if (!known || age > 5000) {
    timing = "等待船端更新";
  } else {
    const left = Math.max(0, Math.ceil(seconds - age / 1000));
    timing = left > 0
      ? `剩余 ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`
      : "等待停泵确认";
  }
  const mode = field(s, "mode");
  const loiter = mode === 5 ? "LOITER 驻留" : mode === 4 ? "HOLD · 无位置保持" : "驻留未确认";
  return { phase, timing, loiter };
}
export function requestLabel(r: RequestRecord) {
  if (r.command === 31015 && r.event?.phase === "terminal" && r.event.outcome === "succeeded" &&
      ["mission_complete", "survey_completed"].includes(r.event.reason)) return "走航已结束";
  return r.command === 31015 && r.event?.outcome === "succeeded" && !r.retired
    ? "走航采集中"
    : stateText[r.state];
}
export function requestReason(r: RequestRecord): string {
  if (!["failed", "unknown", "cancelled"].includes(r.state)) return "";
  const reason = r.event?.reason?.trim() || "";
  if (reason.startsWith("Manual pump stop could not be confirmed"))
    return "未收到停泵确认，已保留手动模式。请执行全泵停止并核对设备状态。";
  if (r.cleanup_failed)
    return `设备输出未确认停止，请立即核查。${reason}`;
  if (/pump manual mode (is )?enabled/i.test(reason))
    return "船端仍处于手动模式。请在「设置 → 手动泵控」确认停泵并退出手动模式。";
  if (reason === "spectrometer_not_ready")
    return "分光信号或基线未就绪，请检查分光采集和基线。";
  if (reason === "command_lane_busy") return "船端正在处理其他指令。";
  if (reason === "transport_session_lost") return "数传连接已中断，请重新读取设备状态。";
  if (reason.startsWith("Invalid automation configuration"))
    return "采样配置无效，请检查采样步骤和泵参数。";
  if (r.state === "unknown" && !reason) return "请重读载荷状态，确认设备是否已执行。";
  return reason;
}
export function requestFeedback(r: RequestRecord) {
  const reason = requestReason(r);
  return `${commands[r.command] ?? `命令 ${r.command}`}：${requestLabel(r)}${reason ? ` · ${reason}` : ""}`;
}
export const DEFAULT_NOMINAL_FULL_SPEED_MPS = 1.2;
export const MIN_MISSION_SPEED_MPS = 0.05;
export const MAX_MISSION_SPEED_MPS = 20.0;
export const SPEED_RATIO_PRESETS = [30, 50, 70, 100] as const;

export function resolveReferenceSpeedMps(
  wpSpeed?: number | null,
  cruiseSpeed?: number | null,
): number {
  if (
    wpSpeed != null &&
    Number.isFinite(wpSpeed) &&
    wpSpeed > MIN_MISSION_SPEED_MPS
  ) {
    return wpSpeed;
  }
  if (
    cruiseSpeed != null &&
    Number.isFinite(cruiseSpeed) &&
    cruiseSpeed > MIN_MISSION_SPEED_MPS &&
    cruiseSpeed <= 3.0
  ) {
    return cruiseSpeed;
  }
  return DEFAULT_NOMINAL_FULL_SPEED_MPS;
}

export function speedFromRatio(
  ratioPct: number,
  referenceMps: number,
): number {
  const raw = referenceMps * (ratioPct / 100);
  return Math.max(
    MIN_MISSION_SPEED_MPS,
    Math.min(3.0, Math.round(raw * 100) / 100),
  );
}

export function ratioFromSpeed(
  speedMps: number,
  referenceMps: number,
): number {
  if (!Number.isFinite(referenceMps) || referenceMps <= 0) return 100;
  return Math.max(1, Math.min(200, Math.round((speedMps / referenceMps) * 100)));
}

export function estimateThrottlePercent(
  speedMps: number,
  cruiseSpeed?: number | null,
  cruiseThrottle?: number | null,
): number | null {
  if (
    !Number.isFinite(speedMps) ||
    cruiseSpeed == null ||
    cruiseThrottle == null ||
    !Number.isFinite(cruiseSpeed) ||
    !Number.isFinite(cruiseThrottle) ||
    cruiseSpeed <= MIN_MISSION_SPEED_MPS ||
    cruiseThrottle <= 0
  ) {
    return null;
  }
  return Math.max(
    0,
    Math.min(100, Math.round((speedMps / cruiseSpeed) * cruiseThrottle)),
  );
}

export function time(unix: number) {
  return unix
    ? new Date(unix).toLocaleTimeString("zh-CN", { hour12: false })
    : "等待更新";
}
export function parseMission(text: string): MissionDraft {
  const value: unknown = JSON.parse(text);
  if (
    value === null ||
    typeof value !== "object" ||
    !("version" in value) ||
    value.version !== 1 ||
    !("waypoints" in value) ||
    !Array.isArray(value.waypoints)
  )
    throw new Error("任务格式需为 version=1 和 waypoints 数组");
  if (value.waypoints.length > 500) throw new Error("航点不能超过 500 个");
  const waypoints = value.waypoints.map((raw: unknown) => {
    if (raw === null || typeof raw !== "object")
      throw new Error("航点格式无效");
    const p = raw as Record<string, unknown>;
    if (
      typeof p.lat !== "number" ||
      typeof p.lon !== "number" ||
      !Number.isFinite(p.lat) ||
      !Number.isFinite(p.lon) ||
      Math.abs(p.lat) > 90 ||
      Math.abs(p.lon) > 180
    )
      throw new Error("航点坐标无效");
    if (
      typeof p.sample !== "boolean" ||
      typeof p.timeout_s !== "number" ||
      !Number.isInteger(p.timeout_s) ||
      p.timeout_s < 1 ||
      p.timeout_s > 2048 ||
      typeof p.altitude !== "number" ||
      !Number.isFinite(p.altitude)
    )
      throw new Error("航点采样参数无效");
    let wpSpeed: number | undefined;
    if ("speed_mps" in p && p.speed_mps !== undefined) {
      if (
        typeof p.speed_mps !== "number" ||
        !Number.isFinite(p.speed_mps) ||
        p.speed_mps < MIN_MISSION_SPEED_MPS ||
        p.speed_mps > MAX_MISSION_SPEED_MPS
      ) {
        throw new Error("航点速度参数无效");
      }
      wpSpeed = Math.round(p.speed_mps * 1000) / 1000;
    }
    return {
      lat: p.lat,
      lon: p.lon,
      sample: p.sample,
      timeout_s: p.timeout_s,
      altitude: p.altitude,
      ...(wpSpeed !== undefined ? { speed_mps: wpSpeed } : {}),
    };
  });
  if ("name" in value && typeof value.name !== "string")
    throw new Error("任务名称应为文本");
  const name =
    "name" in value && typeof value.name === "string" && value.name.trim()
      ? recordingName(value.name)
      : undefined;
  let kind: MissionKind | undefined;
  if ("kind" in value && value.kind !== undefined) {
    if (
      value.kind !== "underway_survey" &&
      value.kind !== "waypoint_sampling" &&
      value.kind !== "navigation"
    ) {
      throw new Error("任务类型无效");
    }
    kind = value.kind;
  }
  let speedMps: number | undefined;
  if ("speed_mps" in value && value.speed_mps !== undefined) {
    if (
      typeof value.speed_mps !== "number" ||
      !Number.isFinite(value.speed_mps) ||
      value.speed_mps < MIN_MISSION_SPEED_MPS ||
      value.speed_mps > MAX_MISSION_SPEED_MPS
    ) {
      throw new Error("任务目标航速参数无效");
    }
    speedMps = Math.round(value.speed_mps * 1000) / 1000;
  }
  let survey: SurveyPlan | undefined;
  if ("survey" in value && value.survey !== undefined) {
    if (value.survey === null || typeof value.survey !== "object") {
      throw new Error("水域扫描配置无效");
    }
    const raw = value.survey as Record<string, unknown>;
    if (!Array.isArray(raw.polygon)) throw new Error("水域多边形格式无效");
    const polygon = raw.polygon.map((pt: unknown) => {
      if (pt === null || typeof pt !== "object")
        throw new Error("水域顶点格式无效");
      const g = pt as Record<string, unknown>;
      if (
        typeof g.lat !== "number" ||
        typeof g.lon !== "number" ||
        !Number.isFinite(g.lat) ||
        !Number.isFinite(g.lon) ||
        Math.abs(g.lat) > 90 ||
        Math.abs(g.lon) > 180
      ) {
        throw new Error("水域顶点坐标无效");
      }
      return { lat: g.lat, lon: g.lon };
    });
    const corners: SurveyEntryCorner[] = [
      "top_left",
      "top_right",
      "bottom_left",
      "bottom_right",
    ];
    if (
      typeof raw.spacing_m !== "number" ||
      !Number.isFinite(raw.spacing_m) ||
      raw.spacing_m < 1 ||
      raw.spacing_m > 500 ||
      typeof raw.angle_deg !== "number" ||
      !Number.isFinite(raw.angle_deg) ||
      typeof raw.inward_margin_m !== "number" ||
      !Number.isFinite(raw.inward_margin_m) ||
      raw.inward_margin_m < 0 ||
      raw.inward_margin_m > 200 ||
      typeof raw.turnaround_m !== "number" ||
      !Number.isFinite(raw.turnaround_m) ||
      raw.turnaround_m < 0 ||
      raw.turnaround_m > 100 ||
      typeof raw.entry_corner !== "string" ||
      !corners.includes(raw.entry_corner as SurveyEntryCorner) ||
      typeof raw.alternate_transects !== "boolean" ||
      typeof raw.refly_90_deg !== "boolean"
    ) {
      throw new Error("水域扫描参数无效");
    }
    survey = {
      polygon,
      spacing_m: raw.spacing_m,
      angle_deg: raw.angle_deg,
      inward_margin_m: raw.inward_margin_m,
      turnaround_m: raw.turnaround_m,
      entry_corner: raw.entry_corner as SurveyEntryCorner,
      alternate_transects: raw.alternate_transects,
      refly_90_deg: raw.refly_90_deg,
    };
  }
  if (
    (kind === "underway_survey" || kind === "navigation") &&
    waypoints.some((w) => w.sample)
  ) {
    throw new Error("连续走航与纯航行任务不能包含航点定点采样项");
  }
  return {
    version: 1,
    waypoints,
    ...(name ? { name } : {}),
    ...(kind ? { kind } : {}),
    ...(speedMps !== undefined ? { speed_mps: speedMps } : {}),
    ...(survey ? { survey } : {}),
  };
}
