use mavlink::{MavHeader, Message, MessageData};
use serde_json::{Value, json};
use usv_core::{
    identity::IdentityStore,
    payload::{self, PayloadEvent, Reassembler, RequestRecord, RequestState},
    station::{Engine, Intent},
    telemetry::{HEARTBEAT_TTL_MS, PAYLOAD_FIELDS, Telemetry},
    transport::{ConnectionConfig, SavedConnection},
    underway::UnderwayStage,
    wire::{self, WireMessage, commands, standard::*},
};

fn fixture() -> Value {
    serde_json::from_str(include_str!("fixtures/protocol-v1.json")).unwrap()
}
fn bytes(s: &str) -> Vec<u8> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}
fn header(component: u8) -> MavHeader {
    MavHeader {
        system_id: 1,
        component_id: component,
        sequence: 42,
    }
}
fn heartbeat(component: u8) -> WireMessage {
    MavMessage::HEARTBEAT(HEARTBEAT_DATA {
        mavtype: if component == 1 {
            MavType::MAV_TYPE_SURFACE_BOAT
        } else {
            MavType::MAV_TYPE_ONBOARD_CONTROLLER
        },
        autopilot: if component == 1 {
            MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA
        } else {
            MavAutopilot::MAV_AUTOPILOT_INVALID
        },
        mavlink_version: 3,
        ..Default::default()
    })
    .into()
}
fn event() -> PayloadEvent {
    serde_json::from_value(fixture()["events"][0].clone()).unwrap()
}
fn record(command: u16) -> RequestRecord {
    RequestRecord::new(
        1,
        (254, 190),
        (2, 3),
        command,
        [0.0, 0.0],
        100,
        1000,
        0,
        "test",
    )
}
fn prepared(dir: &std::path::Path) -> Engine {
    let mut e = Engine::new(dir);
    e.ingest(header(1), heartbeat(1), 100);
    e.ingest(header(191), heartbeat(191), 100);
    for (name, value) in [
        ("USV_PROTO", 1.0),
        ("USV_STAT", 0.0),
        ("USV_VLD", 1.0),
        ("USV_BSET", 1.0),
        ("USV_VOLT", 1.2),
    ] {
        e.telemetry.put(name, value, 100, 191);
    }
    e
}
fn send(e: &mut Engine, c: u16, now: u64) -> String {
    e.intent(
        Intent::Payload {
            command: c,
            param1: 0.0,
            param2: 0.0,
            confirmed: true,
        },
        now,
    )
    .unwrap()["request_id"]
        .as_str()
        .unwrap()
        .into()
}
fn ingest_event(e: &mut Engine, id: &str, phase: &str, outcome: &str, seq: u32, now: u64) {
    let r = e.records.iter().find(|r| r.id == id).unwrap();
    let mut ev = event();
    ev.command = r.command;
    ev.request = r.request;
    ev.session = r.session;
    ev.seq = seq;
    ev.phase = phase.into();
    ev.outcome = outcome.into();
    if phase == "terminal" || phase == "progress" {
        ev.attempt_id = "12345678123456781234567812345678".into();
    }
    let text = format!("USVE1:{}", serde_json::to_string(&ev).unwrap());
    let mut chunks: Vec<_> = text.as_bytes().chunks(50).map(|c| c.to_vec()).collect();
    if text.len() % 50 == 0 {
        chunks.push(vec![]);
    }
    for (seq, chunk) in chunks.iter().enumerate() {
        let mut data = [0u8; 50];
        data[..chunk.len()].copy_from_slice(chunk);
        e.ingest(
            header(191),
            MavMessage::STATUSTEXT(STATUSTEXT_DATA {
                text: data.into(),
                id: (now % 65534 + 1) as u16,
                chunk_seq: seq as u8,
                ..Default::default()
            })
            .into(),
            now,
        );
    }
}

#[test]
fn all_pymavlink_golden_frames_roundtrip_byte_exact() {
    for f in fixture()["frames"].as_array().unwrap() {
        let b = bytes(f["hex"].as_str().unwrap());
        let mut decoder = wire::Decoder::default();
        let messages = decoder.push(&b);
        assert_eq!(
            messages.len(),
            1,
            "{} rejected={}",
            f["name"],
            decoder.rejected
        );
        let (h, m) = &messages[0];
        assert_eq!(h.system_id as u64, f["system"].as_u64().unwrap());
        assert_eq!(m.message_id() as u64, f["message_id"].as_u64().unwrap());
        assert_eq!(wire::encode(*h, m).unwrap(), b, "{}", f["name"]);
    }
}
#[test]
fn command_extensions_preserve_standard_crc_extras() {
    assert_eq!(commands::COMMAND_LONG_DATA::EXTRA_CRC, 152);
    assert_eq!(commands::COMMAND_ACK_DATA::EXTRA_CRC, 143);
    assert_eq!(commands::COMMAND_INT_DATA::EXTRA_CRC, 158);
}
#[test]
fn stream_decoder_retains_every_possible_split() {
    for f in fixture()["frames"].as_array().unwrap() {
        let b = bytes(f["hex"].as_str().unwrap());
        for split in 1..b.len() {
            let mut d = wire::Decoder::default();
            assert!(d.push(&b[..split]).is_empty());
            assert_eq!(d.push(&b[split..]).len(), 1);
        }
    }
}
#[test]
fn corrupt_crc_is_rejected_and_stream_recovers() {
    let b = bytes(fixture()["frames"][0]["hex"].as_str().unwrap());
    let mut bad = b.clone();
    bad[10] ^= 0x10;
    bad.extend_from_slice(&b);
    let mut d = wire::Decoder::default();
    assert_eq!(d.push(&bad).len(), 1);
    assert!(d.rejected > 0);
}
#[test]
fn command_int_roundtrip_keeps_integer_coordinates() {
    let m: WireMessage = commands::MavMessage::COMMAND_INT(commands::COMMAND_INT_DATA {
        target_system: 1,
        target_component: 1,
        command: 192,
        frame: 6,
        x: 253141670,
        y: 1104127780,
        ..Default::default()
    })
    .into();
    let b = wire::encode(header(190), &m).unwrap();
    assert_eq!(wire::Decoder::default().push(&b)[0].1, m);
}
#[test]
fn payload_heartbeat_cannot_select_flight_controller() {
    let mut t = Telemetry::default();
    assert!(!t.ingest(header(191), &heartbeat(191), 100, None));
    assert_eq!(t.system_id, None);
    t.ingest(header(1), &heartbeat(1), 100, Some(2));
    assert_eq!(t.system_id, None);
    t.ingest(header(1), &heartbeat(1), 100, Some(1));
    assert_eq!(t.system_id, Some(1));
}
#[test]
fn forwarded_payload_telemetry_keeps_link_online_without_companion_heartbeat() {
    let d = tempfile::tempdir().unwrap();
    let mut e = prepared(d.path());
    let id = send(&mut e, 31010, 100);
    ingest_event(&mut e, &id, "request", "accepted", 1, 101);
    e.tick(101);
    // ArduRover forwards cached values under 1/1. A radio can lose the
    // companion heartbeat independently of those live values.
    for now in (600..=600_100).step_by(500) {
        e.ingest(header(1), heartbeat(1), now);
        e.ingest(
            header(1),
            MavMessage::NAMED_VALUE_FLOAT(NAMED_VALUE_FLOAT_DATA {
                name: "USV_PROTO".into(),
                value: 1.0,
                ..Default::default()
            })
            .into(),
            now,
        );
        e.tick(now);
        assert!(e.snapshot(now).payload_online, "false outage at {now}");
    }
    assert!(!e.safety.outputs_unknown);
    assert_eq!(e.records.last().unwrap().state, RequestState::Accepted);
    // FCU/MAVROS traffic is not payload evidence. An actual outage still expires.
    e.ingest(header(1), heartbeat(1), 605_101);
    e.ingest(header(240), heartbeat(240), 605_101);
    e.tick(605_101);
    assert!(!e.snapshot(605_101).payload_online);
    assert_eq!(e.records.last().unwrap().state, RequestState::Unknown);
    assert!(!e.records.last().unwrap().retry_allowed);
}
#[test]
fn telemetry_maps_all_26_fields_and_expires_separately() {
    let mut t = Telemetry::default();
    t.ingest(header(1), &heartbeat(1), 100, None);
    for f in fixture()["frames"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|f| PAYLOAD_FIELDS.contains(&f["name"].as_str().unwrap()))
    {
        let m = wire::Decoder::default()
            .push(&bytes(f["hex"].as_str().unwrap()))
            .remove(0);
        t.ingest(m.0, &m.1, 200, None);
    }
    for (i, name) in PAYLOAD_FIELDS.iter().enumerate() {
        assert_eq!(t.get(name, 200), Some(i as f64));
        assert_eq!(t.get(name, 3201), None);
    }
    assert!(t.payload_online(200));
    t.ingest(header(191), &heartbeat(191), 200, None);
    assert!(t.payload_online(200));
    assert!(!t.payload_online(5201));
}
#[test]
fn foreign_system_named_values_cannot_update_target() {
    let mut t = Telemetry::default();
    t.ingest(header(1), &heartbeat(1), 100, None);
    let mut h = header(191);
    h.system_id = 2;
    t.ingest(
        h,
        &MavMessage::NAMED_VALUE_FLOAT(NAMED_VALUE_FLOAT_DATA {
            name: "USV_PROTO".into(),
            value: 1.0,
            ..Default::default()
        })
        .into(),
        100,
        None,
    );
    assert_eq!(t.get("USV_PROTO", 100), None);
}
#[test]
fn unrelated_or_invalid_values_do_not_keep_payload_alive() {
    let mut t = Telemetry::default();
    t.ingest(header(1), &heartbeat(1), 100, None);
    for (system, component, name, value) in [
        (2, 191, "USV_PROTO", 1.0),
        (1, 240, "USV_PROTO", 1.0),
        (1, 1, "USV_DONE", 42.0),
        (1, 1, "USV_PROTO", f32::NAN),
        (1, 191, "USV_VOLT", f32::INFINITY),
    ] {
        let mut h = header(component);
        h.system_id = system;
        t.ingest(
            h,
            &MavMessage::NAMED_VALUE_FLOAT(NAMED_VALUE_FLOAT_DATA {
                name: name.into(),
                value,
                ..Default::default()
            })
            .into(),
            100,
            None,
        );
        assert!(!t.payload_online(100));
    }
    t.ingest(header(191), &heartbeat(191), 200, None);
    assert!(t.payload_online(200));
    assert_eq!(t.payload_telemetry_ms, None);
    assert_eq!(t.get("USV_PROTO", 200), None);
    t.reset_link();
    assert!(!t.payload_online(200));
    assert_eq!(t.payload_telemetry_ms, None);
}
#[test]
fn session_allocation_is_durable_and_process_unique() {
    let d = tempfile::tempdir().unwrap();
    let p = d.path().join("i.db");
    let mut a = IdentityStore::open(&p).unwrap();
    let mut b = IdentityStore::open(&p).unwrap();
    assert_ne!(a.session, b.session);
    assert_eq!(a.next_request().unwrap(), (1, 1));
    assert_eq!(a.next_request().unwrap(), (1, 2));
    assert_eq!(b.next_request().unwrap(), (2, 1));
    drop(a);
    assert_eq!(IdentityStore::open(&p).unwrap().session, 3);
}
#[test]
fn exhausted_session_refuses_identity_instead_of_wrapping() {
    let d = tempfile::tempdir().unwrap();
    let p = d.path().join("i.db");
    drop(IdentityStore::open(&p).unwrap());
    rusqlite::Connection::open(&p)
        .unwrap()
        .execute("UPDATE identity SET session=16777215", [])
        .unwrap();
    assert!(IdentityStore::open(&p).is_err());
}
#[test]
fn identity_store_roundtrips_request() {
    let d = tempfile::tempdir().unwrap();
    let s = IdentityStore::open(&d.path().join("i.db")).unwrap();
    let r = record(31010);
    s.save(&r).unwrap();
    assert_eq!(s.load().unwrap()[0].id, r.id);
}
#[test]
fn golden_ros_events_pass_strict_validator() {
    for e in fixture()["events"].as_array().unwrap() {
        assert!(PayloadEvent::parse(&format!("USVE1:{e}")).is_ok());
    }
}
#[test]
fn malformed_event_identity_and_terminal_are_rejected() {
    for (key, value) in [
        ("v", json!(2)),
        ("request", json!(0)),
        ("session", json!(16777216)),
        ("seq", json!(true)),
        ("request", json!(1.5)),
        ("cleanup_failed", json!("false")),
        ("sender_system", json!(0)),
        ("attempt_id", json!("invalid")),
    ] {
        let mut e = fixture()["events"][0].clone();
        e[key] = value;
        assert!(PayloadEvent::parse(&format!("USVE1:{e}")).is_err(), "{key}");
    }
    let mut e = fixture()["events"][0].clone();
    e["phase"] = json!("terminal");
    assert!(PayloadEvent::parse(&format!("USVE1:{e}")).is_err());
}
#[test]
fn matching_accepted_does_not_finish_sampling() {
    let mut records = vec![record(31010)];
    payload::apply_event(&mut records, event(), 1, 1, 200, "test").unwrap();
    assert_eq!(records[0].state, RequestState::Accepted);
    assert!(!records[0].retired);
}
#[test]
fn stale_event_or_wrong_request_cannot_end_new_request() {
    let mut records = vec![record(31010)];
    let mut e = event();
    e.session = 1;
    assert!(payload::apply_event(&mut records, e, 1, 1, 200, "test").is_err());
    assert_eq!(records[0].state, RequestState::Created);
    payload::apply_event(&mut records, event(), 1, 1, 200, "test").unwrap();
    assert!(payload::apply_event(&mut records, event(), 1, 1, 300, "test").is_err());
}
#[test]
fn retry_keeps_identity_params_and_changes_confirmation_only() {
    let mut r = record(31010);
    r.sent(100, "test");
    assert!(r.needs_retry(1100, 0));
    let WireMessage::Command(commands::MavMessage::COMMAND_LONG(a)) = r.message() else {
        panic!()
    };
    r.sent(1100, "test");
    let WireMessage::Command(commands::MavMessage::COMMAND_LONG(b)) = r.message() else {
        panic!()
    };
    assert_eq!(
        [a.param1, a.param2, a.param3, a.param4],
        [b.param1, b.param2, b.param3, b.param4]
    );
    assert_eq!(b.confirmation, a.confirmation + 1);
    assert!(!r.needs_retry(2100, 1));
    r.retry_allowed = false;
    assert!(!r.needs_retry(2100, 0));
}
#[test]
fn statustext_reassembles_real_ros_golden_events() {
    let f = fixture();
    let mut a = Reassembler::default();
    let mut output = vec![];
    for frame in f["frames"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|v| v["name"].as_str().unwrap().starts_with("event_"))
    {
        let (_, WireMessage::Standard(MavMessage::STATUSTEXT(s))) = wire::Decoder::default()
            .push(&bytes(frame["hex"].as_str().unwrap()))
            .remove(0)
        else {
            panic!()
        };
        if let Some(text) = a.push(1, 191, s.id, s.chunk_seq, &s.text[..], 100).unwrap() {
            output.push(PayloadEvent::parse(&text).unwrap());
        }
    }
    assert_eq!(output.len(), 3);
    assert_eq!(output[2].outcome, "succeeded");
}
#[test]
fn statustext_rejects_missing_reordered_expired_and_cross_source_chunks() {
    for (component, seq, now) in [(191, 2, 100), (191, 1, 1101), (192, 1, 100)] {
        let mut a = Reassembler::default();
        a.push(1, 191, 10, 0, &[b'a'; 50], 0).unwrap();
        assert!(a.push(1, component, 10, seq, &[0; 50], now).is_err());
    }
}
#[test]
fn statustext_overflow_is_bounded() {
    let mut a = Reassembler::default();
    for seq in 0..15 {
        assert!(a.push(1, 191, 10, seq, &[b'a'; 50], 100).unwrap().is_none());
    }
    assert!(a.push(1, 191, 10, 15, &[b'a'; 50], 100).is_err());
}
#[test]
fn stale_capability_blocks_start_but_stops_remain_available() {
    let d = tempfile::tempdir().unwrap();
    let mut e = prepared(d.path());
    e.telemetry.ingest(header(1), &heartbeat(1), 4000, None);
    e.telemetry.ingest(header(191), &heartbeat(191), 4000, None);
    assert!(e.payload_gate(31010, 4000).is_err());
    for c in [31011, 31016, 31019] {
        assert!(e.payload_gate(c, 4000).is_ok());
    }
}
#[test]
fn manual_point_sample_is_allowed_without_gps() {
    let d = tempfile::tempdir().unwrap();
    let mut e = prepared(d.path());
    assert_eq!(e.telemetry.get("gps_fix", 100), None);
    send(&mut e, 31010, 100);
    assert_eq!(e.records.len(), 1);
    assert!(
        e.intent(
            Intent::Mode {
                mode: 10,
                confirmed: true
            },
            100
        )
        .is_err()
    );
}
#[test]
fn standard_ack_never_completes_correlated_start() {
    let d = tempfile::tempdir().unwrap();
    let mut e = prepared(d.path());
    let id = send(&mut e, 31010, 100);
    let ack = commands::MavMessage::COMMAND_ACK(commands::COMMAND_ACK_DATA {
        command: 31010,
        result: 0,
        target_system: 254,
        target_component: 190,
        ..Default::default()
    })
    .into();
    e.ingest(header(191), ack, 200);
    let r = e.records.iter().find(|r| r.id == id).unwrap();
    assert!(!r.receipt);
    assert_eq!(r.state, RequestState::Created);
}
#[test]
fn three_distinct_stops_can_overlap_waiting_sampling() {
    let d = tempfile::tempdir().unwrap();
    let mut e = prepared(d.path());
    send(&mut e, 31010, 100);
    for c in [31011, 31016, 31019] {
        send(&mut e, c, 101);
    }
    assert_eq!(e.records.len(), 4);
    assert_eq!(e.records[1].stop_targets, vec![e.records[0].id.clone()]);
    assert!(e.records[3].stop_targets.is_empty());
}
#[test]
fn timeout_and_same_idle_are_not_completion() {
    let d = tempfile::tempdir().unwrap();
    let mut e = prepared(d.path());
    send(&mut e, 31010, 100);
    e.records[0].sent(100, "test");
    e.telemetry.put("USV_STAT", 0.0, 5101, 191);
    e.tick(5101);
    assert_eq!(e.records[0].state, RequestState::Unknown);
    assert!(!e.records[0].retired);
    assert!(e.safety.outputs_unknown);
}
#[test]
fn late_terminal_and_new_idle_reconcile_unknown_request() {
    let d = tempfile::tempdir().unwrap();
    let mut e = prepared(d.path());
    let id = send(&mut e, 31010, 100);
    e.records[0].sent(100, "test");
    e.tick(5101);
    ingest_event(&mut e, &id, "terminal", "succeeded", 2, 5200);
    assert!(!e.records[0].retired);
    e.telemetry.put("USV_STAT", 0.0, 5201, 191);
    e.tick(5201);
    assert!(e.records[0].retired);
    assert!(!e.safety.outputs_unknown);
}
#[test]
fn ads_stop_does_not_release_unknown_pumps() {
    let d = tempfile::tempdir().unwrap();
    let mut e = prepared(d.path());
    send(&mut e, 31010, 100);
    e.safety.outputs_unknown = true;
    let id = send(&mut e, 31019, 110);
    ingest_event(&mut e, &id, "request", "accepted", 1, 200);
    e.telemetry.put("USV_STAT", 0.0, 201, 191);
    e.tick(201);
    assert!(!e.records[0].retired);
    assert!(e.safety.outputs_unknown);
}
#[test]
fn full_stop_requires_post_receipt_idle_then_releases_old_task() {
    let d = tempfile::tempdir().unwrap();
    let mut e = prepared(d.path());
    send(&mut e, 31010, 100);
    e.safety.outputs_unknown = true;
    let id = send(&mut e, 31011, 110);
    e.telemetry.put("USV_STAT", 0.0, 190, 191);
    ingest_event(&mut e, &id, "request", "accepted", 1, 200);
    assert!(!e.records[0].retired);
    assert!(e.safety.outputs_unknown);
    e.telemetry.put("USV_STAT", 0.0, 201, 191);
    e.tick(201);
    assert!(e.records[0].retired);
    assert!(!e.safety.outputs_unknown);
}
#[test]
fn disconnect_suppresses_retries_and_restart_retains_unknown() {
    let d = tempfile::tempdir().unwrap();
    let mut e = prepared(d.path());
    send(&mut e, 31010, 100);
    e.records[0].sent(100, "test");
    e.lose_link(200, "test disconnect");
    assert!(!e.records[0].needs_retry(1100, e.telemetry.generation));
    drop(e);
    let e = Engine::new(d.path());
    assert_eq!(e.records[0].state, RequestState::Unknown);
    assert!(!e.records[0].retry_allowed);
    assert!(e.safety.outputs_unknown);
}
#[test]
fn propulsion_and_payload_emergency_confirmations_are_independent() {
    let d = tempfile::tempdir().unwrap();
    let mut e = prepared(d.path());
    e.intent(Intent::EmergencyStop { confirmed: true }, 110)
        .unwrap();
    assert!(e.safety.emergency_latched);
    assert!(!e.safety.propulsion_confirmed);
    let id = e.safety.stop_request.clone().unwrap();
    ingest_event(&mut e, &id, "request", "accepted", 1, 200);
    assert!(e.safety.payload_confirmed);
    assert!(!e.safety.propulsion_confirmed);
    assert!(
        e.intent(
            Intent::VerifyStop {
                onsite_confirmed: true
            },
            200
        )
        .is_err()
    );
}
#[test]
fn no_physical_action_without_operator_confirmation() {
    let d = tempfile::tempdir().unwrap();
    let mut e = prepared(d.path());
    assert!(
        e.intent(
            Intent::Payload {
                command: 31010,
                param1: 0.0,
                param2: 0.0,
                confirmed: false
            },
            100
        )
        .is_err()
    );
    assert!(
        e.intent(
            Intent::Arm {
                armed: true,
                confirmed: false
            },
            100
        )
        .is_err()
    );
    assert!(
        e.intent(Intent::EmergencyStop { confirmed: false }, 100)
            .is_err()
    );
    assert!(e.records.is_empty());
}

#[test]
fn unresolved_old_task_is_loaded_beyond_recent_history_limit() {
    let d = tempfile::tempdir().unwrap();
    let store = IdentityStore::open(&d.path().join("i.db")).unwrap();
    let mut records = vec![record(31010)];
    let unresolved = records[0].id.clone();
    for i in 1..=2001 {
        let mut r = record(31017);
        r.created_unix_ms = 1000 + i;
        r.retired = true;
        records.push(r);
    }
    store.save_state(&records, &serde_json::json!({})).unwrap();
    let loaded = store.load().unwrap();
    assert!(loaded.iter().any(|r| r.id == unresolved));
    assert!(
        loaded
            .windows(2)
            .all(|r| r[0].created_unix_ms <= r[1].created_unix_ms)
    );
}
#[test]
fn restarted_pending_stop_cannot_release_new_generation() {
    let d = tempfile::tempdir().unwrap();
    let mut e = prepared(d.path());
    let stop = send(&mut e, 31011, 100);
    drop(e);
    let mut e = prepared(d.path());
    e.safety.outputs_unknown = true;
    ingest_event(&mut e, &stop, "request", "accepted", 1, 200);
    e.telemetry.put("USV_STAT", 0.0, 201, 191);
    e.tick(201);
    assert!(e.safety.outputs_unknown);
    assert_ne!(e.records[0].generation, e.telemetry.generation);
}
#[test]
fn arm_requires_fresh_disarmed_telemetry_and_snapshot_agrees() {
    let d = tempfile::tempdir().unwrap();
    let mut e = prepared(d.path());
    e.telemetry.put("armed", 1.0, 100, 1);
    assert!(!e.snapshot(100).navigation.arm);
    assert!(
        e.intent(
            Intent::Arm {
                armed: true,
                confirmed: true
            },
            100
        )
        .is_err()
    );
    e.telemetry.put("armed", 0.0, 100, 1);
    assert!(e.snapshot(100).navigation.arm);
    e.telemetry.heartbeat_ms = Some(4000);
    assert!(!e.snapshot(4000).navigation.arm);
}

#[test]
fn manual_mode_requires_confirmation_fresh_heartbeat_and_unlocked_safety() {
    let d = tempfile::tempdir().unwrap();
    let mut e = prepared(d.path());
    let manual = |confirmed| Intent::Mode { mode: 0, confirmed };
    assert_eq!(e.telemetry.get("gps_fix", 100), None);
    assert!(e.snapshot(100).navigation.manual);
    assert!(e.intent(manual(false), 100).is_err());
    e.safety.outputs_unknown = true;
    assert!(!e.snapshot(100).navigation.manual);
    assert!(e.intent(manual(true), 100).is_err());
    e.safety.outputs_unknown = false;
    e.safety.emergency_latched = true;
    assert!(!e.snapshot(100).navigation.manual);
    assert!(e.intent(manual(true), 100).is_err());
    e.safety.emergency_latched = false;
    let expired = 100 + HEARTBEAT_TTL_MS + 1;
    assert!(!e.snapshot(expired).navigation.manual);
    assert!(e.intent(manual(true), expired).is_err());
    assert!(e.flight.is_empty());
}

#[test]
fn loiter_requires_fresh_position_and_respects_the_stop_lock() {
    let d = tempfile::tempdir().unwrap();
    let mut e = prepared(d.path());
    let loiter = || Intent::Mode {
        mode: 5,
        confirmed: true,
    };
    assert!(!e.snapshot(100).navigation.loiter);
    assert!(e.intent(loiter(), 100).is_err());
    for (name, value) in [("gps_fix", 3.0), ("latitude", 25.3), ("longitude", 110.4)] {
        e.telemetry.put(name, value, 100, 1);
    }
    assert!(e.snapshot(100).navigation.loiter);
    assert!(e.intent(loiter(), 100).is_ok());
    assert_eq!(e.flight.last().unwrap().desired_value, Some(5.0));
    e.safety.outputs_unknown = true;
    assert!(!e.snapshot(100).navigation.loiter);
    assert!(e.intent(loiter(), 100).is_err());
    e.safety.outputs_unknown = false;
    e.telemetry.heartbeat_ms = Some(4000);
    assert!(!e.snapshot(4000).navigation.loiter);
}

#[test]
fn sampling_auto_requires_verified_route_and_ready_payload() {
    let d = tempfile::tempdir().unwrap();
    let mut e = prepared(d.path());
    let auto = || Intent::Mode {
        mode: 10,
        confirmed: true,
    };
    for (name, value) in [("gps_fix", 3.0), ("latitude", 25.3), ("longitude", 110.4)] {
        e.telemetry.put(name, value, 100, 1);
    }
    assert!(e.snapshot(100).navigation.auto);
    e.mission
        .snapshot
        .items
        .push(usv_core::mission::MissionItem {
            seq: 2,
            command: 42702,
            frame: 0,
            params: [1.0, 255.0, 1800.0, 0.0],
            x: 0,
            y: 0,
            z: 0.0,
            autocontinue: 1,
        });
    assert!(!e.snapshot(100).navigation.auto);
    assert!(e.intent(auto(), 100).is_err());
    e.mission.snapshot.verified = true;
    assert!(e.intent(auto(), 100).is_err());
    e.telemetry.put("USV_ADS", 3.0, 100, 191);
    e.telemetry.put("USV_STAT", 8.0, 100, 191);
    assert!(e.intent(auto(), 100).is_err());
    e.telemetry.put("USV_STAT", 0.0, 100, 191);
    assert!(e.snapshot(100).navigation.auto);
    assert!(e.intent(auto(), 100).is_ok());
}
#[test]
fn underway_survey_auto_requires_verified_route_and_ready_payload() {
    let d = tempfile::tempdir().unwrap();
    let mut e = prepared(d.path());
    let auto = || Intent::Mode {
        mode: 10,
        confirmed: true,
    };
    for (name, value) in [("gps_fix", 3.0), ("latitude", 25.3), ("longitude", 110.4)] {
        e.telemetry.put(name, value, 100, 1);
    }
    e.mission.snapshot.draft = Some(usv_core::mission::MissionDraft {
        version: 1,
        name: Some("走航区域".into()),
        kind: Some(usv_core::mission::MissionKind::UnderwaySurvey),
        speed_mps: None,
        waypoints: vec![usv_core::mission::Waypoint {
            lat: 25.31,
            lon: 110.41,
            altitude: 0.0,
            sample: false,
            timeout_s: 1800,
            speed_mps: None,
        }],
    });
    assert!(!e.snapshot(100).navigation.auto);
    assert!(e.intent(auto(), 100).is_err());

    e.mission.snapshot.verified = true;
    assert!(!e.snapshot(100).navigation.auto);
    assert_eq!(
        e.intent(auto(), 100).unwrap_err(),
        "先点击开始走航，等待载荷进入走航采集"
    );

    e.telemetry.put("USV_STAT", 8.0, 100, 191);
    assert!(!e.snapshot(100).navigation.auto);
    assert_eq!(
        e.intent(auto(), 100).unwrap_err(),
        "等待走航预准备完成后再启动 AUTO"
    );

    e.telemetry.put("USV_STAT", 14.0, 100, 191);
    e.flight.clear();
    assert!(e.snapshot(100).navigation.auto);
    assert!(e.intent(auto(), 100).is_ok());
}

fn setup_underway_engine(dir: &std::path::Path, armed: f64, mode: f64) -> Engine {
    let mut e = Engine::new(dir);
    e.ingest(header(1), heartbeat(1), 100);
    e.ingest(header(191), heartbeat(191), 100);
    for (name, value) in [("USV_PROTO", 1.0), ("USV_STAT", 0.0)] {
        e.telemetry.put(name, value, 100, 191);
    }
    for (name, value) in [
        ("gps_fix", 3.0),
        ("latitude", 25.3),
        ("longitude", 110.4),
        ("armed", armed),
        ("mode", mode),
    ] {
        e.telemetry.put(name, value, 100, 1);
    }
    e.mission.snapshot.draft = Some(usv_core::mission::MissionDraft {
        version: 1,
        name: Some("走航区域".into()),
        kind: Some(usv_core::mission::MissionKind::UnderwaySurvey),
        speed_mps: None,
        waypoints: vec![usv_core::mission::Waypoint {
            lat: 25.31,
            lon: 110.41,
            altitude: 0.0,
            sample: false,
            timeout_s: 1800,
            speed_mps: None,
        }],
    });
    e.mission.snapshot.verified = true;
    e
}

fn ingest_event_with_reason(
    e: &mut Engine,
    id: &str,
    phase: &str,
    outcome: &str,
    reason: &str,
    seq: u32,
    now: u64,
) {
    let r = e.records.iter().find(|r| r.id == id).unwrap();
    let mut ev = event();
    ev.command = r.command;
    ev.request = r.request;
    ev.session = r.session;
    ev.seq = seq;
    ev.phase = phase.into();
    ev.outcome = outcome.into();
    ev.reason = reason.into();
    if phase == "terminal" || phase == "progress" {
        ev.attempt_id = "12345678123456781234567812345678".into();
    }
    let text = format!("USVE1:{}", serde_json::to_string(&ev).unwrap());
    let mut chunks: Vec<_> = text.as_bytes().chunks(50).map(|c| c.to_vec()).collect();
    if text.len() % 50 == 0 {
        chunks.push(vec![]);
    }
    for (idx, chunk) in chunks.iter().enumerate() {
        let mut data = [0u8; 50];
        data[..chunk.len()].copy_from_slice(chunk);
        e.ingest(
            header(191),
            MavMessage::STATUSTEXT(STATUSTEXT_DATA {
                text: data.into(),
                id: (now % 65534 + 1) as u16,
                chunk_seq: idx as u8,
                ..Default::default()
            })
            .into(),
            now,
        );
    }
}

fn inject_flight_ack(e: &mut Engine, command: u16, result: u8, now: u64) {
    let desired_seq = e
        .flight
        .last()
        .and_then(|f| f.desired_field.as_ref())
        .map_or(0, |field| e.telemetry.seq(field));
    let f = e.flight.last_mut().unwrap();
    f.state = "sent".into();
    f.sent_ms = Some(now);
    if f.desired_field.is_some() {
        f.baseline_seq = desired_seq;
    }
    e.ingest(
        MavHeader {
            system_id: 1,
            component_id: 1,
            ..Default::default()
        },
        WireMessage::Command(commands::MavMessage::COMMAND_ACK(
            commands::COMMAND_ACK_DATA {
                command,
                result,
                target_system: 254,
                target_component: 190,
                ..Default::default()
            },
        )),
        now,
    );
}

#[test]
fn underway_31015_allowed_without_spectro_or_baseline() {
    let d = tempfile::tempdir().unwrap();
    let mut e = Engine::new(d.path());
    e.ingest(header(1), heartbeat(1), 100);
    e.ingest(header(191), heartbeat(191), 100);
    e.telemetry.put("USV_PROTO", 1.0, 100, 191);

    for stat in [0.0, 3.0, 9.0, 12.0, 13.0] {
        e.telemetry.put("USV_STAT", stat, 100, 191);
        let snap = e.snapshot(100);
        assert!(!snap.actions.iter().find(|a| a.command == 31010).unwrap().allowed);
        assert!(snap.actions.iter().find(|a| a.command == 31015).unwrap().allowed);
    }
    e.telemetry.put("USV_STAT", 0.0, 100, 191);
    let id = send(&mut e, 31015, 100);
    assert!(e.records.iter().any(|r| r.id == id && r.command == 31015));
}

#[test]
fn underway_autostart_full_cycle_sets_home_auto_and_rtl_on_mission_complete() {
    let d = tempfile::tempdir().unwrap();
    let mut e = setup_underway_engine(d.path(), 1.0, 5.0);
    let id = send(&mut e, 31015, 100);
    assert_eq!(
        e.snapshot(100).underway_autostart.unwrap().stage,
        UnderwayStage::Preparing
    );

    ingest_event_with_reason(&mut e, &id, "request", "accepted", "", 1, 110);
    ingest_event_with_reason(&mut e, &id, "progress", "", "", 2, 115);
    e.telemetry.put("USV_STAT", 14.0, 120, 191);
    e.tick(120);

    let u = e.snapshot(120).underway_autostart.unwrap();
    assert_eq!(u.stage, UnderwayStage::SettingHome);
    assert_eq!(e.flight.last().unwrap().command, 179);

    inject_flight_ack(&mut e, 179, 0, 130);
    e.tick(130);

    let u = e.snapshot(130).underway_autostart.unwrap();
    assert_eq!(u.stage, UnderwayStage::SwitchingAuto);
    assert_eq!(e.flight.last().unwrap().command, 176);
    assert_eq!(e.flight.last().unwrap().desired_value, Some(10.0));

    inject_flight_ack(&mut e, 176, 0, 140);
    e.telemetry.put("mode", 10.0, 140, 1);
    e.tick(140);
    assert_eq!(
        e.snapshot(140).underway_autostart.unwrap().stage,
        UnderwayStage::Sailing
    );

    e.telemetry.put("mode", 5.0, 145, 1);
    e.telemetry.put("USV_STAT", 0.0, 146, 191);
    e.tick(146);
    assert!(!e.records.iter().find(|r| r.id == id).unwrap().retired);
    ingest_event_with_reason(&mut e, &id, "terminal", "succeeded", "mission_complete", 3, 150);
    e.tick(150);
    let u = e.snapshot(150).underway_autostart.unwrap();
    assert_eq!(u.stage, UnderwayStage::ReturningHome);
    assert_eq!(e.flight.last().unwrap().command, 176);
    assert_eq!(e.flight.last().unwrap().desired_value, Some(11.0));

    inject_flight_ack(&mut e, 176, 0, 160);
    e.telemetry.put("mode", 11.0, 160, 1);
    e.tick(160);
    assert_eq!(
        e.snapshot(160).underway_autostart.unwrap().stage,
        UnderwayStage::NavigatingHome
    );
    let mut text = [0u8; 50];
    text[..19].copy_from_slice(b"Reached destination");
    let reached = || MavMessage::STATUSTEXT(STATUSTEXT_DATA { text: text.into(), ..Default::default() }).into();
    e.ingest(header(191), reached(), 165);
    assert_eq!(e.snapshot(165).underway_autostart.unwrap().stage, UnderwayStage::NavigatingHome);
    e.ingest(header(1), reached(), 170);
    assert_eq!(
        e.snapshot(170).underway_autostart.unwrap().stage,
        UnderwayStage::Done
    );
}

#[test]
fn completion_and_rtl_require_fcu_evidence_and_armed_propulsion() {
    let d = tempfile::tempdir().unwrap();
    let mut e = setup_underway_engine(d.path(), 0.0, 5.0);
    let rtl = || Intent::Mode { mode: 11, confirmed: true };
    assert!(!e.snapshot(100).navigation.rtl);
    assert!(e.intent(rtl(), 100).is_err());
    e.telemetry.put("armed", 1.0, 101, 1);
    e.telemetry.put("mode", 10.0, 101, 1);
    let mut text = [0; 50];
    text[..16].copy_from_slice(b"Mission Complete");
    let done = || MavMessage::STATUSTEXT(STATUSTEXT_DATA { text: text.into(), ..Default::default() }).into();
    e.ingest(header(191), done(), 102);
    assert_eq!(e.telemetry.get("mission_complete", 102), None);
    e.ingest(header(1), done(), 103);
    assert_eq!(e.telemetry.get("mission_complete", 103), Some(1.0));
    assert!(e.intent(rtl(), 104).is_ok());
    assert!(e.intent(Intent::Mode { mode: 5, confirmed: true }, 105).is_ok());
    assert_eq!(e.flight.iter().find(|f| f.desired_value == Some(11.0)).unwrap().state, "cancelled");
    e.ingest(header(1), heartbeat(1), 105);
    assert_eq!(e.telemetry.get("mission_complete", 105), None);
}

#[test]
fn underway_autostart_waits_for_arm_then_sets_home() {
    let d = tempfile::tempdir().unwrap();
    let mut e = setup_underway_engine(d.path(), 0.0, 5.0);
    let id = send(&mut e, 31015, 100);
    ingest_event_with_reason(&mut e, &id, "request", "accepted", "", 1, 110);
    ingest_event_with_reason(&mut e, &id, "progress", "", "", 2, 115);
    e.telemetry.put("USV_STAT", 14.0, 120, 191);
    e.tick(120);

    assert_eq!(
        e.snapshot(120).underway_autostart.unwrap().stage,
        UnderwayStage::WaitingArm
    );
    assert!(e.flight.is_empty());

    e.telemetry.put("armed", 1.0, 130, 1);
    e.tick(130);
    assert_eq!(
        e.snapshot(130).underway_autostart.unwrap().stage,
        UnderwayStage::SettingHome
    );
    assert_eq!(e.flight.last().unwrap().command, 179);
}

#[test]
fn underway_autostart_cancelled_by_31016() {
    let d = tempfile::tempdir().unwrap();
    let mut e = setup_underway_engine(d.path(), 1.0, 5.0);
    let _id = send(&mut e, 31015, 100);
    assert_eq!(
        e.snapshot(100).underway_autostart.unwrap().stage,
        UnderwayStage::Preparing
    );

    let _stop_id = send(&mut e, 31016, 110);
    assert_eq!(
        e.snapshot(110).underway_autostart.unwrap().stage,
        UnderwayStage::Cancelled
    );
}

#[test]
fn underway_autostart_does_not_rtl_on_failed_or_non_mission_complete_terminal() {
    for (outcome, reason) in [("failed", "spectrometer_not_ready"), ("succeeded", "survey_completed")] {
        let d = tempfile::tempdir().unwrap();
        let mut e = setup_underway_engine(d.path(), 1.0, 5.0);
        let id = send(&mut e, 31015, 100);
        ingest_event_with_reason(&mut e, &id, "request", "accepted", "", 1, 110);
        ingest_event_with_reason(&mut e, &id, "progress", "", "", 2, 115);
        e.telemetry.put("USV_STAT", 14.0, 120, 191);
        e.tick(120);
        inject_flight_ack(&mut e, 179, 0, 130);
        e.tick(130);
        inject_flight_ack(&mut e, 176, 0, 140);
        e.telemetry.put("mode", 10.0, 140, 1);
        e.tick(140);
        assert_eq!(
            e.snapshot(140).underway_autostart.unwrap().stage,
            UnderwayStage::Sailing
        );
        let flight_count = e.flight.len();

        ingest_event_with_reason(&mut e, &id, "terminal", outcome, reason, 3, 150);
        e.tick(150);
        assert_eq!(
            e.snapshot(150).underway_autostart.unwrap().stage,
            UnderwayStage::Done
        );
        assert_eq!(e.flight.len(), flight_count);
    }
}

#[test]
fn live_set_speed_sends_178_and_does_not_block_subsequent_mode() {
    assert!(usv_core::params::QUICK_PARAM_NAMES.contains(&"MOT_THR_MAX"));
    let d = tempfile::tempdir().unwrap();
    let mut e = prepared(d.path());
    e.telemetry.put("mode", 4.0, 100, 1);
    e.telemetry.put("armed", 1.0, 100, 1);
    assert!(!e.snapshot(100).navigation.change_speed);
    assert!(
        e.intent(
            Intent::SetSpeed {
                speed_mps: 0.6,
                confirmed: true,
            },
            100
        )
        .is_err()
    );

    e.telemetry.put("mode", 10.0, 120, 1);
    assert!(e.snapshot(120).navigation.change_speed);
    e.intent(
        Intent::SetSpeed {
            speed_mps: 0.6,
            confirmed: true,
        },
        120,
    )
    .unwrap();
    assert_eq!(e.flight.last().unwrap().state, "created");
    e.flight.last_mut().unwrap().state = "sent".into();

    let ack_hdr = MavHeader {
        system_id: 1,
        component_id: 1,
        ..Default::default()
    };
    e.ingest(
        ack_hdr,
        WireMessage::Command(commands::MavMessage::COMMAND_ACK(
            commands::COMMAND_ACK_DATA {
                command: 178,
                result: 0,
                target_system: 254,
                target_component: 190,
                ..Default::default()
            },
        )),
        130,
    );
    let last = e.snapshot(130).flight_requests.last().cloned().unwrap();
    assert_eq!(last.command, 178);
    assert_eq!(last.state, "accepted");
    assert!(
        e.intent(
            Intent::Mode {
                mode: 4,
                confirmed: true,
            },
            135
        )
        .is_ok()
    );
}
#[test]
fn mission_stop_creates_hold_and_independent_payload_stop() {
    let d = tempfile::tempdir().unwrap();
    let mut e = prepared(d.path());
    let result = e
        .intent(Intent::StopMission { confirmed: true }, 100)
        .unwrap();
    assert!(result["navigation"]["Ok"].is_string());
    assert!(result["payload"]["Ok"].is_string());
    assert_eq!(e.flight.last().unwrap().command, 176);
    assert_eq!(e.flight.last().unwrap().desired_value, Some(4.0));
    assert_eq!(e.records.last().unwrap().command, 31011);
}
#[test]
fn emergency_can_accept_a_new_full_stop_after_reconnect() {
    let d = tempfile::tempdir().unwrap();
    let mut e = prepared(d.path());
    e.intent(Intent::EmergencyStop { confirmed: true }, 110)
        .unwrap();
    e.lose_link(200, "test");
    e.ingest(header(1), heartbeat(1), 300);
    e.ingest(header(191), heartbeat(191), 300);
    let id = send(&mut e, 31011, 310);
    assert_eq!(e.safety.stop_request.as_deref(), Some(id.as_str()));
    ingest_event(&mut e, &id, "request", "accepted", 1, 400);
    assert!(e.safety.payload_confirmed);
    assert!(!e.safety.propulsion_confirmed);
}

#[test]
fn all_connection_settings_survive_restart_and_manual_disconnect() {
    for config in [
        ConnectionConfig::Serial {
            port: "COM14".into(),
            baud: 115200,
        },
        ConnectionConfig::Udp {
            bind: "0.0.0.0:14550".into(),
            peer: Some("127.0.0.1:14551".into()),
        },
        ConnectionConfig::Tcp {
            host: "10.42.0.1".into(),
            port: 5760,
        },
    ] {
        let d = tempfile::tempdir().unwrap();
        let profile = SavedConnection {
            config: config.clone(),
            target_system: Some(7),
        };
        let mut engine = Engine::new(d.path());
        engine
            .intent(
                Intent::Connect {
                    config: config.clone(),
                    target_system: profile.target_system,
                },
                10,
            )
            .unwrap();
        engine.intent(Intent::Disconnect, 20).unwrap();
        assert!(engine.snapshot(20).connection.is_none());
        assert_eq!(engine.snapshot(20).saved_connection, Some(profile.clone()));
        drop(engine);
        let mut restarted = Engine::new(d.path());
        assert_eq!(restarted.snapshot(0).saved_connection, Some(profile));
        assert_eq!(restarted.snapshot(0).connection, Some(config));
        restarted.ingest(header(1), heartbeat(1), 100);
        assert!(
            restarted.telemetry.system_id.is_none(),
            "restored target sysid filters other vessels"
        );
        let mut target = header(1);
        target.system_id = 7;
        restarted.ingest(target, heartbeat(1), 110);
        assert_eq!(restarted.telemetry.system_id, Some(7));
    }
}

#[test]
fn malformed_saved_connection_can_be_replaced_without_disabling_control_storage() {
    let d = tempfile::tempdir().unwrap();
    let store = IdentityStore::open(&d.path().join("identity.sqlite")).unwrap();
    store
        .set_meta(
            "connection",
            &json!({"config":{"kind":"serial","port":"COM14","baud":0},"target_system":1}),
        )
        .unwrap();
    drop(store);
    let mut engine = Engine::new(d.path());
    assert!(engine.snapshot(0).connection.is_none());
    assert!(engine.snapshot(0).connection_error.is_some());
    assert!(engine.snapshot(0).identity_error.is_none());
    let valid = ConnectionConfig::Serial {
        port: "COM14".into(),
        baud: 115200,
    };
    engine
        .intent(
            Intent::Connect {
                config: valid.clone(),
                target_system: None,
            },
            10,
        )
        .unwrap();
    assert!(engine.snapshot(10).connection_error.is_none());
    assert!(
        engine
            .intent(
                Intent::Connect {
                    config: valid.clone(),
                    target_system: Some(0)
                },
                20
            )
            .is_err()
    );
    drop(engine);
    let restarted = Engine::new(d.path());
    assert_eq!(
        restarted.snapshot(0).saved_connection.unwrap(),
        SavedConnection {
            config: valid,
            target_system: None
        }
    );
}

fn ingest_payload_telemetry(e: &mut Engine, status: f64, now: u64) {
    e.ingest(header(1), heartbeat(1), now);
    e.ingest(header(191), heartbeat(191), now);
    for (name, value) in [
        ("USV_PROTO", 1.0),
        ("USV_STAT", status),
        ("USV_VLD", 1.0),
        ("USV_BSET", 1.0),
        ("USV_VOLT", 1.2),
    ] {
        e.telemetry.put(name, value, now, 191);
    }
    e.tick(now);
}

#[test]
fn restart_during_running_sampling_resyncs_outputs_and_accepts_same_seq_replay() {
    let d = tempfile::tempdir().unwrap();
    let mut e = prepared(d.path());
    let id = send(&mut e, 31010, 100);
    e.records[0].sent(100, "test");
    ingest_event(&mut e, &id, "request", "accepted", 1, 120);
    ingest_event(&mut e, &id, "progress", "", 2, 150);
    drop(e);

    let mut e = Engine::new(d.path());
    assert_eq!(e.records[0].state, RequestState::Unknown);
    assert!(e.safety.outputs_unknown);

    ingest_payload_telemetry(&mut e, 1.0, 300);
    assert!(!e.safety.outputs_unknown);
    assert!(e.payload_gate(31012, 300).is_ok());
    assert!(e.snapshot(300).navigation.manual);
    assert!(e.payload_gate(31010, 300).is_err());

    ingest_event(&mut e, &id, "progress", "", 2, 350);
    assert_eq!(e.records[0].state, RequestState::Executing);

    let ignored_before = e
        .snapshot(350)
        .diagnostics
        .iter()
        .filter(|d| d.kind == "usve1_ignored")
        .count();
    ingest_event(&mut e, &id, "progress", "", 2, 360);
    let ignored_after = e
        .snapshot(360)
        .diagnostics
        .iter()
        .filter(|d| d.kind == "usve1_ignored")
        .count();
    assert_eq!(ignored_after, ignored_before + 1);

    ingest_payload_telemetry(&mut e, 0.0, 400);
    assert!(e.records[0].retired);
    assert!(e.payload_gate(31010, 400).is_ok());
}

#[test]
fn restart_before_idle_after_terminal_recovers_via_same_seq_terminal_replay() {
    let d = tempfile::tempdir().unwrap();
    let mut e = prepared(d.path());
    let id = send(&mut e, 31010, 100);
    e.records[0].sent(100, "test");
    ingest_event(&mut e, &id, "request", "accepted", 1, 120);
    ingest_event(&mut e, &id, "terminal", "succeeded", 2, 150);
    drop(e);

    let mut e = Engine::new(d.path());
    assert!(e.safety.outputs_unknown);
    assert_eq!(e.records[0].state, RequestState::Unknown);
    assert_eq!(e.records[0].end_status_seq, None);

    ingest_payload_telemetry(&mut e, 0.0, 300);
    assert!(e.safety.outputs_unknown);
    assert!(!e.records[0].retired);

    ingest_event(&mut e, &id, "terminal", "succeeded", 2, 350);
    assert_eq!(e.records[0].state, RequestState::Succeeded);
    assert!(e.records[0].end_status_seq.is_some());
    assert!(!e.records[0].retired);

    ingest_payload_telemetry(&mut e, 0.0, 400);
    assert!(e.records[0].retired);
    assert!(!e.safety.outputs_unknown);
}

#[test]
fn unacknowledged_task_and_uncertain_ros_radio_and_cleanup_failed_stay_locked() {
    let d1 = tempfile::tempdir().unwrap();
    let mut e1 = prepared(d1.path());
    send(&mut e1, 31010, 100);
    e1.records[0].sent(100, "test");
    e1.tick(5101);
    assert_eq!(e1.records[0].state, RequestState::Unknown);
    assert!(!e1.records[0].receipt);
    assert!(e1.safety.outputs_unknown);
    ingest_payload_telemetry(&mut e1, 1.0, 5200);
    assert!(e1.safety.outputs_unknown);

    let d2 = tempfile::tempdir().unwrap();
    let mut e2 = prepared(d2.path());
    let id2 = send(&mut e2, 31010, 100);
    e2.records[0].sent(100, "test");
    ingest_event(&mut e2, &id2, "request", "accepted", 1, 120);
    drop(e2);
    IdentityStore::open(&d2.path().join("identity.sqlite"))
        .unwrap()
        .set_meta("ros_radio_inflight", &true)
        .unwrap();
    let mut e2 = Engine::new(d2.path());
    assert!(e2.safety.outputs_unknown);
    ingest_payload_telemetry(&mut e2, 1.0, 300);
    assert!(e2.safety.outputs_unknown);
    ingest_event(&mut e2, &id2, "terminal", "succeeded", 2, 350);
    ingest_payload_telemetry(&mut e2, 0.0, 400);
    assert!(e2.records[0].retired);
    assert!(e2.safety.outputs_unknown);
    let stop2 = send(&mut e2, 31011, 410);
    ingest_event(&mut e2, &stop2, "request", "accepted", 1, 420);
    ingest_payload_telemetry(&mut e2, 0.0, 450);
    assert!(!e2.safety.outputs_unknown);
    drop(e2);
    let e2_restarted = Engine::new(d2.path());
    assert!(!e2_restarted.snapshot(0).safety.outputs_unknown);

    let d3 = tempfile::tempdir().unwrap();
    let mut e3 = prepared(d3.path());
    let id3 = send(&mut e3, 31010, 100);
    e3.records[0].sent(100, "test");
    ingest_event(&mut e3, &id3, "request", "accepted", 1, 120);
    ingest_payload_telemetry(&mut e3, 1.0, 150);
    let r = e3.records.iter().find(|r| r.id == id3).unwrap();
    let mut ev = event();
    ev.command = r.command;
    ev.request = r.request;
    ev.session = r.session;
    ev.seq = 2;
    ev.phase = "terminal".into();
    ev.outcome = "failed".into();
    ev.attempt_id = "12345678123456781234567812345678".into();
    ev.cleanup_failed = true;
    let text = format!("USVE1:{}", serde_json::to_string(&ev).unwrap());
    let mut data = [0u8; 50];
    for (seq, chunk) in text.as_bytes().chunks(50).enumerate() {
        data.fill(0);
        data[..chunk.len()].copy_from_slice(chunk);
        e3.ingest(
            header(191),
            MavMessage::STATUSTEXT(STATUSTEXT_DATA {
                text: data.into(),
                id: 99,
                chunk_seq: seq as u8,
                ..Default::default()
            })
            .into(),
            200,
        );
    }
    assert!(e3.safety.outputs_unknown);
    ingest_payload_telemetry(&mut e3, 1.0, 220);
    ingest_payload_telemetry(&mut e3, 0.0, 240);
    assert!(!e3.records[0].retired);
    assert!(e3.safety.outputs_unknown);
    let stop3 = send(&mut e3, 31011, 300);
    ingest_event(&mut e3, &stop3, "request", "accepted", 1, 310);
    ingest_payload_telemetry(&mut e3, 0.0, 320);
    assert!(!e3.safety.outputs_unknown);
}

#[test]
fn standard_ack_persists_observed_evidence_without_completing_request() {
    let d = tempfile::tempdir().unwrap();
    let mut e = prepared(d.path());
    let id = send(&mut e, 31010, 100);
    let ack = commands::MavMessage::COMMAND_ACK(commands::COMMAND_ACK_DATA {
        command: 31010,
        result: 0,
        target_system: 254,
        target_component: 190,
        ..Default::default()
    })
    .into();
    e.ingest(header(191), ack, 200);
    let r = e.records.iter().find(|r| r.id == id).unwrap();
    assert!(!r.receipt);
    assert_eq!(r.state, RequestState::Created);
    let obs = r
        .observed_ack
        .as_ref()
        .expect("observed_ack should be recorded");
    assert_eq!(obs.at_ms, 200);
    assert_eq!(obs.result, 0);
    assert_eq!(obs.clock_id, r.clock_id);

    drop(e);
    let store = IdentityStore::open(&d.path().join("identity.sqlite")).unwrap();
    let loaded = store.load().unwrap();
    let persisted = loaded.iter().find(|r| r.id == id).unwrap();
    assert!(!persisted.receipt);
    assert_eq!(persisted.state, RequestState::Created);
    let persisted_obs = persisted
        .observed_ack
        .as_ref()
        .expect("observed_ack should persist across restart");
    assert_eq!(persisted_obs.at_ms, 200);
    assert_eq!(persisted_obs.result, 0);
}

#[test]
fn standard_ack_after_fast_single_step_usve1_records_on_latest_only() {
    let d = tempfile::tempdir().unwrap();
    let mut e = prepared(d.path());
    let old_id = send(&mut e, 31017, 100);
    ingest_event(&mut e, &old_id, "request", "accepted", 1, 150);
    e.records[0].retired = true;

    // Wait beyond 31017 timeout (5000ms) so old record is out of window.
    e.ingest(header(1), heartbeat(1), 10000);
    e.ingest(header(191), heartbeat(191), 10000);
    for (name, value) in [
        ("USV_PROTO", 1.0),
        ("USV_STAT", 0.0),
        ("USV_VLD", 1.0),
        ("USV_BSET", 1.0),
        ("USV_VOLT", 1.2),
    ] {
        e.telemetry.put(name, value, 10000, 191);
    }
    let new_id = send(&mut e, 31017, 10000);
    ingest_event(&mut e, &new_id, "request", "accepted", 1, 10040);
    let ack = commands::MavMessage::COMMAND_ACK(commands::COMMAND_ACK_DATA {
        command: 31017,
        result: 0,
        target_system: 254,
        target_component: 190,
        ..Default::default()
    })
    .into();
    e.ingest(header(191), ack, 10090);

    let old_rec = e.records.iter().find(|r| r.id == old_id).unwrap();
    let new_rec = e.records.iter().find(|r| r.id == new_id).unwrap();
    assert!(old_rec.observed_ack.is_none());
    let obs = new_rec
        .observed_ack
        .as_ref()
        .expect("latest 31017 should record observed_ack even after fast USVE1");
    assert_eq!(obs.at_ms, 10090);
    assert_eq!(obs.result, 0);
}

#[test]
fn calibrate_31014_axis_bitmask_allows_uncalibrated_skipped_axes() {
    let d = tempfile::tempdir().unwrap();
    let mut e = prepared(d.path());
    e.telemetry.put("PUMP_X", -1.0, 100, 191);
    e.telemetry.put("PUMP_Y", 12.0, 100, 191);
    e.telemetry.put("PUMP_Z", 34.0, 100, 191);
    e.telemetry.put("PUMP_A", 56.0, 100, 191);

    // Mask 14 = Y/Z/A skips uncalibrated X.
    assert!(e.payload_gate_with_params(31014, [14.0, 0.0], 100).is_ok());
    // Default action readiness (param1 = 0) stays enabled when at least one axis is calibrated.
    assert!(e.payload_gate(31014, 100).is_ok());
    // Requesting X explicitly (mask 1) must still fail when X is uncalibrated.
    assert!(e.payload_gate_with_params(31014, [1.0, 0.0], 100).is_err());
    // Invalid bitmask is rejected.
    assert!(e.payload_gate_with_params(31014, [16.0, 0.0], 100).is_err());
}

#[test]
fn underway_preflight_runs_without_gps_then_pauses_in_waiting_gps_and_resumes_when_gps_recovers() {
    let d = tempfile::tempdir().unwrap();
    let mut e = Engine::new(d.path());
    e.ingest(header(1), heartbeat(1), 100);
    e.ingest(header(191), heartbeat(191), 100);
    for (name, value) in [("USV_PROTO", 1.0), ("USV_STAT", 0.0)] {
        e.telemetry.put(name, value, 100, 191);
    }
    for (name, value) in [("gps_fix", 0.0), ("armed", 1.0), ("mode", 5.0)] {
        e.telemetry.put(name, value, 100, 1);
    }
    e.mission.snapshot.draft = Some(usv_core::mission::MissionDraft {
        version: 1,
        name: Some("走航区域".into()),
        kind: Some(usv_core::mission::MissionKind::UnderwaySurvey),
        speed_mps: None,
        waypoints: vec![usv_core::mission::Waypoint {
            lat: 25.31,
            lon: 110.41,
            altitude: 0.0,
            sample: false,
            timeout_s: 1800,
            speed_mps: None,
        }],
    });
    e.mission.snapshot.verified = true;

    // 1. Preflight starts cleanly without GPS.
    let id = send(&mut e, 31015, 100);
    assert_eq!(
        e.snapshot(100).underway_autostart.unwrap().stage,
        UnderwayStage::Preparing
    );

    // 2. Preflight completes with execution evidence -> pauses in WaitingGps without HOME/AUTO.
    ingest_event_with_reason(&mut e, &id, "request", "accepted", "", 1, 110);
    ingest_event_with_reason(&mut e, &id, "progress", "", "", 2, 115);
    e.telemetry.put("USV_STAT", 14.0, 120, 191);
    e.tick(120);

    let waiting = e.snapshot(120).underway_autostart.unwrap();
    assert_eq!(waiting.stage, UnderwayStage::WaitingGps);
    assert!(waiting.detail.contains("GPS 无效"));
    assert!(waiting.detail.contains("暂停切 AUTO"));
    assert!(e.flight.is_empty());

    // 3. Advancing time for 30s with heartbeats keeps WaitingGps alive (never fails or sends 179/176).
    for ts in [10_000u64, 20_000, 30_000] {
        e.ingest(header(1), heartbeat(1), ts);
        e.ingest(header(191), heartbeat(191), ts);
        e.telemetry.put("USV_PROTO", 1.0, ts, 191);
        e.telemetry.put("USV_STAT", 14.0, ts, 191);
        e.telemetry.put("gps_fix", 0.0, ts, 1);
        e.telemetry.put("armed", 1.0, ts, 1);
        e.telemetry.put("mode", 5.0, ts, 1);
        e.tick(ts);
        let held = e.snapshot(ts).underway_autostart.unwrap();
        assert_eq!(held.stage, UnderwayStage::WaitingGps);
        assert!(e.flight.is_empty());
    }

    // 4. Once GPS becomes valid, engine automatically proceeds to SettingHome -> SwitchingAuto -> Sailing.
    e.telemetry.put("gps_fix", 3.0, 30_100, 1);
    e.telemetry.put("latitude", 25.3, 30_100, 1);
    e.telemetry.put("longitude", 110.4, 30_100, 1);
    e.tick(30_100);
    let setting = e.snapshot(30_100).underway_autostart.unwrap();
    assert_eq!(setting.stage, UnderwayStage::SettingHome);
    assert_eq!(e.flight.last().unwrap().command, 179);

    inject_flight_ack(&mut e, 179, 0, 30_110);
    e.tick(30_110);
    assert_eq!(
        e.snapshot(30_110).underway_autostart.unwrap().stage,
        UnderwayStage::SwitchingAuto
    );
    assert_eq!(e.flight.last().unwrap().command, 176);

    inject_flight_ack(&mut e, 176, 0, 30_120);
    e.telemetry.put("mode", 10.0, 30_120, 1);
    e.tick(30_120);
    assert_eq!(
        e.snapshot(30_120).underway_autostart.unwrap().stage,
        UnderwayStage::Sailing
    );
}

#[test]
fn underway_waiting_gps_cancels_cleanly_on_stop() {
    let d = tempfile::tempdir().unwrap();
    let mut e = Engine::new(d.path());
    e.ingest(header(1), heartbeat(1), 100);
    e.ingest(header(191), heartbeat(191), 100);
    for (name, value) in [("USV_PROTO", 1.0), ("USV_STAT", 0.0)] {
        e.telemetry.put(name, value, 100, 191);
    }
    for (name, value) in [("gps_fix", 0.0), ("armed", 1.0), ("mode", 5.0)] {
        e.telemetry.put(name, value, 100, 1);
    }
    e.mission.snapshot.draft = Some(usv_core::mission::MissionDraft {
        version: 1,
        name: Some("走航区域".into()),
        kind: Some(usv_core::mission::MissionKind::UnderwaySurvey),
        speed_mps: None,
        waypoints: vec![usv_core::mission::Waypoint {
            lat: 25.31,
            lon: 110.41,
            altitude: 0.0,
            sample: false,
            timeout_s: 1800,
            speed_mps: None,
        }],
    });
    e.mission.snapshot.verified = true;

    let id = send(&mut e, 31015, 100);
    ingest_event_with_reason(&mut e, &id, "request", "accepted", "", 1, 110);
    ingest_event_with_reason(&mut e, &id, "progress", "", "", 2, 115);
    e.telemetry.put("USV_STAT", 14.0, 120, 191);
    e.tick(120);
    assert_eq!(
        e.snapshot(120).underway_autostart.unwrap().stage,
        UnderwayStage::WaitingGps
    );

    let _stop = send(&mut e, 31016, 130);
    assert_eq!(
        e.snapshot(130).underway_autostart.unwrap().stage,
        UnderwayStage::Cancelled
    );
    assert!(e.flight.is_empty());
}

#[test]
fn underway_rejects_skipped_preflight_when_stat_14_arrives_without_execution_evidence() {
    let d = tempfile::tempdir().unwrap();
    let mut e = setup_underway_engine(d.path(), 1.0, 5.0);
    let id = send(&mut e, 31015, 100);
    ingest_event_with_reason(&mut e, &id, "request", "accepted", "", 1, 120);
    e.telemetry.put("USV_STAT", 14.0, 500, 191);
    e.telemetry.put("USV_STOT", 0.0, 500, 191);
    e.telemetry.put("USV_LTOT", 1.0, 500, 191);
    e.tick(500);

    // Within grace window, must remain Preparing and never issue HOME/AUTO.
    let mid = e.snapshot(500).underway_autostart.unwrap();
    assert_eq!(mid.stage, UnderwayStage::Preparing);
    assert!(!mid.preflight_skipped);
    assert!(e.flight.is_empty());

    // After empty-steps grace period, reject false preflight completion and block AUTO.
    e.tick(2_100);
    let failed = e.snapshot(2_100).underway_autostart.unwrap();
    assert_eq!(failed.stage, UnderwayStage::Failed);
    assert!(failed.preflight_skipped);
    assert!(e.flight.is_empty());
    assert!(!e.snapshot(2_100).navigation.auto);
    assert!(
        e.intent(
            Intent::Mode {
                mode: 10,
                confirmed: true,
            },
            2_100,
        )
        .is_err()
    );

    // Sending 31016 clears the terminal underway banner.
    let _stop = send(&mut e, 31016, 2_200);
    assert!(e.snapshot(2_200).underway_autostart.is_none());
}

#[test]
fn telemetry_ingests_servo_rc_yawspeed_and_throttle() {
    let mut t = Telemetry::default();
    t.ingest(header(1), &heartbeat(1), 100, None);
    t.ingest(
        header(1),
        &MavMessage::SERVO_OUTPUT_RAW(SERVO_OUTPUT_RAW_DATA {
            servo1_raw: 1560,
            servo3_raw: 1500,
            ..Default::default()
        })
        .into(),
        200,
        None,
    );
    t.ingest(
        header(1),
        &MavMessage::RC_CHANNELS(RC_CHANNELS_DATA {
            chan1_raw: 1498,
            chan3_raw: 1625,
            ..Default::default()
        })
        .into(),
        200,
        None,
    );
    t.ingest(
        header(1),
        &MavMessage::ATTITUDE(ATTITUDE_DATA {
            yawspeed: std::f32::consts::FRAC_PI_4,
            ..Default::default()
        })
        .into(),
        200,
        None,
    );
    t.ingest(
        header(1),
        &MavMessage::VFR_HUD(VFR_HUD_DATA {
            throttle: 42,
            ..Default::default()
        })
        .into(),
        200,
        None,
    );
    assert_eq!(t.get("servo1_raw", 200), Some(1560.0));
    assert_eq!(t.get("servo3_raw", 200), Some(1500.0));
    assert_eq!(t.get("rc1_raw", 200), Some(1498.0));
    assert_eq!(t.get("rc3_raw", 200), Some(1625.0));
    assert!((t.get("yawspeed", 200).unwrap() - 45.0).abs() < 1e-4);
    assert_eq!(t.get("throttle", 200), Some(42.0));
}

#[test]
fn motor_test_enforces_safety_gates_and_logs_fcu_statustext() {
    let d = tempfile::tempdir().unwrap();
    let mut e = prepared(d.path());
    e.telemetry.put("mode", 0.0, 100, 1);

    // Unconfirmed rejected
    assert!(
        e.intent(
            Intent::MotorTest {
                generation: e.telemetry.generation,
                side: "left".into(),
                pwm: 1550,
                duration_s: 1.2,
                allow_full_range: false,
                confirmed: false,
            },
            100,
        )
        .is_err()
    );
    // Out-of-safe-range rejected unless allow_full_range=true
    assert!(
        e.intent(
            Intent::MotorTest {
                generation: e.telemetry.generation,
                side: "left".into(),
                pwm: 1800,
                duration_s: 1.2,
                allow_full_range: false,
                confirmed: true,
            },
            100,
        )
        .is_err()
    );
    // AUTO mode rejected
    e.telemetry.put("mode", 10.0, 110, 1);
    assert!(
        e.intent(
            Intent::MotorTest {
                generation: e.telemetry.generation,
                side: "left".into(),
                pwm: 1550,
                duration_s: 1.2,
                allow_full_range: false,
                confirmed: true,
            },
            110,
        )
        .is_err()
    );
    // Emergency latch rejected
    e.telemetry.put("mode", 0.0, 120, 1);
    e.safety.emergency_latched = true;
    assert!(
        e.intent(
            Intent::MotorTest {
                generation: e.telemetry.generation,
                side: "left".into(),
                pwm: 1550,
                duration_s: 1.2,
                allow_full_range: false,
                confirmed: true,
            },
            120,
        )
        .is_err()
    );
    e.safety.emergency_latched = false;

    // Valid command in MANUAL creates DO_MOTOR_TEST (209) flight request
    let res = e
        .intent(
            Intent::MotorTest {
                generation: e.telemetry.generation,
                side: "right".into(),
                pwm: 1800,
                duration_s: 1.5,
                allow_full_range: true,
                confirmed: true,
            },
            130,
        )
        .unwrap();
    assert!(res["request_id"].as_str().is_some());
    assert_eq!(e.flight.last().unwrap().command, 209);

    // FCU STATUSTEXT (component_id=1) is captured in diagnostics
    let mut txt = [0u8; 50];
    let raw_msg = b"Motor Test: Safety switch";
    txt[..raw_msg.len()].copy_from_slice(raw_msg);
    e.ingest(
        header(1),
        MavMessage::STATUSTEXT(STATUSTEXT_DATA {
            text: txt.into(),
            severity: MavSeverity::MAV_SEVERITY_CRITICAL,
            ..Default::default()
        })
        .into(),
        140,
    );
    assert!(e.snapshot(140).diagnostics.iter().any(|diag| {
        diag.kind == "fcu_statustext"
            && diag.detail["text"].as_str() == Some("Motor Test: Safety switch")
    }));
}

#[test]
fn motor_test_and_stop_transmit_exact_command_long_over_wire() {
    use std::{
        io::{Read, Write},
        net::TcpListener,
        time::{Duration, Instant},
    };
    use usv_core::station::Station;

    let d = tempfile::tempdir().unwrap();
    let station = Station::start(d.path()).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    station
        .dispatch(Intent::Connect {
            config: ConnectionConfig::Tcp {
                host: "127.0.0.1".into(),
                port,
            },
            target_system: Some(1),
        })
        .unwrap();
    let (mut peer, _) = listener.accept().unwrap();
    peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();

    let hb_bytes = wire::encode(header(1), &heartbeat(1)).unwrap();
    peer.write_all(&hb_bytes).unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        if station.snapshot().unwrap().link == "connected" {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(station.snapshot().unwrap().link, "connected");

    station
        .dispatch(Intent::MotorTest {
            generation: station.snapshot().unwrap().telemetry.generation,
            side: "left".into(),
            pwm: 1560,
            duration_s: 1.2,
            allow_full_range: false,
            confirmed: true,
        })
        .unwrap();
    let mut decoder = wire::Decoder::default();
    let mut buf = [0u8; 4096];
    let mut motor_cmds = vec![];
    let started = Instant::now();
    while started.elapsed() < Duration::from_secs(3) && motor_cmds.len() < 2 {
        let n = peer.read(&mut buf).unwrap();
        assert_ne!(n, 0);
        for (_, msg) in decoder.push(&buf[..n]) {
            if let WireMessage::Command(commands::MavMessage::COMMAND_LONG(c)) = msg
                && c.command == 209
            {
                motor_cmds.push((c.param1, c.param2, c.param3, c.param4));
                if motor_cmds.len() == 1 {
                    assert_eq!(
                        station.dispatch(Intent::StopMotorTest).unwrap()["stop_queued"],
                        true
                    );
                }
            }
        }
    }
    assert_eq!(
        motor_cmds,
        [(3.0, 1.0, 1560.0, 1.2), (3.0, 1.0, 1500.0, 0.0)]
    );
}
