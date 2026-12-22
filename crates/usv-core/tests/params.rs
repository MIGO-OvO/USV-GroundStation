use mavlink::MavHeader;
use tempfile::tempdir;
use usv_core::{
    params::{ParamEvent, ParamManager, ParamTagKind},
    station::{Engine, Intent},
    wire::{WireMessage, standard::*},
};

fn header(system_id: u32, component_id: u8) -> MavHeader {
    MavHeader {
        system_id,
        component_id,
        sequence: 1,
    }
}

fn heartbeat(_system_id: u32, armed: bool) -> WireMessage {
    MavMessage::HEARTBEAT(HEARTBEAT_DATA {
        custom_mode: 5,
        mavtype: MavType::MAV_TYPE_SURFACE_BOAT,
        autopilot: MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
        base_mode: if armed {
            MavModeFlag::MAV_MODE_FLAG_SAFETY_ARMED
        } else {
            MavModeFlag::empty()
        },
        system_status: MavState::MAV_STATE_ACTIVE,
        mavlink_version: 3,
    })
    .into()
}

fn param_value(
    name: &str,
    value: f32,
    param_type: MavParamType,
    index: u16,
    count: u16,
) -> WireMessage {
    MavMessage::PARAM_VALUE(PARAM_VALUE_DATA {
        param_value: value,
        param_count: count,
        param_index: index,
        param_id: name.into(),
        param_type,
    })
    .into()
}

#[test]
fn full_sync_recovers_missing_index_gap_and_reaches_ready() {
    let mut mgr = ParamManager::default();
    let packets = mgr.start_sync(1, 100).unwrap();
    assert_eq!(packets.len(), 1);
    assert_eq!(packets[0].tag_kind, ParamTagKind::List);
    assert_eq!(mgr.summary().state, "syncing");

    mgr.on_message(
        &param_value(
            "LOIT_USV_MODE",
            1.0,
            MavParamType::MAV_PARAM_TYPE_INT8,
            0,
            3,
        ),
        120,
    );
    mgr.on_message(
        &param_value(
            "LOIT_RADIUS",
            2.0,
            MavParamType::MAV_PARAM_TYPE_REAL32,
            2,
            3,
        ),
        140,
    );
    assert_eq!(mgr.summary().received, 2);
    assert_eq!(mgr.summary().total, 3);

    // Silence past gap threshold triggers PARAM_REQUEST_READ for index 1.
    let (gap_pkts, events) = mgr.tick(1500);
    assert!(events.is_empty());
    assert_eq!(gap_pkts.len(), 1);
    assert_eq!(gap_pkts[0].tag_kind, ParamTagKind::Read("#1".into()));
    match &gap_pkts[0].message {
        WireMessage::Standard(MavMessage::PARAM_REQUEST_READ(req)) => {
            assert_eq!(req.param_index, 1);
            assert_eq!(req.target_system, 1);
            assert_eq!(req.target_component, 1);
        }
        other => panic!("expected PARAM_REQUEST_READ, got {other:?}"),
    }

    mgr.on_message(
        &param_value(
            "CRUISE_SPEED",
            1.5,
            MavParamType::MAV_PARAM_TYPE_REAL32,
            1,
            3,
        ),
        1550,
    );
    let summary = mgr.summary();
    assert_eq!(summary.state, "ready");
    assert_eq!(summary.received, 3);
    assert_eq!(summary.total, 3);
    assert_eq!(mgr.all_items().len(), 3);
}

#[test]
fn full_sync_transitions_to_partial_after_missing_index_retries_exhausted() {
    let mut mgr = ParamManager::default();
    mgr.start_sync(1, 0).unwrap();
    mgr.on_message(
        &param_value(
            "LOIT_RADIUS",
            2.0,
            MavParamType::MAV_PARAM_TYPE_REAL32,
            0,
            2,
        ),
        100,
    );

    let mut now = 1_400;
    for expected_try in 1..=3 {
        let (pkts, _) = mgr.tick(now);
        assert_eq!(pkts.len(), 1, "missing retry {expected_try}");
        now += 1_300;
    }
    let (pkts, _) = mgr.tick(now);
    assert!(pkts.is_empty());
    let summary = mgr.summary();
    assert_eq!(summary.state, "partial");
    assert_eq!(summary.received, 1);
    assert_eq!(summary.total, 2);
    assert_eq!(mgr.all_items().len(), 1);
}

#[test]
fn named_reads_preserve_real_index_against_65535_and_mark_missing_quick() {
    let mut mgr = ParamManager::default();
    mgr.on_message(
        &param_value(
            "LOIT_RADIUS",
            2.5,
            MavParamType::MAV_PARAM_TYPE_REAL32,
            42,
            800,
        ),
        10,
    );

    let pkts = mgr
        .request_reads(&["LOIT_RADIUS".into(), "LOIT_USV_MODE".into()], 1, 50)
        .unwrap();
    assert_eq!(pkts.len(), 2);

    // ArduPilot named reply returns param_index = u16::MAX (65535).
    mgr.on_message(
        &param_value(
            "LOIT_RADIUS",
            2.5,
            MavParamType::MAV_PARAM_TYPE_REAL32,
            u16::MAX,
            800,
        ),
        100,
    );
    assert_eq!(mgr.get("LOIT_RADIUS").unwrap().index, Some(42));

    // Baseline firmware never replies for LOIT_USV_MODE -> retries then moves to missing_quick.
    let (retry_pkts, _) = mgr.tick(1_600);
    assert_eq!(retry_pkts.len(), 1);
    assert_eq!(
        retry_pkts[0].tag_kind,
        ParamTagKind::Read("LOIT_USV_MODE".into())
    );

    let (done_pkts, _) = mgr.tick(3_200);
    assert!(done_pkts.is_empty());
    assert_eq!(mgr.summary().missing_quick, vec!["LOIT_USV_MODE"]);
}

#[test]
fn param_set_c_cast_confirmation_rejection_validation_and_timeout() {
    let mut mgr = ParamManager::default();
    mgr.on_message(
        &param_value(
            "LOIT_USV_MODE",
            1.0,
            MavParamType::MAV_PARAM_TYPE_INT8,
            12,
            900,
        ),
        100,
    );
    mgr.on_message(
        &param_value(
            "STAT_RUNTIME",
            100.0,
            MavParamType::MAV_PARAM_TYPE_INT32,
            13,
            900,
        ),
        110,
    );

    // Validation bounds & integer checks.
    assert!(mgr.start_set("BAD-NAME", 1.0, 1, 120).is_err());
    assert!(mgr.start_set("LOIT_USV_MODE", f64::NAN, 1, 120).is_err());
    assert!(mgr.start_set("LOIT_USV_MODE", 1.5, 1, 120).is_err());
    assert!(mgr.start_set("LOIT_USV_MODE", 200.0, 1, 120).is_err());

    // Valid C-cast write confirmed by PARAM_VALUE echo.
    let (rec, pkts) = mgr.start_set("LOIT_USV_MODE", 0.0, 1, 200).unwrap();
    assert_eq!(rec.state, "sending");
    assert_eq!(rec.old_value, Some(1.0));
    match &pkts[0].message {
        WireMessage::Standard(MavMessage::PARAM_SET(set)) => {
            assert_eq!(set.param_value, 0.0);
            assert_eq!(set.param_type, MavParamType::MAV_PARAM_TYPE_INT8);
            assert_eq!(set.target_system, 1);
            assert_eq!(set.target_component, 1);
        }
        other => panic!("expected PARAM_SET, got {other:?}"),
    }

    let evt = mgr.on_message(
        &param_value(
            "LOIT_USV_MODE",
            0.0,
            MavParamType::MAV_PARAM_TYPE_INT8,
            u16::MAX,
            900,
        ),
        260,
    );
    assert!(matches!(evt, Some(ParamEvent::WriteConfirmed(r)) if r.actual_value == Some(0.0)));
    assert_eq!(mgr.get("LOIT_USV_MODE").unwrap().value, 0.0);
    assert_eq!(mgr.get("LOIT_USV_MODE").unwrap().index, Some(12));

    // Read-only mismatch -> rejected.
    mgr.start_set("STAT_RUNTIME", 0.0, 1, 300).unwrap();
    let evt = mgr.on_message(
        &param_value(
            "STAT_RUNTIME",
            100.0,
            MavParamType::MAV_PARAM_TYPE_INT32,
            u16::MAX,
            900,
        ),
        350,
    );
    assert!(matches!(evt, Some(ParamEvent::WriteRejected(r)) if r.state == "rejected"));

    // Timeout -> unknown.
    mgr.start_set("LOIT_USV_MODE", 1.0, 1, 1_000).unwrap();
    let (retries, _) = mgr.tick(2_100);
    assert_eq!(retries.len(), 1);
    let (_, events) = mgr.tick(4_600);
    assert!(matches!(events.as_slice(), [ParamEvent::WriteUnknown(r)] if r.state == "unknown"));
}

#[test]
fn engine_allows_waterborne_param_set_while_armed_and_handles_link_loss() {
    let dir = tempdir().unwrap();
    let mut engine = Engine::new(dir.path());
    engine.ingest(header(1, 1), heartbeat(1, true), 100);
    engine.ingest(
        header(1, 1),
        param_value(
            "LOIT_USV_MODE",
            1.0,
            MavParamType::MAV_PARAM_TYPE_INT8,
            5,
            50,
        ),
        120,
    );

    assert!(
        engine
            .intent(
                Intent::SetParam {
                    bench_generation: None,
                    name: "LOIT_USV_MODE".into(),
                    value: 0.0,
                    confirmed: false,
                },
                150
            )
            .is_err()
    );

    // Armed hot fallback must be allowed even while armed.
    let res = engine
        .intent(
            Intent::SetParam {
                bench_generation: None,
                name: "LOIT_USV_MODE".into(),
                value: 0.0,
                confirmed: true,
            },
            200,
        )
        .unwrap();
    assert_eq!(res["write"]["state"], "sending");

    // Link loss before reply retires pending write as unknown and marks cache stale.
    engine.lose_link(400, "test link loss");
    let snap = engine.snapshot(410);
    assert!(snap.params.stale);
    assert!(snap.params.pending_write.is_none());
    assert_eq!(snap.params.recent_writes[0].state, "unknown");

    // Reconnect and confirm write works end-to-end.
    engine.ingest(header(1, 1), heartbeat(1, true), 1_000);
    engine
        .intent(
            Intent::SetParam {
                bench_generation: None,
                name: "LOIT_USV_MODE".into(),
                value: 0.0,
                confirmed: true,
            },
            1_050,
        )
        .unwrap();
    engine.ingest(
        header(1, 1),
        param_value(
            "LOIT_USV_MODE",
            0.0,
            MavParamType::MAV_PARAM_TYPE_INT8,
            u16::MAX,
            50,
        ),
        1_100,
    );
    let snap = engine.snapshot(1_120);
    assert!(!snap.params.stale);
    assert_eq!(snap.params.quick[0].value, 0.0);
    assert_eq!(snap.params.recent_writes[0].state, "confirmed");
}

#[test]
fn bench_writes_recheck_live_travel_arming_and_connection_at_confirmation() {
    let dir = tempdir().unwrap();
    let mut engine = Engine::new(dir.path());
    engine.ingest(header(1, 1), heartbeat(1, false), 100);
    let generation = engine.telemetry.generation;
    let write = |generation, value| Intent::SetParam {
        bench_generation: Some(generation),
        name: "SERVO3_MAX".into(),
        value,
        confirmed: true,
    };
    let param = |name: &str, value| {
        param_value(
            name,
            value,
            MavParamType::MAV_PARAM_TYPE_INT16,
            u16::MAX,
            50,
        )
    };
    for (name, value) in [
        ("SERVO3_MIN", 1000.0),
        ("SERVO3_TRIM", 1520.0),
        ("SERVO3_MAX", 2000.0),
    ] {
        engine.ingest(header(1, 1), param(name, value), 110);
    }
    for invalid in [1520.0, 1750.5, 2201.0] {
        assert!(engine.intent(write(generation, invalid), 120).is_err());
    }
    engine.ingest(header(1, 1), heartbeat(1, true), 130);
    assert!(engine.intent(write(generation, 1873.0), 140).is_err());
    engine.ingest(header(1, 1), heartbeat(1, false), 150);
    engine.intent(write(generation, 1873.0), 160).unwrap();
    engine.ingest(header(1, 1), param("SERVO3_MAX", 1873.0), 170);
    assert_eq!(
        engine.snapshot(180).params.recent_writes[0].state,
        "confirmed"
    );
    engine.lose_link(190, "test");
    engine.ingest(header(1, 1), heartbeat(1, false), 200);
    assert!(engine.intent(write(generation, 1800.0), 210).is_err());
    let next = engine.telemetry.generation;
    engine.ingest(header(1, 1), param("SERVO3_MAX", 1873.0), 220);
    assert!(engine.intent(write(next, 1800.0), 230).is_err());
}
