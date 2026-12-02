import { useEffect, useMemo, useRef, useState } from "react";
import {
  Download,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Upload,
} from "lucide-react";
import type { Notify, ParamEntry, ParamWriteRecord, SendIntent, Snapshot } from "./types";
import { call, native, saveText } from "./backend";
import { field } from "./format";
import {
  QUICK_PARAM_GROUPS,
  QUICK_PARAM_MAP,
  QUICK_PARAM_NAMES,
  formatParamFile,
  formatParamValue,
  isIntegerParamType,
  isRebootParam,
  isValidParamName,
  paramPrefix,
  parseParamFile,
} from "./fcuParamsCatalog";
import "./FcuParams.css";

type ParamView = "quick" | "all" | "diff";

interface DiffEntry {
  name: string;
  target: number;
}

function writeChipClass(state: ParamWriteRecord["state"]): string {
  switch (state) {
    case "confirmed":
      return "state succeeded";
    case "rejected":
      return "state failed";
    case "unknown":
      return "state unknown";
    default:
      return "state accepted";
  }
}

function writeStateLabel(state: ParamWriteRecord["state"]): string {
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

function summaryChip(s: Snapshot, loadedCount: number): { cls: string; text: string } {
  const ps = s.params;
  if (ps.state === "syncing") {
    return {
      cls: "state accepted",
      text: ps.total > 0 ? `同步中 ${ps.received}/${ps.total}` : "同步中",
    };
  }
  if (s.link !== "connected") {
    return {
      cls: loadedCount > 0 ? "state unknown" : "state",
      text: loadedCount > 0 ? `连接已断开（缓存 ${loadedCount} 项）` : "未连接",
    };
  }
  if (ps.stale) {
    return {
      cls: "state unknown",
      text: `缓存已过期（${loadedCount} 项）`,
    };
  }
  if (ps.state === "ready") {
    return { cls: "state succeeded", text: `已同步 ${loadedCount} 项` };
  }
  if (ps.state === "partial") {
    return {
      cls: "state unknown",
      text:
        ps.total > 0
          ? `部分同步 ${ps.received}/${ps.total}`
          : `部分已读 ${loadedCount} 项`,
    };
  }
  if (ps.state === "error") {
    return { cls: "state failed", text: ps.detail || "同步失败" };
  }
  if (loadedCount > 0) {
    return { cls: "state accepted", text: `已读取 ${loadedCount} 项` };
  }
  return { cls: "state", text: "未同步" };
}

export default function FcuParams({
  s,
  send,
  notify,
}: {
  s: Snapshot;
  send: SendIntent;
  notify: Notify;
}) {
  const [view, setView] = useState<ParamView>("quick");
  const [allItems, setAllItems] = useState<ParamEntry[]>(() => s.params.quick);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [search, setSearch] = useState("");
  const [prefix, setPrefix] = useState("ALL");
  const [onlyModified, setOnlyModified] = useState(false);
  const [visibleLimit, setVisibleLimit] = useState(150);
  const [diffFile, setDiffFile] = useState<{
    fileName: string;
    entries: DiffEntry[];
  } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  // Pull full parameter list from Rust engine on revision advance; fall back to
  // snapshot.params.quick when running in browser preview / component tests.
  useEffect(() => {
    const fallback = Array.isArray(s.params.quick) ? s.params.quick : [];
    if (!native || s.params.revision === 0) {
      setAllItems(fallback);
      return;
    }
    let active = true;
    void call<ParamEntry[]>("station_params")
      .then((list) => {
        if (active) setAllItems(Array.isArray(list) ? list : fallback);
      })
      .catch(() => {
        if (active) setAllItems(fallback);
      });
    return () => {
      active = false;
    };
  }, [s.params.revision, s.params.quick]);

  // Clear local draft automatically when a write is confirmed for that param.
  const latestWrite = s.params.pending_write ?? s.params.recent_writes[0] ?? null;
  useEffect(() => {
    if (latestWrite?.state === "confirmed") {
      setDrafts((prev) => {
        if (!(latestWrite.name in prev)) return prev;
        const next = { ...prev };
        delete next[latestWrite.name];
        return next;
      });
    }
  }, [latestWrite?.id, latestWrite?.state, latestWrite?.name]);

  const itemMap = useMemo(() => {
    const map: Record<string, ParamEntry> = {};
    for (const item of allItems) map[item.name] = item;
    for (const q of s.params.quick) {
      if (!(q.name in map) || q.updated_ms > map[q.name].updated_ms) {
        map[q.name] = q;
      }
    }
    return map;
  }, [allItems, s.params.quick]);

  const mergedItems = useMemo(
    () => Object.values(itemMap).sort((a, b) => a.name.localeCompare(b.name)),
    [itemMap],
  );

  const missingQuickSet = useMemo(
    () => new Set(s.params.missing_quick),
    [s.params.missing_quick],
  );

  const prefixes = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of mergedItems) {
      const p = paramPrefix(item.name);
      counts.set(p, (counts.get(p) ?? 0) + 1);
    }
    return Array.from(counts.entries()).sort(([a], [b]) => a.localeCompare(b));
  }, [mergedItems]);

  const normalizedSearch = search.trim().toUpperCase();
  const canOnDemandRead =
    s.link === "connected" &&
    isValidParamName(normalizedSearch) &&
    !(normalizedSearch in itemMap);

  const filteredAll = useMemo(() => {
    const q = search.trim().toUpperCase();
    return mergedItems.filter((item) => {
      if (prefix !== "ALL" && paramPrefix(item.name) !== prefix) return false;
      if (onlyModified && !(item.name in drafts)) return false;
      if (!q) return true;
      const spec = QUICK_PARAM_MAP[item.name];
      return (
        item.name.includes(q) ||
        (spec ? spec.label.toUpperCase().includes(q) : false)
      );
    });
  }, [mergedItems, prefix, onlyModified, drafts, search]);

  const visibleAll = filteredAll.slice(0, visibleLimit);

  const diffRows = useMemo(() => {
    if (!diffFile) return [];
    return diffFile.entries
      .map((entry) => {
        const current = itemMap[entry.name];
        const currentVal = current?.value ?? null;
        const paramType = current?.param_type ?? "REAL32";
        const differs =
          currentVal === null ||
          (isIntegerParamType(paramType)
            ? Math.round(currentVal) !== Math.round(entry.target)
            : Math.abs(currentVal - entry.target) > 1e-4);
        return {
          ...entry,
          current,
          currentVal,
          paramType,
          differs,
        };
      })
      .filter((row) => row.differs);
  }, [diffFile, itemMap]);

  const connected = s.link === "connected";
  const writeBusy = Boolean(s.params.pending_write);
  const chip = summaryChip(s, mergedItems.length);
  const syncPercent =
    s.params.total > 0
      ? Math.min(100, Math.round((s.params.received / s.params.total) * 100))
      : undefined;

  function currentDisplay(name: string): string {
    const item = itemMap[name];
    if (!item) return "";
    return formatParamValue(item.value, item.param_type);
  }

  function draftValue(name: string): string {
    return name in drafts ? drafts[name] : currentDisplay(name);
  }

  function parseCandidate(name: string, rawText: string): number | null {
    const trimmed = rawText.trim();
    if (!trimmed) return null;
    const val = Number(trimmed);
    if (!Number.isFinite(val)) return null;
    const pType = itemMap[name]?.param_type ?? "REAL32";
    if (isIntegerParamType(pType) && !Number.isInteger(val)) return null;
    return val;
  }

  function isModified(name: string): boolean {
    if (!(name in drafts)) return false;
    const candidate = parseCandidate(name, drafts[name]);
    if (candidate === null) return false;
    const current = itemMap[name];
    if (!current) return true;
    return isIntegerParamType(current.param_type)
      ? Math.round(current.value) !== Math.round(candidate)
      : Math.abs(current.value - candidate) > 1e-6;
  }

  function setDraft(name: string, raw: string) {
    const baseline = currentDisplay(name);
    setDrafts((prev) => {
      if (baseline && raw === baseline) {
        if (!(name in prev)) return prev;
        const next = { ...prev };
        delete next[name];
        return next;
      }
      return { ...prev, [name]: raw };
    });
  }

  function clearDraft(name: string) {
    setDrafts((prev) => {
      if (!(name in prev)) return prev;
      const next = { ...prev };
      delete next[name];
      return next;
    });
  }

  async function requestWrite(name: string, rawText: string) {
    const parsed = parseCandidate(name, rawText);
    if (parsed === null) {
      notify(`参数 ${name} 数值格式无效`, true);
      return;
    }
    const existing = itemMap[name];
    const oldText = existing
      ? formatParamValue(existing.value, existing.param_type)
      : "未知";
    const newText = formatParamValue(
      parsed,
      existing?.param_type ?? "REAL32",
    );
    const warnings: string[] = [];
    if (field(s, "armed") === 1) {
      warnings.push(
        "注意：当前飞控已解锁，常规控制参数将在写入后立即生效，请确认水面安全。",
      );
    }
    if (isRebootParam(name)) {
      warnings.push(
        "注意：该参数通常需要重启飞控后生效，不建议在水面航行中修改。",
      );
    }
    const prompt = [
      `将无人船 ${s.telemetry.system_id ?? "?"} 的参数 ${name} 从 ${oldText} 修改为 ${newText}。`,
      ...warnings,
    ].join(" ");
    await send(
      { type: "set_param", name, value: parsed, confirmed: true },
      prompt,
    );
  }

  async function exportParams() {
    if (mergedItems.length === 0) return;
    const content = formatParamFile(mergedItems, s.telemetry.system_id);
    const stamp = new Date()
      .toISOString()
      .replace(/[-:T]/g, "")
      .slice(0, 14);
    const filename = `usv-sys${s.telemetry.system_id ?? "0"}-${stamp}.param`;
    try {
      const saved = await saveText(filename, content);
      notify(`已导出 ${mergedItems.length} 项参数 -> ${saved}`);
    } catch (e) {
      notify(String(e), true);
    }
  }

  async function handleImportFile(file: File | undefined) {
    if (!file) return;
    try {
      const text = await file.text();
      const { entries, skipped } = parseParamFile(text);
      if (entries.length === 0) {
        notify("所选参数文件未包含有效条目", true);
        return;
      }
      setDiffFile({
        fileName: file.name,
        entries: entries.map((entry) => ({
          name: entry.name,
          target: entry.value,
        })),
      });
      setView("diff");
      notify(
        skipped > 0
          ? `已解析 ${entries.length} 项参数（跳过 ${skipped} 行无效内容）`
          : `已加载 ${entries.length} 项文件参数用于对比`,
      );
    } catch (e) {
      notify(String(e), true);
    } finally {
      if (fileInput.current) fileInput.current.value = "";
    }
  }

  return (
    <section id="settings-fcu-params" className="fcu-params">
      <div className="fcu-params-head">
        <h2>
          <SlidersHorizontal size={19} />
          飞控参数
        </h2>
        <span className={chip.cls}>{chip.text}</span>
      </div>

      <div className="fcu-params-actions">
        <button
          type="button"
          className={
            connected && s.params.state === "idle" && mergedItems.length === 0
              ? "primary"
              : undefined
          }
          disabled={!connected}
          onClick={() =>
            void send({ type: "read_params", names: QUICK_PARAM_NAMES })
          }
        >
          <RefreshCw size={15} />
          读取常用参数
        </button>
        <button
          type="button"
          disabled={!connected || s.params.state === "syncing"}
          onClick={() => void send({ type: "sync_params" })}
        >
          <RefreshCw size={15} />
          {s.params.state === "syncing" ? "同步中…" : "同步全部参数"}
        </button>
        <button
          type="button"
          disabled={mergedItems.length === 0}
          onClick={() => void exportParams()}
        >
          <Download size={15} />
          导出 .param
        </button>
        <button
          type="button"
          onClick={() => fileInput.current?.click()}
        >
          <Upload size={15} />
          导入对比
        </button>
        <input
          ref={fileInput}
          type="file"
          accept=".param,.parm,.txt"
          hidden
          aria-label="导入飞控参数文件"
          onChange={(e) => void handleImportFile(e.target.files?.[0])}
        />
      </div>

      {s.params.state === "syncing" && (
        <progress
          className="fcu-params-progress"
          value={syncPercent}
          max={syncPercent !== undefined ? 100 : undefined}
          aria-label="飞控参数同步进度"
        />
      )}

      {(s.params.stale || (!connected && mergedItems.length > 0)) && (
        <div className="fcu-params-banner" role="status">
          当前显示断开前的飞控参数缓存，数值仅供参考；重新连接飞控并读取后可修改写入。
        </div>
      )}

      {s.params.state === "partial" && s.params.detail && (
        <div className="fcu-params-banner" role="status">
          {s.params.detail}；可通过“同步全部参数”或“读取”补齐缺失项。
        </div>
      )}

      {latestWrite && (
        <div className="fcu-write-strip" aria-live="polite">
          <div className="fcu-write-latest">
            <span className={writeChipClass(latestWrite.state)}>
              {writeStateLabel(latestWrite.state)}
            </span>
            <code>{latestWrite.name}</code>
            <span>
              {latestWrite.old_value !== null
                ? formatParamValue(latestWrite.old_value, latestWrite.param_type)
                : "—"}{" "}
              {"->"}{" "}
              {formatParamValue(
                latestWrite.target_value,
                latestWrite.param_type,
              )}
              {latestWrite.actual_value !== null &&
                `（回读 ${formatParamValue(latestWrite.actual_value, latestWrite.param_type)}）`}
            </span>
            <span className="muted">{latestWrite.detail}</span>
          </div>
          {s.params.recent_writes.length > 1 && (
            <details className="fcu-write-history">
              <summary>
                最近写入记录（{s.params.recent_writes.length} 条）
              </summary>
              <ul>
                {s.params.recent_writes.map((rec) => (
                  <li key={rec.id}>
                    <span className={writeChipClass(rec.state)}>
                      {writeStateLabel(rec.state)}
                    </span>
                    <code>{rec.name}</code>
                    <span>{rec.detail}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}

      <div className="fcu-params-bar">
        <div className="segmented" role="tablist" aria-label="飞控参数视图">
          <button
            type="button"
            role="tab"
            aria-selected={view === "quick"}
            className={view === "quick" ? "active" : ""}
            onClick={() => setView("quick")}
          >
            常用参数
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === "all"}
            className={view === "all" ? "active" : ""}
            onClick={() => setView("all")}
          >
            全部参数（{mergedItems.length}）
          </button>
          {diffFile && (
            <button
              type="button"
              role="tab"
              aria-selected={view === "diff"}
              className={view === "diff" ? "active" : ""}
              onClick={() => setView("diff")}
            >
              导入对比（{diffRows.length}）
            </button>
          )}
        </div>
        <span className="caption">
          所有参数修改经 MAVLink PARAM_SET 写入 Flash 并回读校验，仅显示飞控真实值。
        </span>
      </div>

      {view === "quick" && (
        <div className="fcu-quick-groups">
          {QUICK_PARAM_GROUPS.map((group) => (
            <div key={group.id} className="fcu-quick-group">
              <h3>{group.title}</h3>
              <div className="fcu-quick-list">
                {group.items.map((spec) => {
                  const entry = itemMap[spec.name];
                  const isMissing = !entry && missingQuickSet.has(spec.name);
                  const currentText = entry
                    ? formatParamValue(entry.value, entry.param_type) +
                      (spec.unit ? ` ${spec.unit}` : "")
                    : isMissing
                      ? "当前固件无此参数"
                      : "未读取";
                  const val = draftValue(spec.name);
                  const modified = isModified(spec.name);
                  const canWrite =
                    connected &&
                    !writeBusy &&
                    !isMissing &&
                    parseCandidate(spec.name, val) !== null &&
                    (entry ? modified : val.trim().length > 0);
                  const inputLabel = `${spec.name} ${spec.label}`;
                  return (
                    <div key={spec.name} className="fcu-quick-row">
                      <div className="fcu-quick-meta">
                        <div className="fcu-quick-title">
                          <strong>{spec.label}</strong>
                          <code className="fcu-param-code">{spec.name}</code>
                          {entry && (
                            <span className="fcu-param-type">
                              {entry.param_type}
                            </span>
                          )}
                        </div>
                        <small className="caption">{spec.description}</small>
                      </div>

                      <div className="fcu-quick-current">
                        <span>飞控当前值</span>
                        <span
                          className={
                            isMissing
                              ? "state unknown"
                              : entry
                                ? "fcu-param-code"
                                : "muted"
                          }
                        >
                          {currentText}
                        </span>
                      </div>

                      <div className="fcu-quick-input">
                        {spec.options ? (
                          <select
                            aria-label={inputLabel}
                            value={val}
                            disabled={!connected || isMissing}
                            onChange={(e) =>
                              setDraft(spec.name, e.target.value)
                            }
                          >
                            {!val && <option value="">未读取</option>}
                            {val &&
                              !spec.options.some(
                                (o) => String(o.value) === val,
                              ) && (
                                <option value={val}>当前自定义值：{val}</option>
                              )}
                            {spec.options.map((opt) => (
                              <option
                                key={opt.value}
                                value={String(opt.value)}
                              >
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <>
                            <input
                              type="number"
                              aria-label={inputLabel}
                              value={val}
                              min={spec.min}
                              max={spec.max}
                              step={spec.step ?? "any"}
                              placeholder={entry ? undefined : "未读取"}
                              disabled={!connected || isMissing}
                              onChange={(e) =>
                                setDraft(spec.name, e.target.value)
                              }
                            />
                            {spec.unit && (
                              <span className="fcu-param-unit">
                                {spec.unit}
                              </span>
                            )}
                          </>
                        )}
                      </div>

                      <div className="fcu-quick-actions">
                        <button
                          type="button"
                          className={canWrite ? "primary" : undefined}
                          disabled={!canWrite}
                          onClick={() => void requestWrite(spec.name, val)}
                        >
                          写入
                        </button>
                        {spec.name in drafts && (
                          <button
                            type="button"
                            aria-label={`还原 ${spec.name}`}
                            onClick={() => clearDraft(spec.name)}
                          >
                            <RotateCcw size={14} />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}

      {view === "all" && (
        <>
          <div className="fcu-all-toolbar">
            <input
              type="search"
              className="fcu-all-search"
              aria-label="搜索飞控参数"
              placeholder="按参数名或中文说明搜索，例如 LOIT_USV_MODE"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setVisibleLimit(150);
              }}
            />
            <select
              className="fcu-all-prefix"
              aria-label="参数前缀筛选"
              value={prefix}
              onChange={(e) => {
                setPrefix(e.target.value);
                setVisibleLimit(150);
              }}
            >
              <option value="ALL">全部前缀（{mergedItems.length}）</option>
              {prefixes.map(([p, count]) => (
                <option key={p} value={p}>
                  {p}（{count}）
                </option>
              ))}
            </select>
            <label className="checkbox">
              <input
                type="checkbox"
                checked={onlyModified}
                onChange={(e) => setOnlyModified(e.target.checked)}
              />
              仅看修改
            </label>
            {canOnDemandRead && (
              <button
                type="button"
                onClick={() =>
                  void send({ type: "read_params", names: [normalizedSearch] })
                }
              >
                读取 {normalizedSearch}
              </button>
            )}
          </div>

          {visibleAll.length === 0 ? (
            <p className="caption">
              {mergedItems.length === 0
                ? "尚未同步飞控参数，可点击上方“同步全部参数”或“读取常用参数”。"
                : "没有匹配的参数条目。"}
            </p>
          ) : (
            <>
              <div className="fcu-params-table-wrap">
                <table className="fcu-params-table">
                  <thead>
                    <tr>
                      <th>参数名</th>
                      <th>类型</th>
                      <th>当前值</th>
                      <th>目标值</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleAll.map((item) => {
                      const spec = QUICK_PARAM_MAP[item.name];
                      const val = draftValue(item.name);
                      const modified = isModified(item.name);
                      const canWrite =
                        connected &&
                        !writeBusy &&
                        modified &&
                        parseCandidate(item.name, val) !== null;
                      return (
                        <tr
                          key={item.name}
                          className={item.name in drafts ? "dirty" : undefined}
                        >
                          <td>
                            <code className="fcu-param-code">{item.name}</code>
                            {spec && <small>{spec.label}</small>}
                          </td>
                          <td>
                            <span className="fcu-param-type">
                              {item.param_type}
                            </span>
                          </td>
                          <td className="fcu-param-code">
                            {formatParamValue(item.value, item.param_type)}
                          </td>
                          <td>
                            <div className="fcu-table-input">
                              {spec?.options ? (
                                <select
                                  aria-label={`编辑 ${item.name}`}
                                  value={val}
                                  disabled={!connected}
                                  onChange={(e) =>
                                    setDraft(item.name, e.target.value)
                                  }
                                >
                                  {spec.options.map((opt) => (
                                    <option
                                      key={opt.value}
                                      value={String(opt.value)}
                                    >
                                      {opt.label}
                                    </option>
                                  ))}
                                </select>
                              ) : (
                                <input
                                  type="number"
                                  step="any"
                                  aria-label={`编辑 ${item.name}`}
                                  value={val}
                                  disabled={!connected}
                                  onChange={(e) =>
                                    setDraft(item.name, e.target.value)
                                  }
                                />
                              )}
                            </div>
                          </td>
                          <td>
                            <div className="fcu-row-actions">
                              <button
                                type="button"
                                className={canWrite ? "primary" : undefined}
                                disabled={!canWrite}
                                onClick={() =>
                                  void requestWrite(item.name, val)
                                }
                              >
                                写入
                              </button>
                              <button
                                type="button"
                                disabled={!connected}
                                aria-label={`重读 ${item.name}`}
                                onClick={() =>
                                  void send({
                                    type: "read_params",
                                    names: [item.name],
                                  })
                                }
                              >
                                重读
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="fcu-all-foot">
                <span className="caption">
                  当前显示 {visibleAll.length} / {filteredAll.length} 项
                </span>
                {filteredAll.length > visibleLimit && (
                  <button
                    type="button"
                    onClick={() => setVisibleLimit((n) => n + 150)}
                  >
                    显示更多
                  </button>
                )}
              </div>
            </>
          )}
        </>
      )}

      {view === "diff" && diffFile && (
        <>
          <div className="fcu-all-foot">
            <span className="caption">
              文件 {diffFile.fileName}（共 {diffFile.entries.length} 项，发现{" "}
              {diffRows.length} 项差异）
            </span>
            <button
              type="button"
              onClick={() => {
                setDiffFile(null);
                setView("quick");
              }}
            >
              关闭对比
            </button>
          </div>
          {diffRows.length === 0 ? (
            <p className="caption">
              导入文件中的所有参数均与当前飞控一致。
            </p>
          ) : (
            <div className="fcu-params-table-wrap">
              <table className="fcu-params-table">
                <thead>
                  <tr>
                    <th>参数名</th>
                    <th>当前飞控值</th>
                    <th>文件目标值</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {diffRows.map((row) => (
                    <tr key={row.name} className="dirty">
                      <td>
                        <code className="fcu-param-code">{row.name}</code>
                        {QUICK_PARAM_MAP[row.name] && (
                          <small>{QUICK_PARAM_MAP[row.name].label}</small>
                        )}
                      </td>
                      <td className="fcu-param-code">
                        {row.currentVal !== null
                          ? formatParamValue(row.currentVal, row.paramType)
                          : "未读取"}
                      </td>
                      <td className="fcu-param-code">
                        {formatParamValue(row.target, row.paramType)}
                      </td>
                      <td>
                        <div className="fcu-row-actions">
                          <button
                            type="button"
                            className={connected && !writeBusy ? "primary" : undefined}
                            disabled={!connected || writeBusy}
                            onClick={() =>
                              void requestWrite(row.name, String(row.target))
                            }
                          >
                            写入
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  );
}
