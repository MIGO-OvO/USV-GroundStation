import type { ParamEntry } from "./types";

export interface QuickParamOption {
  value: number;
  label: string;
}

export interface QuickParamSpec {
  name: string;
  label: string;
  unit?: string;
  description: string;
  options?: QuickParamOption[];
  min?: number;
  max?: number;
  step?: number;
  rebootRequired?: boolean;
}

export interface QuickParamGroup {
  id: string;
  title: string;
  items: QuickParamSpec[];
}

export const QUICK_PARAM_GROUPS: QuickParamGroup[] = [
  {
    id: "loiter",
    title: "驻留与采样",
    items: [
      {
        name: "LOIT_USV_MODE",
        label: "水面 LOITER 控制律",
        description:
          "设为 0 时无需重启/重刷即可立即切回原版 ArduRover LOITER；设为 1 使用 USV 平滑驻留。",
        options: [
          { value: 0, label: "0 · 原版 ArduRover LOITER（水面热回退）" },
          { value: 1, label: "1 · USV 平滑差速驻留（默认）" },
        ],
      },
      {
        name: "LOIT_RADIUS",
        label: "驻留基准半径",
        unit: "m",
        description: "建议为采样航点预留 ≥ 3.5 × LOIT_RADIUS 的岸线与障碍物净空。",
        min: 0.2,
        max: 100,
        step: 0.1,
      },
      {
        name: "LOIT_SPEED_GAIN",
        label: "驻留距离速度增益",
        description: "外圈拉回速度对距离误差的比例增益，数值越大拉回越快。",
        min: 0,
        max: 10,
        step: 0.05,
      },
      {
        name: "LOIT_TYPE",
        label: "驻留朝向策略",
        description: "控制驻留点在船尾时是否允许倒车拉回。",
        options: [
          { value: 0, label: "0 · 自动前后（含迟滞倒车）" },
          { value: 1, label: "1 · 仅转向后前进" },
          { value: 2, label: "2 · 仅倒车" },
        ],
      },
    ],
  },
  {
    id: "navigation",
    title: "航行控制",
    items: [
      {
        name: "CRUISE_SPEED",
        label: "巡航速度",
        unit: "m/s",
        description:
          "巡航速度定标参考，与 CRUISE_THROTTLE 共同决定速度-油门前馈比例（非 AUTO 航速上限）。",
        min: 0,
        max: 20,
        step: 0.1,
      },
      {
        name: "CRUISE_THROTTLE",
        label: "巡航基准油门",
        unit: "%",
        description: "对应巡航速度的前馈基准油门百分比。",
        min: 0,
        max: 100,
        step: 1,
      },
      {
        name: "WP_SPEED",
        label: "航点航行速度",
        unit: "m/s",
        description:
          "AUTO 航段默认目标航速（非零有效，建议设为满速基准如 1.2 m/s；设为 0 时将钳制到 0.05 m/s 而非 CRUISE_SPEED）。",
        min: 0,
        max: 20,
        step: 0.1,
      },
      {
        name: "WP_RADIUS",
        label: "航点到达半径",
        unit: "m",
        description: "触发航点到达判定的位置半径。",
        min: 0.1,
        max: 100,
        step: 0.1,
      },
    ],
  },
  {
    id: "hull",
    title: "船体与推进",
    items: [
      {
        name: "FRAME_CLASS",
        label: "车船构型",
        description: "USV 无人船必须保持 2 (Boat)，更改后需重启飞控生效。",
        options: [
          { value: 0, label: "0 · 未定义" },
          { value: 1, label: "1 · Rover" },
          { value: 2, label: "2 · Boat（无人船）" },
          { value: 3, label: "3 · BalanceBot" },
        ],
        rebootRequired: true,
      },
      {
        name: "MOT_THR_MIN",
        label: "最小输出油门死区",
        unit: "%",
        description: "低速微调时的推进器最小启动油门门槛。",
        min: 0,
        max: 50,
        step: 1,
      },
      {
        name: "MOT_THR_MAX",
        label: "电机最大输出功率上限",
        unit: "%",
        description:
          "推进器全局最大油门/功率上限（同时限制直行与转向混控余量，日常建议保持 80–100%）。",
        min: 10,
        max: 100,
        step: 1,
      },
      {
        name: "ATC_SPEED_P",
        label: "速度闭环 P 增益",
        description: "纵向速度控制器比例项。",
        min: 0,
        max: 5,
        step: 0.01,
      },
      {
        name: "ATC_STR_RAT_P",
        label: "转向角速率 P 增益",
        description: "偏航角速率内环比例增益。",
        min: 0,
        max: 5,
        step: 0.01,
      },
    ],
  },
];

export const QUICK_PARAM_NAMES = QUICK_PARAM_GROUPS.flatMap((group) =>
  group.items.map((item) => item.name),
);

export const QUICK_PARAM_MAP: Record<string, QuickParamSpec> = Object.fromEntries(
  QUICK_PARAM_GROUPS.flatMap((group) =>
    group.items.map((item) => [item.name, item]),
  ),
);

const INTEGER_TYPES = new Set([
  "UINT8",
  "INT8",
  "UINT16",
  "INT16",
  "UINT32",
  "INT32",
  "UINT64",
  "INT64",
]);

export function isIntegerParamType(paramType: string): boolean {
  return INTEGER_TYPES.has(paramType.toUpperCase());
}

export function formatParamValue(value: number, paramType: string): string {
  if (!Number.isFinite(value)) return "—";
  if (isIntegerParamType(paramType)) return String(Math.round(value));
  const rounded = Number(value.toPrecision(6));
  return String(rounded);
}

export function paramPrefix(name: string): string {
  const idx = name.indexOf("_");
  return idx > 0 ? name.slice(0, idx) : "其他";
}

export function isValidParamName(raw: string): boolean {
  const trimmed = raw.trim().toUpperCase();
  return /^[A-Z0-9_]{1,16}$/.test(trimmed);
}

export function isRebootParam(name: string): boolean {
  const upper = name.trim().toUpperCase();
  if (QUICK_PARAM_MAP[upper]?.rebootRequired) return true;
  return /^(FRAME_CLASS|SERVO\d+_FUNCTION|SERIAL\d+_PROTOCOL|EK3_|BRD_|ARMING_|INS_|COMPASS_)/.test(
    upper,
  );
}

export function formatParamFile(
  items: ParamEntry[],
  systemId: number | null,
): string {
  const header = [
    `# ArduPilot parameters exported by USV GroundStation`,
    `# sysid: ${systemId ?? "unknown"}`,
    `# count: ${items.length}`,
  ];
  const lines = [...items]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((item) => `${item.name},${formatParamValue(item.value, item.param_type)}`);
  return [...header, ...lines].join("\n") + "\n";
}

export function parseParamFile(text: string): {
  entries: { name: string; value: number }[];
  skipped: number;
} {
  const byName = new Map<string, number>();
  let skipped = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) continue;
    const match = line.match(/^([A-Za-z0-9_]{1,16})\s*[,;\s]\s*([^\s#;]+).*$/);
    if (!match) {
      skipped += 1;
      continue;
    }
    const name = match[1].toUpperCase();
    const value = Number(match[2]);
    if (!Number.isFinite(value)) {
      skipped += 1;
      continue;
    }
    byName.set(name, value);
  }
  const entries = Array.from(byName.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => ({ name, value }));
  return { entries, skipped };
}
