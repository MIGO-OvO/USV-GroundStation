use crate::{
    Result,
    wire::{WireMessage, standard::*},
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

pub const QUICK_PARAM_NAMES: &[&str] = &[
    "LOIT_USV_MODE",
    "LOIT_RADIUS",
    "LOIT_SPEED_GAIN",
    "LOIT_TYPE",
    "CRUISE_SPEED",
    "CRUISE_THROTTLE",
    "WP_SPEED",
    "WP_RADIUS",
    "FRAME_CLASS",
    "MOT_THR_MIN",
    "MOT_THR_MAX",
    "ATC_SPEED_P",
    "ATC_STR_RAT_P",
];

const LIST_RETRY_MS: u64 = 2_500;
const LIST_MAX_ATTEMPTS: u8 = 3;
const SYNC_GAP_SILENCE_MS: u64 = 1_200;
const SYNC_INDEX_RETRY_MS: u64 = 1_200;
const SYNC_MAX_RETRIES_PER_INDEX: u8 = 3;
const SYNC_MAX_DURATION_MS: u64 = 90_000;
const SYNC_BATCH_READS: usize = 8;

const NAMED_READ_INFLIGHT_MAX: usize = 4;
const NAMED_READ_RETRY_MS: u64 = 1_500;
const NAMED_READ_MAX_ATTEMPTS: u8 = 2;

const WRITE_RETRY_MS: u64 = 1_000;
const WRITE_MAX_ATTEMPTS: u8 = 3;
const WRITE_TIMEOUT_MS: u64 = 3_500;
const RECENT_WRITES_LIMIT: usize = 20;
const SUMMARY_WRITES_LIMIT: usize = 10;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParamTagKind {
    List,
    Read(String),
    Set(String),
}

#[derive(Debug, Clone)]
pub struct ParamPacket {
    pub message: WireMessage,
    pub tag_kind: ParamTagKind,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ParamEntry {
    pub name: String,
    pub value: f64,
    pub param_type: String,
    pub index: Option<u16>,
    pub updated_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ParamWriteRecord {
    pub id: String,
    pub name: String,
    pub old_value: Option<f64>,
    pub target_value: f64,
    pub actual_value: Option<f64>,
    pub param_type: String,
    pub state: String,
    pub detail: String,
    pub created_ms: u64,
    pub updated_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ParamSummary {
    pub state: String,
    pub detail: String,
    pub received: usize,
    pub total: usize,
    pub revision: u64,
    pub stale: bool,
    pub system_id: Option<u8>,
    pub quick: Vec<ParamEntry>,
    pub missing_quick: Vec<String>,
    pub pending_write: Option<ParamWriteRecord>,
    pub recent_writes: Vec<ParamWriteRecord>,
}

impl Default for ParamSummary {
    fn default() -> Self {
        Self {
            state: "idle".into(),
            detail: String::new(),
            received: 0,
            total: 0,
            revision: 0,
            stale: false,
            system_id: None,
            quick: vec![],
            missing_quick: vec![],
            pending_write: None,
            recent_writes: vec![],
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum ParamEvent {
    WriteConfirmed(ParamWriteRecord),
    WriteRejected(ParamWriteRecord),
    WriteUnknown(ParamWriteRecord),
}

#[derive(Debug, Clone)]
struct StoredParam {
    entry: ParamEntry,
    raw_type: MavParamType,
}

#[derive(Debug, Clone)]
struct NamedReadState {
    attempts: u8,
    last_send_ms: u64,
}

#[derive(Debug, Clone)]
struct PendingWriteState {
    record: ParamWriteRecord,
    raw_type: MavParamType,
    target_f32: f32,
    attempts: u8,
    last_send_ms: u64,
}

/// Validates and normalizes an ArduPilot parameter name (1..=16 `[A-Z0-9_]`).
pub fn validate_name(raw: &str) -> Result<String> {
    let trimmed = raw.trim().to_ascii_uppercase();
    if trimmed.is_empty() || trimmed.len() > 16 {
        return Err("参数名长度需在 1 至 16 个字符之间".into());
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
    {
        return Err("参数名仅允许字母、数字与下划线".into());
    }
    Ok(trimmed)
}

pub fn param_type_name(param_type: MavParamType) -> &'static str {
    match param_type {
        MavParamType::MAV_PARAM_TYPE_UINT8 => "UINT8",
        MavParamType::MAV_PARAM_TYPE_INT8 => "INT8",
        MavParamType::MAV_PARAM_TYPE_UINT16 => "UINT16",
        MavParamType::MAV_PARAM_TYPE_INT16 => "INT16",
        MavParamType::MAV_PARAM_TYPE_UINT32 => "UINT32",
        MavParamType::MAV_PARAM_TYPE_INT32 => "INT32",
        MavParamType::MAV_PARAM_TYPE_UINT64 => "UINT64",
        MavParamType::MAV_PARAM_TYPE_INT64 => "INT64",
        MavParamType::MAV_PARAM_TYPE_REAL32 => "REAL32",
        MavParamType::MAV_PARAM_TYPE_REAL64 => "REAL64",
    }
}

fn is_integer_type(param_type: MavParamType) -> bool {
    matches!(
        param_type,
        MavParamType::MAV_PARAM_TYPE_UINT8
            | MavParamType::MAV_PARAM_TYPE_INT8
            | MavParamType::MAV_PARAM_TYPE_UINT16
            | MavParamType::MAV_PARAM_TYPE_INT16
            | MavParamType::MAV_PARAM_TYPE_UINT32
            | MavParamType::MAV_PARAM_TYPE_INT32
            | MavParamType::MAV_PARAM_TYPE_UINT64
            | MavParamType::MAV_PARAM_TYPE_INT64
    )
}

fn encode_c_cast_value(value: f64, param_type: MavParamType) -> Result<f32> {
    if !value.is_finite() {
        return Err("参数值必须是有限数值".into());
    }
    match param_type {
        MavParamType::MAV_PARAM_TYPE_UINT8 => {
            if value.fract() != 0.0 || !(0.0..=255.0).contains(&value) {
                return Err("UINT8 参数需为 0 至 255 的整数".into());
            }
        }
        MavParamType::MAV_PARAM_TYPE_INT8 => {
            if value.fract() != 0.0 || !(-128.0..=127.0).contains(&value) {
                return Err("INT8 参数需为 -128 至 127 的整数".into());
            }
        }
        MavParamType::MAV_PARAM_TYPE_UINT16 => {
            if value.fract() != 0.0 || !(0.0..=65535.0).contains(&value) {
                return Err("UINT16 参数需为 0 至 65535 的整数".into());
            }
        }
        MavParamType::MAV_PARAM_TYPE_INT16 => {
            if value.fract() != 0.0 || !(-32768.0..=32767.0).contains(&value) {
                return Err("INT16 参数需为 -32768 至 32767 的整数".into());
            }
        }
        MavParamType::MAV_PARAM_TYPE_UINT32 => {
            if value.fract() != 0.0 || !(0.0..=u32::MAX as f64).contains(&value) {
                return Err("UINT32 参数需为非负 32 位整数".into());
            }
        }
        MavParamType::MAV_PARAM_TYPE_INT32 => {
            if value.fract() != 0.0 || !(i32::MIN as f64..=i32::MAX as f64).contains(&value) {
                return Err("INT32 参数需为 32 位有符号整数".into());
            }
        }
        MavParamType::MAV_PARAM_TYPE_UINT64 | MavParamType::MAV_PARAM_TYPE_INT64 => {
            if value.fract() != 0.0 {
                return Err("整数类型参数不接受小数".into());
            }
        }
        MavParamType::MAV_PARAM_TYPE_REAL32 | MavParamType::MAV_PARAM_TYPE_REAL64 => {}
    }
    let cast = value as f32;
    if !cast.is_finite() {
        return Err("参数值超出 32 位浮点表示范围".into());
    }
    Ok(cast)
}

fn values_match(actual: f64, target: f64, param_type: MavParamType) -> bool {
    if !actual.is_finite() || !target.is_finite() {
        return false;
    }
    if is_integer_type(param_type) {
        (actual - target).abs() < 0.5
    } else {
        (actual - target).abs() <= 1e-4_f64.max(target.abs() * 1e-4)
    }
}

fn decode_param_name(raw: &str) -> Option<String> {
    let text = raw
        .split('\0')
        .next()
        .unwrap_or(raw)
        .trim()
        .to_ascii_uppercase();
    if text.is_empty() {
        return None;
    }
    Some(text)
}

/// Manages ArduPilot MAVLink parameter synchronization, selective reads, and verified writes.
pub struct ParamManager {
    state: String,
    detail: String,
    system_id: Option<u8>,
    total: u16,
    revision: u64,
    stale: bool,
    sync_started_ms: u64,
    last_rx_ms: u64,
    list_attempts: u8,
    last_list_tx_ms: u64,
    last_gap_tx_ms: u64,
    items: BTreeMap<String, StoredParam>,
    received_indices: BTreeSet<u16>,
    index_retries: BTreeMap<u16, u8>,
    named_queue: VecDeque<String>,
    named_inflight: BTreeMap<String, NamedReadState>,
    missing_named: BTreeSet<String>,
    pending_write: Option<PendingWriteState>,
    recent_writes: Vec<ParamWriteRecord>,
    next_write_seq: u64,
}

impl Default for ParamManager {
    fn default() -> Self {
        Self {
            state: "idle".into(),
            detail: String::new(),
            system_id: None,
            total: 0,
            revision: 0,
            stale: false,
            sync_started_ms: 0,
            last_rx_ms: 0,
            list_attempts: 0,
            last_list_tx_ms: 0,
            last_gap_tx_ms: 0,
            items: BTreeMap::new(),
            received_indices: BTreeSet::new(),
            index_retries: BTreeMap::new(),
            named_queue: VecDeque::new(),
            named_inflight: BTreeMap::new(),
            missing_named: BTreeSet::new(),
            pending_write: None,
            recent_writes: vec![],
            next_write_seq: 0,
        }
    }
}

impl ParamManager {
    pub fn reset(&mut self) {
        let rev = self.revision + 1;
        *self = Self {
            revision: rev,
            ..Default::default()
        };
    }

    pub fn system_id(&self) -> Option<u8> {
        self.system_id
    }

    pub fn all_items(&self) -> Vec<ParamEntry> {
        self.items.values().map(|s| s.entry.clone()).collect()
    }

    pub fn get(&self, name: &str) -> Option<&ParamEntry> {
        self.items.get(name).map(|s| &s.entry)
    }

    pub fn summary(&self) -> ParamSummary {
        let quick = QUICK_PARAM_NAMES
            .iter()
            .filter_map(|name| self.items.get(*name).map(|s| s.entry.clone()))
            .collect();
        let missing_quick = QUICK_PARAM_NAMES
            .iter()
            .filter(|name| self.missing_named.contains(**name))
            .map(|name| (*name).to_string())
            .collect();
        let pending_write = self.pending_write.as_ref().map(|p| p.record.clone());
        let recent_writes = self
            .recent_writes
            .iter()
            .rev()
            .take(SUMMARY_WRITES_LIMIT)
            .cloned()
            .collect();
        ParamSummary {
            state: self.state.clone(),
            detail: self.detail.clone(),
            received: if self.total > 0 {
                self.received_indices.len()
            } else {
                self.items.len()
            },
            total: self.total as usize,
            revision: self.revision,
            stale: self.stale,
            system_id: self.system_id,
            quick,
            missing_quick,
            pending_write,
            recent_writes,
        }
    }

    fn build_request_list(system: u8) -> ParamPacket {
        ParamPacket {
            message: MavMessage::PARAM_REQUEST_LIST(PARAM_REQUEST_LIST_DATA {
                target_system: system,
                target_component: 1,
            })
            .into(),
            tag_kind: ParamTagKind::List,
        }
    }

    fn build_request_read_index(system: u8, index: u16) -> ParamPacket {
        ParamPacket {
            message: MavMessage::PARAM_REQUEST_READ(PARAM_REQUEST_READ_DATA {
                param_index: index as i16,
                target_system: system,
                target_component: 1,
                param_id: "".into(),
            })
            .into(),
            tag_kind: ParamTagKind::Read(format!("#{index}")),
        }
    }

    fn build_request_read_name(system: u8, name: &str) -> ParamPacket {
        ParamPacket {
            message: MavMessage::PARAM_REQUEST_READ(PARAM_REQUEST_READ_DATA {
                param_index: -1,
                target_system: system,
                target_component: 1,
                param_id: name.into(),
            })
            .into(),
            tag_kind: ParamTagKind::Read(name.to_string()),
        }
    }

    fn build_param_set(
        system: u8,
        name: &str,
        value: f32,
        param_type: MavParamType,
    ) -> ParamPacket {
        ParamPacket {
            message: MavMessage::PARAM_SET(PARAM_SET_DATA {
                param_value: value,
                target_system: system,
                target_component: 1,
                param_id: name.into(),
                param_type,
            })
            .into(),
            tag_kind: ParamTagKind::Set(name.to_string()),
        }
    }

    /// Starts full parameter synchronization via `PARAM_REQUEST_LIST`.
    pub fn start_sync(&mut self, system: u8, now: u64) -> Result<Vec<ParamPacket>> {
        if self.state == "syncing" {
            return Err("正在同步飞控参数，请稍候".into());
        }
        self.system_id = Some(system);
        self.state = "syncing".into();
        self.detail = "正在请求飞控全部参数列表".into();
        self.stale = false;
        self.total = 0;
        self.sync_started_ms = now;
        self.last_rx_ms = now;
        self.list_attempts = 1;
        self.last_list_tx_ms = now;
        self.last_gap_tx_ms = now;
        self.received_indices.clear();
        self.index_retries.clear();
        self.missing_named.clear();
        self.revision += 1;
        Ok(vec![Self::build_request_list(system)])
    }

    /// Enqueues lightweight selective parameter reads by name (`param_index = -1`).
    pub fn request_reads(
        &mut self,
        names: &[String],
        system: u8,
        now: u64,
    ) -> Result<Vec<ParamPacket>> {
        if names.is_empty() || names.len() > 32 {
            return Err("单次按名读取参数数量需在 1 至 32 之间".into());
        }
        self.system_id = Some(system);
        self.stale = false;
        let mut seen = BTreeSet::new();
        for raw in names {
            let name = validate_name(raw)?;
            if seen.insert(name.clone()) {
                self.missing_named.remove(&name);
                if !self.named_inflight.contains_key(&name)
                    && !self.named_queue.iter().any(|queued| queued == &name)
                {
                    self.named_queue.push_back(name);
                }
            }
        }
        self.revision += 1;
        Ok(self.dispatch_named_reads(system, now))
    }

    fn dispatch_named_reads(&mut self, system: u8, now: u64) -> Vec<ParamPacket> {
        let mut packets = vec![];
        while self.named_inflight.len() < NAMED_READ_INFLIGHT_MAX {
            let Some(name) = self.named_queue.pop_front() else {
                break;
            };
            self.named_inflight.insert(
                name.clone(),
                NamedReadState {
                    attempts: 1,
                    last_send_ms: now,
                },
            );
            packets.push(Self::build_request_read_name(system, &name));
        }
        packets
    }

    /// Initiates a verified `PARAM_SET` transaction.
    pub fn start_set(
        &mut self,
        raw_name: &str,
        value: f64,
        system: u8,
        now: u64,
    ) -> Result<(ParamWriteRecord, Vec<ParamPacket>)> {
        if self.pending_write.is_some() {
            return Err("上一条参数写入正在等待飞控回读确认".into());
        }
        let name = validate_name(raw_name)?;
        self.system_id = Some(system);
        let cached = self.items.get(&name);
        let raw_type = cached
            .map(|s| s.raw_type)
            .unwrap_or(MavParamType::MAV_PARAM_TYPE_REAL32);
        let encoded = encode_c_cast_value(value, raw_type)?;
        let old_value = cached.map(|s| s.entry.value);
        self.next_write_seq += 1;
        let record = ParamWriteRecord {
            id: format!("pw-{}", self.next_write_seq),
            name: name.clone(),
            old_value,
            target_value: encoded as f64,
            actual_value: None,
            param_type: param_type_name(raw_type).into(),
            state: "sending".into(),
            detail: "已发送 PARAM_SET，等待飞控 PARAM_VALUE 回读".into(),
            created_ms: now,
            updated_ms: now,
        };
        let packet = Self::build_param_set(system, &name, encoded, raw_type);
        self.pending_write = Some(PendingWriteState {
            record: record.clone(),
            raw_type,
            target_f32: encoded,
            attempts: 1,
            last_send_ms: now,
        });
        self.revision += 1;
        Ok((record, vec![packet]))
    }

    fn record_finished_write(&mut self, record: ParamWriteRecord) {
        self.recent_writes.push(record);
        if self.recent_writes.len() > RECENT_WRITES_LIMIT {
            let overflow = self.recent_writes.len() - RECENT_WRITES_LIMIT;
            self.recent_writes.drain(..overflow);
        }
    }

    /// Processes incoming MAVLink messages from the autopilot (`compid == 1`).
    pub fn on_message(&mut self, message: &WireMessage, now: u64) -> Option<ParamEvent> {
        let WireMessage::Standard(MavMessage::PARAM_VALUE(pv)) = message else {
            return None;
        };
        let name = decode_param_name(pv.param_id.to_str().ok()?)?;
        if !(pv.param_value as f64).is_finite() {
            return None;
        }
        let value = pv.param_value as f64;
        let type_str = param_type_name(pv.param_type).to_string();

        // ArduPilot emits param_index == u16::MAX (65535) for named reads and PARAM_SET acks.
        let valid_index = (pv.param_index != u16::MAX)
            .then_some(pv.param_index)
            .filter(|idx| pv.param_count == 0 || *idx < pv.param_count);

        let preserved_index =
            valid_index.or_else(|| self.items.get(&name).and_then(|s| s.entry.index));
        self.items.insert(
            name.clone(),
            StoredParam {
                entry: ParamEntry {
                    name: name.clone(),
                    value,
                    param_type: type_str.clone(),
                    index: preserved_index,
                    updated_ms: now,
                },
                raw_type: pv.param_type,
            },
        );
        self.stale = false;
        self.last_rx_ms = now;
        self.named_inflight.remove(&name);
        self.missing_named.remove(&name);

        if self.state == "syncing" && pv.param_count > 0 {
            if self.total != pv.param_count {
                self.total = pv.param_count;
                let total = self.total;
                self.received_indices.retain(|idx| *idx < total);
                self.index_retries.retain(|idx, _| *idx < total);
            }
            if let Some(idx) = valid_index {
                self.received_indices.insert(idx);
                self.index_retries.remove(&idx);
            }
            if self.total > 0 && self.received_indices.len() >= self.total as usize {
                self.state = "ready".into();
                self.detail = format!("已同步 {} 项参数", self.received_indices.len());
            } else {
                self.detail = format!("同步中 {}/{}", self.received_indices.len(), self.total);
            }
        }

        let mut event = None;
        if let Some(mut pending) = self.pending_write.take() {
            if pending.record.name == name {
                let matched = values_match(value, pending.target_f32 as f64, pv.param_type);
                pending.record.actual_value = Some(value);
                pending.record.param_type = type_str;
                pending.record.updated_ms = now;
                if matched {
                    pending.record.state = "confirmed".into();
                    pending.record.detail = format!("飞控已回读确认 {name} = {value}");
                    let finished = pending.record;
                    self.record_finished_write(finished.clone());
                    event = Some(ParamEvent::WriteConfirmed(finished));
                } else {
                    pending.record.state = "rejected".into();
                    pending.record.detail = format!(
                        "飞控拒绝修改或限制了数值：{name} 回读为 {value}（目标 {}）",
                        pending.target_f32
                    );
                    let finished = pending.record;
                    self.record_finished_write(finished.clone());
                    event = Some(ParamEvent::WriteRejected(finished));
                }
            } else {
                self.pending_write = Some(pending);
            }
        }

        self.revision += 1;
        event
    }

    /// Advances retry timers for full sync gaps, selective reads, and pending writes.
    pub fn tick(&mut self, now: u64) -> (Vec<ParamPacket>, Vec<ParamEvent>) {
        let mut packets = vec![];
        let mut events = vec![];
        let mut changed = false;
        let Some(system) = self.system_id else {
            return (packets, events);
        };

        // 1. Pending PARAM_SET retries & timeout
        if let Some(mut pending) = self.pending_write.take() {
            if now.saturating_sub(pending.record.created_ms) >= WRITE_TIMEOUT_MS {
                pending.record.state = "unknown".into();
                pending.record.updated_ms = now;
                pending.record.detail = "未收到飞控参数回读确认，请刷新核对".into();
                let finished = pending.record;
                self.record_finished_write(finished.clone());
                events.push(ParamEvent::WriteUnknown(finished));
                changed = true;
            } else {
                if pending.attempts < WRITE_MAX_ATTEMPTS
                    && now.saturating_sub(pending.last_send_ms) >= WRITE_RETRY_MS
                {
                    pending.attempts += 1;
                    pending.last_send_ms = now;
                    packets.push(Self::build_param_set(
                        system,
                        &pending.record.name,
                        pending.target_f32,
                        pending.raw_type,
                    ));
                }
                self.pending_write = Some(pending);
            }
        }

        // 2. Named PARAM_REQUEST_READ retries & missing-param settlement
        let timed_out: Vec<String> = self
            .named_inflight
            .iter()
            .filter(|(_, st)| now.saturating_sub(st.last_send_ms) >= NAMED_READ_RETRY_MS)
            .map(|(name, _)| name.clone())
            .collect();
        for name in timed_out {
            let mut retry_send = false;
            if let Some(st) = self.named_inflight.get_mut(&name) {
                if st.attempts < NAMED_READ_MAX_ATTEMPTS {
                    st.attempts += 1;
                    st.last_send_ms = now;
                    retry_send = true;
                } else {
                    self.named_inflight.remove(&name);
                    if !self.items.contains_key(&name) {
                        self.missing_named.insert(name.clone());
                        changed = true;
                    }
                }
            }
            if retry_send {
                packets.push(Self::build_request_read_name(system, &name));
            }
        }
        let queued = self.dispatch_named_reads(system, now);
        packets.extend(queued);

        // 3. Full list sync retries & gap recovery
        if self.state == "syncing" {
            if self.total == 0 {
                if now.saturating_sub(self.last_list_tx_ms) >= LIST_RETRY_MS {
                    if self.list_attempts < LIST_MAX_ATTEMPTS {
                        self.list_attempts += 1;
                        self.last_list_tx_ms = now;
                        packets.push(Self::build_request_list(system));
                    } else {
                        self.state = "error".into();
                        self.detail = "未收到飞控参数列表响应".into();
                        changed = true;
                    }
                }
            } else if now.saturating_sub(self.sync_started_ms) >= SYNC_MAX_DURATION_MS {
                self.state = "partial".into();
                self.detail = format!(
                    "同步超时，已接收 {}/{} 项参数",
                    self.received_indices.len(),
                    self.total
                );
                changed = true;
            } else if now.saturating_sub(self.last_rx_ms) >= SYNC_GAP_SILENCE_MS
                && now.saturating_sub(self.last_gap_tx_ms) >= SYNC_INDEX_RETRY_MS
            {
                let mut candidates = vec![];
                for idx in 0..self.total {
                    if !self.received_indices.contains(&idx) {
                        let tries = self.index_retries.get(&idx).copied().unwrap_or(0);
                        if tries < SYNC_MAX_RETRIES_PER_INDEX {
                            candidates.push(idx);
                            if candidates.len() >= SYNC_BATCH_READS {
                                break;
                            }
                        }
                    }
                }
                if candidates.is_empty() {
                    if self.received_indices.len() >= self.total as usize {
                        self.state = "ready".into();
                        self.detail = format!("已同步 {} 项参数", self.received_indices.len());
                    } else {
                        self.state = "partial".into();
                        self.detail = format!(
                            "部分参数缺失，已接收 {}/{} 项",
                            self.received_indices.len(),
                            self.total
                        );
                    }
                    changed = true;
                } else {
                    self.last_gap_tx_ms = now;
                    for idx in candidates {
                        let entry = self.index_retries.entry(idx).or_insert(0);
                        *entry += 1;
                        packets.push(Self::build_request_read_index(system, idx));
                    }
                }
            }
        }

        if changed {
            self.revision += 1;
        }
        (packets, events)
    }

    /// Marks cached parameters stale and retires any in-flight write as `unknown` on link loss.
    pub fn on_link_lost(&mut self, now: u64, _reason: &str) -> Option<ParamEvent> {
        let mut changed = !self.items.is_empty();
        if !self.items.is_empty() {
            self.stale = true;
        }
        self.named_queue.clear();
        self.named_inflight.clear();

        if self.state == "syncing" {
            changed = true;
            if self.items.is_empty() {
                self.state = "idle".into();
                self.detail = "连接中断，尚未收到参数".into();
            } else {
                self.state = "partial".into();
                self.detail = format!("连接中断，保留已缓存 {} 项参数", self.items.len());
            }
        }

        let mut event = None;
        if let Some(mut pending) = self.pending_write.take() {
            changed = true;
            pending.record.state = "unknown".into();
            pending.record.updated_ms = now;
            pending.record.detail = "连接中断，参数写入未确认".into();
            let finished = pending.record;
            self.record_finished_write(finished.clone());
            event = Some(ParamEvent::WriteUnknown(finished));
        }

        if changed {
            self.revision += 1;
        }
        event
    }
}
