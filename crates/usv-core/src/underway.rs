use crate::{
    mission::MissionKind,
    payload::RequestState,
    station::Engine,
    telemetry::mode_name,
};
use serde::{Deserialize, Serialize};
use serde_json::json;

const FLIGHT_RETRY_TIMEOUT_MS: u64 = 10_000;
const PREFLIGHT_EVIDENCE_GRACE_MS: u64 = 4_000;
const PREFLIGHT_EMPTY_STEPS_GRACE_MS: u64 = 1_500;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum UnderwayStage {
    Preparing,
    WaitingArm,
    WaitingGps,
    SettingHome,
    SwitchingAuto,
    Sailing,
    ReturningHome,
    NavigatingHome,
    Done,
    Failed,
    Cancelled,
}

impl UnderwayStage {
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Done | Self::Failed | Self::Cancelled)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct UnderwayAutostart {
    pub request_id: String,
    pub stage: UnderwayStage,
    pub detail: String,
    pub flight_id: Option<String>,
    pub started_ms: u64,
    pub stage_ms: u64,
    #[serde(default)]
    pub preflight_skipped: bool,
    #[serde(skip)]
    pub(crate) baseline_stat_seq: u64,
    #[serde(skip)]
    pub(crate) unverified_ready_since_ms: Option<u64>,
}

impl Engine {
    fn transition_underway(
        &mut self,
        stage: UnderwayStage,
        detail: impl Into<String>,
        flight_id: Option<String>,
        now: u64,
    ) {
        let detail = detail.into();
        let Some(u) = self.underway.as_mut() else {
            return;
        };
        u.stage = stage;
        u.detail = detail.clone();
        u.flight_id = flight_id.clone();
        u.stage_ms = now;
        let request_id = u.request_id.clone();
        self.underway_retry_since = None;
        self.log(
            now,
            "underway_autostart",
            "local",
            None,
            None,
            None,
            json!({
                "request_id": request_id,
                "stage": stage,
                "detail": detail,
                "flight_id": flight_id,
            }),
        );
    }

    pub(crate) fn start_underway_autostart(&mut self, request_id: String, now: u64) {
        let is_verified_underway = self
            .mission
            .snapshot
            .draft
            .as_ref()
            .is_some_and(|d| d.kind == Some(MissionKind::UnderwaySurvey))
            && self.mission.snapshot.verified;
        if !is_verified_underway {
            return;
        }
        let detail = "等待走航预准备完成".to_string();
        self.underway_retry_since = None;
        self.underway = Some(UnderwayAutostart {
            request_id: request_id.clone(),
            stage: UnderwayStage::Preparing,
            detail: detail.clone(),
            flight_id: None,
            started_ms: now,
            stage_ms: now,
            preflight_skipped: false,
            baseline_stat_seq: self.telemetry.seq("USV_STAT"),
            unverified_ready_since_ms: None,
        });
        self.log(
            now,
            "underway_autostart",
            "local",
            None,
            None,
            None,
            json!({
                "request_id": request_id,
                "stage": UnderwayStage::Preparing,
                "detail": detail,
                "flight_id": None::<String>,
            }),
        );
    }

    pub(crate) fn cancel_underway(&mut self, detail: &str, now: u64) {
        if self
            .underway
            .as_ref()
            .is_some_and(|u| !u.stage.is_terminal())
        {
            self.transition_underway(UnderwayStage::Cancelled, detail, None, now);
        }
    }

    pub(crate) fn stop_or_clear_underway(&mut self, detail: &str, now: u64) {
        if self
            .underway
            .as_ref()
            .is_some_and(|u| u.stage.is_terminal())
        {
            self.underway = None;
            self.underway_retry_since = None;
        } else {
            self.cancel_underway(detail, now);
        }
    }

    fn retry_or_fail_underway(&mut self, prefix: &str, err: String, now: u64) {
        let since = *self.underway_retry_since.get_or_insert(now);
        if now.saturating_sub(since) >= FLIGHT_RETRY_TIMEOUT_MS {
            self.transition_underway(
                UnderwayStage::Failed,
                format!("{prefix}：{err}"),
                None,
                now,
            );
        }
    }

    fn try_enter_setting_home(&mut self, now: u64) {
        match self.create_flight(
            179,
            [1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            "设当前位置为 HOME",
            None,
            now,
            false,
        ) {
            Ok(fid) => {
                self.transition_underway(
                    UnderwayStage::SettingHome,
                    "正在设置当前位置为 HOME",
                    Some(fid),
                    now,
                );
            }
            Err(err) => self.retry_or_fail_underway("设置 HOME 失败", err, now),
        }
    }

    pub(crate) fn drive_underway(&mut self, now: u64) {
        let Some(u) = self.underway.clone() else {
            return;
        };
        if u.stage.is_terminal() {
            return;
        }
        let rec = self.records.iter().find(|r| r.id == u.request_id).cloned();

        match u.stage {
            UnderwayStage::Preparing | UnderwayStage::WaitingArm | UnderwayStage::WaitingGps => {
                let Some(r) = rec else {
                    self.transition_underway(
                        UnderwayStage::Failed,
                        "走航请求记录丢失",
                        None,
                        now,
                    );
                    return;
                };
                let failed = matches!(
                    r.state,
                    RequestState::Failed | RequestState::Cancelled | RequestState::Unknown
                ) || (r.retired
                    && !r
                        .event
                        .as_ref()
                        .is_some_and(|e| e.phase == "terminal" && e.outcome == "succeeded"));
                if failed {
                    let reason = r
                        .event
                        .as_ref()
                        .map(|e| e.reason.trim())
                        .filter(|s| !s.is_empty())
                        .unwrap_or("预准备未成功");
                    self.transition_underway(
                        UnderwayStage::Failed,
                        format!("走航预准备失败：{reason}"),
                        None,
                        now,
                    );
                    return;
                }
                let stat = self.telemetry.get("USV_STAT", now);
                if matches!(u.stage, UnderwayStage::WaitingArm | UnderwayStage::WaitingGps)
                    && stat != Some(14.0)
                {
                    self.transition_underway(
                        UnderwayStage::Preparing,
                        "等待走航预准备完成",
                        None,
                        now,
                    );
                    return;
                }
                if stat != Some(14.0)
                    && let Some(item) = self.underway.as_mut()
                {
                    item.unverified_ready_since_ms = None;
                }
                let fresh_stat_after_start = self.telemetry.seq("USV_STAT") > u.baseline_stat_seq;
                let has_execution_evidence = r.event.as_ref().is_some_and(|e| {
                    !e.attempt_id.trim().is_empty()
                        && (e.phase == "progress"
                            || (e.phase == "terminal" && e.outcome == "succeeded"))
                });
                if r.receipt && stat == Some(14.0) && fresh_stat_after_start {
                    if !has_execution_evidence {
                        let since = *self
                            .underway
                            .as_mut()
                            .expect("underway active")
                            .unverified_ready_since_ms
                            .get_or_insert(now);
                        let elapsed = now.saturating_sub(since);
                        let empty_steps_detected =
                            self.telemetry.get("USV_STOT", now) == Some(0.0)
                                && elapsed >= PREFLIGHT_EMPTY_STEPS_GRACE_MS;
                        if elapsed >= PREFLIGHT_EVIDENCE_GRACE_MS || empty_steps_detected {
                            if let Some(item) = self.underway.as_mut() {
                                item.preflight_skipped = true;
                            }
                            self.transition_underway(
                                UnderwayStage::Failed,
                                "船端未执行真实载荷预准备即直接进入走航态（可能船端程序未更新或未收到执行回执），已拦截假完成与自动起航",
                                None,
                                now,
                            );
                        }
                        return;
                    }
                    if let Some(item) = self.underway.as_mut() {
                        item.unverified_ready_since_ms = None;
                    }
                    if self.telemetry.get("mode", now) == Some(10.0) {
                        self.transition_underway(
                            UnderwayStage::Sailing,
                            "已手动切 AUTO，未自动设置 HOME",
                            None,
                            now,
                        );
                    } else if self.telemetry.get("armed", now) != Some(1.0) {
                        if u.stage != UnderwayStage::WaitingArm {
                            self.transition_underway(
                                UnderwayStage::WaitingArm,
                                "预准备完成，等待解锁后自动起航",
                                None,
                                now,
                            );
                        }
                    } else if !self.gps_ready(now) {
                        if u.stage != UnderwayStage::WaitingGps {
                            self.transition_underway(
                                UnderwayStage::WaitingGps,
                                "预准备已完成，当前 GPS 无效，已暂停切 AUTO（等待有效 GPS 定位后继续起航）",
                                None,
                                now,
                            );
                        }
                    } else {
                        self.try_enter_setting_home(now);
                    }
                }
            }
            UnderwayStage::SettingHome => {
                let fr = u
                    .flight_id
                    .as_ref()
                    .and_then(|id| self.flight.iter().find(|f| &f.id == id))
                    .cloned();
                let Some(fr) = fr else {
                    self.transition_underway(UnderwayStage::Failed, "设置 HOME 失败", None, now);
                    return;
                };
                if fr.state == "failed" || fr.state == "unknown" {
                    self.transition_underway(UnderwayStage::Failed, "设置 HOME 失败", None, now);
                    return;
                }
                if fr.state == "accepted" {
                    if !self.gps_ready(now) {
                        self.transition_underway(
                            UnderwayStage::WaitingGps,
                            "预准备已完成，当前 GPS 无效，已暂停切 AUTO（等待有效 GPS 定位后继续起航）",
                            None,
                            now,
                        );
                        return;
                    }
                    if let Err(err) = self.auto_gate(now) {
                        self.retry_or_fail_underway("切换 AUTO 失败", err, now);
                        return;
                    }
                    match self.create_flight(
                        176,
                        [1.0, 10.0, 0.0, 0.0, 0.0, 0.0, 0.0],
                        mode_name(10),
                        Some(("mode", 10.0)),
                        now,
                        false,
                    ) {
                        Ok(fid) => {
                            self.transition_underway(
                                UnderwayStage::SwitchingAuto,
                                "正在切换 AUTO 起航",
                                Some(fid),
                                now,
                            );
                        }
                        Err(err) => self.retry_or_fail_underway("切换 AUTO 失败", err, now),
                    }
                }
            }
            UnderwayStage::SwitchingAuto => {
                let fr = u
                    .flight_id
                    .as_ref()
                    .and_then(|id| self.flight.iter().find(|f| &f.id == id))
                    .cloned();
                let Some(fr) = fr else {
                    self.transition_underway(UnderwayStage::Failed, "切换 AUTO 未确认", None, now);
                    return;
                };
                if fr.state == "failed"
                    || fr.state == "unknown"
                    || fr.ack_result.is_some_and(|v| v != 0)
                {
                    self.transition_underway(UnderwayStage::Failed, "切换 AUTO 未确认", None, now);
                    return;
                }
                if fr.state == "confirmed" {
                    self.transition_underway(UnderwayStage::Sailing, "AUTO 走航采集中", None, now);
                }
            }
            UnderwayStage::Sailing => {
                if self.telemetry.get("armed", now) == Some(0.0)
                    || self.telemetry.get("mode", now).is_some_and(|m| !matches!(m, 5.0 | 10.0))
                {
                    self.cancel_underway("推进已上锁或航行模式已改变，取消自动返航", now);
                    return;
                }
                let Some(r) = rec else {
                    return;
                };
                let Some(event) = r.event.as_ref().filter(|e| e.phase == "terminal") else {
                    return;
                };
                if event.outcome == "succeeded" && event.reason == "mission_complete" {
                    if event.cleanup_failed || event.attempt_id.is_empty() || r.clock_id != self.clock_id
                        || r.generation != self.telemetry.generation || r.state != RequestState::Succeeded
                        || self.telemetry.get("mode", now).is_none() || !self.telemetry.payload_online(now)
                    {
                        self.cancel_underway("走航结束状态未核实，请确认船况后手动返航", now);
                        return;
                    }
                    if let Err(err) = self.nav_gate(Some(11), true, now) {
                        self.retry_or_fail_underway("自动 RTL 失败", err, now);
                        return;
                    }
                    match self.create_flight(
                        176,
                        [1.0, 11.0, 0.0, 0.0, 0.0, 0.0, 0.0],
                        mode_name(11),
                        Some(("mode", 11.0)),
                        now,
                        false,
                    ) {
                        Ok(fid) => {
                            self.transition_underway(
                                UnderwayStage::ReturningHome,
                                "走航任务完成，正在自动 RTL 返航",
                                Some(fid),
                                now,
                            );
                        }
                        Err(err) => self.retry_or_fail_underway("自动 RTL 失败", err, now),
                    }
                } else {
                    self.transition_underway(
                        UnderwayStage::Done,
                        "走航已结束（非任务完成），不自动返航",
                        None,
                        now,
                    );
                }
            }
            UnderwayStage::ReturningHome => {
                let fr = u
                    .flight_id
                    .as_ref()
                    .and_then(|id| self.flight.iter().find(|f| &f.id == id))
                    .cloned();
                let Some(fr) = fr else {
                    self.transition_underway(
                        UnderwayStage::Failed,
                        "RTL 未确认，请手动返航",
                        None,
                        now,
                    );
                    return;
                };
                if fr.state == "failed"
                    || fr.state == "unknown"
                    || fr.ack_result.is_some_and(|v| v != 0)
                {
                    self.transition_underway(
                        UnderwayStage::Failed,
                        "RTL 未确认，请手动返航",
                        None,
                        now,
                    );
                    return;
                }
                if fr.state == "confirmed" {
                    self.transition_underway(UnderwayStage::NavigatingHome, "RTL 返航中，等待飞控报告到达", None, now);
                }
            }
            UnderwayStage::NavigatingHome => {
                if self.telemetry.get("mode", now).is_some_and(|m| m != 11.0)
                    || self.telemetry.get("armed", now) == Some(0.0)
                {
                    self.cancel_underway("已退出 RTL 或推进已上锁，返航中断", now);
                } else if self.telemetry.get("mode", now) == Some(11.0)
                    && self.telemetry.fields.get("rtl_arrived").is_some_and(|f| f.received_ms >= u.stage_ms)
                {
                    self.transition_underway(UnderwayStage::Done, "飞控已确认到达返航目标", None, now);
                }
            }
            UnderwayStage::Done | UnderwayStage::Failed | UnderwayStage::Cancelled => {}
        }
    }
}
