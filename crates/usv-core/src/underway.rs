use crate::{
    mission::MissionKind,
    payload::RequestState,
    station::Engine,
    telemetry::mode_name,
};
use serde::{Deserialize, Serialize};
use serde_json::json;

const FLIGHT_RETRY_TIMEOUT_MS: u64 = 10_000;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum UnderwayStage {
    Preparing,
    WaitingArm,
    SettingHome,
    SwitchingAuto,
    Sailing,
    ReturningHome,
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
    pub preflight_only: bool,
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
            preflight_only: false,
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
                "preflight_only": false,
            }),
        );
    }

    pub(crate) fn start_underway_preflight_test(&mut self, request_id: String, now: u64) {
        let detail = "实验室预准备测试中（仅测试载荷预准备，不联动飞控起航）".to_string();
        self.underway_retry_since = None;
        self.underway = Some(UnderwayAutostart {
            request_id: request_id.clone(),
            stage: UnderwayStage::Preparing,
            detail: detail.clone(),
            flight_id: None,
            started_ms: now,
            stage_ms: now,
            preflight_only: true,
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
                "preflight_only": true,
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
            UnderwayStage::Preparing | UnderwayStage::WaitingArm => {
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
                if u.stage == UnderwayStage::WaitingArm && stat != Some(14.0) {
                    self.transition_underway(
                        UnderwayStage::Preparing,
                        "等待走航预准备完成",
                        None,
                        now,
                    );
                    return;
                }
                if r.receipt && stat == Some(14.0) {
                    if u.preflight_only {
                        self.transition_underway(
                            UnderwayStage::Done,
                            "实验室预准备测试通过（载荷已进入连续走航态，未联动飞控起航；可点击停止走航结束测试）",
                            None,
                            now,
                        );
                    } else if self.telemetry.get("mode", now) == Some(10.0) {
                        self.transition_underway(
                            UnderwayStage::Sailing,
                            "已手动切 AUTO，未自动设置 HOME",
                            None,
                            now,
                        );
                    } else if self.telemetry.get("armed", now) == Some(1.0) {
                        self.try_enter_setting_home(now);
                    } else if u.stage == UnderwayStage::Preparing {
                        self.transition_underway(
                            UnderwayStage::WaitingArm,
                            "预准备完成，等待解锁后自动起航",
                            None,
                            now,
                        );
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
                let Some(r) = rec else {
                    return;
                };
                let Some(event) = r.event.as_ref().filter(|e| e.phase == "terminal") else {
                    return;
                };
                if event.outcome == "succeeded" && event.reason == "mission_complete" {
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
                    self.transition_underway(UnderwayStage::Done, "已自动返航 HOME", None, now);
                }
            }
            UnderwayStage::Done | UnderwayStage::Failed | UnderwayStage::Cancelled => {}
        }
    }
}
