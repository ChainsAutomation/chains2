"""Tests for the BLE presence and passive sensor service."""

import struct
import pytest

from chains_automation.services.ble import BLE, BLETracker
from chains_automation.services.ble_decoders import (
    APPLE_COMPANY_ID,
    BTHOME_V2_UUID,
    MIBEACON_UUID,
    decode_advertisement,
    decode_bthome_v2,
    decode_mibeacon,
    normalize_ibeacon_spec,
    normalize_mac,
    parse_ibeacon,
)


def test_normalize_mac_and_ibeacon():
    assert normalize_mac("AA-BB-CC-DD-EE-FF") == "aa:bb:cc:dd:ee:ff"
    assert normalize_mac("aabbccddeeff") == "aa:bb:cc:dd:ee:ff"
    assert normalize_mac("invalid") is None

    spec = normalize_ibeacon_spec("ibeacon:550e8400-e29b-41d4-a716-446655440000:10:20")
    assert spec == ("550e8400-e29b-41d4-a716-446655440000", 10, 20)
    assert normalize_ibeacon_spec("ibeacon:bad:1:2") is None

    uuid_bytes = bytes.fromhex("550e8400e29b41d4a716446655440000")
    payload = b"\x02\x15" + uuid_bytes + struct.pack(">HHb", 10, 20, -59)
    assert parse_ibeacon({APPLE_COMPANY_ID: payload}) == spec


def test_decode_bthome_v2_climate_and_button():
    # Header 0x40 = BTHome v2, unencrypted.
    # 0x00 packet_id=9, 0x01 battery=94%, 0x02 temp=23.45C (2345), 0x03 hum=51.20% (5120), 0x21 motion=1, 0x3A double_press (2)
    payload = (
        b"\x40"
        + b"\x00\x09"
        + b"\x01\x5e"
        + b"\x02" + struct.pack("<h", 2345)
        + b"\x03" + struct.pack("<H", 5120)
        + b"\x21\x01"
        + b"\x3a\x02"
    )
    decoded = decode_bthome_v2(payload)
    assert decoded is not None
    assert decoded.protocol == "bthome_v2"
    assert decoded.packet_id == 9
    assert decoded.values == {"battery": 94, "temperature": 23.45, "humidity": 51.2, "motion": True}
    assert decoded.buttons == ("double_press",)

    # Encrypted BTHome v2 frame (bit 0 set) is ignored.
    assert decode_bthome_v2(b"\x41\x01\x5e") is None


def test_decode_mibeacon_temp_humidity_and_battery():
    # frame_ctrl: has_mac (0x10) | has_object (0x40) = 0x0050, product_id=0x055B, frame_cnt=7
    frame_ctrl = 0x0050
    mac_le = bytes.fromhex("33221138c1a4")
    obj_th = struct.pack("<HBhH", 0x100D, 4, 215, 482)  # 21.5C, 48.2%
    obj_bat = struct.pack("<HBB", 0x100A, 1, 88)
    payload = struct.pack("<HHB", frame_ctrl, 0x055B, 7) + mac_le + obj_th + obj_bat

    decoded = decode_mibeacon(payload)
    assert decoded is not None
    assert decoded.protocol == "mibeacon"
    assert decoded.packet_id == 7
    assert decoded.values == {"temperature": 21.5, "humidity": 48.2, "battery": 88}

    # Encrypted MiBeacon (bit 3 set) is ignored.
    enc_payload = struct.pack("<HHB", frame_ctrl | 0x0008, 0x055B, 8) + mac_le + obj_bat
    assert decode_mibeacon(enc_payload) is None

    # Wrapper dispatches by UUID.
    assert decode_advertisement({MIBEACON_UUID.upper(): payload}) == decoded


def test_tracker_beacon_presence_and_rssi_throttle():
    tracker = BLETracker(
        scanner_name="living-room",
        away_grace=60.0,
        rssi_interval=10.0,
        discover_sensors=False,
        beacons={
            "keys": "aa:bb:cc:dd:ee:01",
            "tag": "ibeacon:550e8400-e29b-41d4-a716-446655440000:1:2",
        },
        beacon_names={"keys": "Chris's Keys"},
        sensors={},
        sensor_names={},
    )

    # First sighting -> arrived immediately.
    acts = tracker.handle_advertisement(1000.0, "AA:BB:CC:DD:EE:01", -62)
    assert len(acts) == 1
    assert acts[0].kind == "arrived"
    assert acts[0].device_id == "keys"
    assert acts[0].event_data["scanner"] == "living-room"

    # Sighting within rssi_interval -> throttled.
    assert tracker.handle_advertisement(1005.0, "aa:bb:cc:dd:ee:01", -64) == []

    # Sighting after rssi_interval -> beacon_state update (no arrived event).
    acts = tracker.handle_advertisement(1011.0, "aa:bb:cc:dd:ee:01", -65)
    assert len(acts) == 1
    assert acts[0].kind == "beacon_state"
    assert acts[0].values["rssi"] == -65

    # iBeacon sighting with randomized MAC still matches.
    ib_payload = b"\x02\x15" + bytes.fromhex("550e8400e29b41d4a716446655440000") + struct.pack(">HHb", 1, 2, -59)
    acts = tracker.handle_advertisement(1015.0, "de:ad:be:ef:00:01", -70, manufacturer_data={APPLE_COMPANY_ID: ib_payload})
    assert len(acts) == 1
    assert acts[0].kind == "arrived"
    assert acts[0].device_id == "tag"

    # Before grace expires -> no departure.
    assert tracker.check_expirations(1070.0) == []

    # After keys last_seen (1011) + 60s -> keys departs; tag still present (last_seen 1015).
    dep = tracker.check_expirations(1071.5)
    assert len(dep) == 1
    assert dep[0].kind == "departed"
    assert dep[0].device_id == "keys"


def test_tracker_sensor_discovery_and_button_dedup():
    tracker = BLETracker(
        scanner_name="hallway",
        away_grace=60.0,
        rssi_interval=10.0,
        discover_sensors=True,
        beacons={},
        beacon_names={},
        sensors={"bath": "a4:c1:38:11:22:33"},
        sensor_names={"bath": "Bathroom"},
    )

    # Configured sensor reading.
    bthome_temp = b"\x40\x00\x01\x02" + struct.pack("<h", 2200)
    acts = tracker.handle_advertisement(2000.0, "a4:c1:38:11:22:33", -58, service_data={BTHOME_V2_UUID: bthome_temp})
    assert len(acts) == 1
    assert acts[0].kind == "sensor_reading"
    assert acts[0].device_id == "bath"
    assert acts[0].values["temperature"] == 22.0

    # Auto-discovered Shelly BLU button press with packet_id=42.
    bthome_btn = b"\x40\x00\x2a\x3a\x01"
    acts = tracker.handle_advertisement(2001.0, "11:22:33:44:55:66", -50, local_name="SBBT-002C", service_data={BTHOME_V2_UUID: bthome_btn})
    assert len(acts) == 1
    assert acts[0].kind == "button"
    assert acts[0].device_id == "ble_112233445566"
    assert acts[0].event_data["action"] == "press"

    # Duplicate advertisement with same packet_id=42 is suppressed!
    dup = tracker.handle_advertisement(2001.2, "11:22:33:44:55:66", -51, service_data={BTHOME_V2_UUID: bthome_btn})
    assert dup == []

    # Next press with packet_id=43 emits again.
    bthome_btn2 = b"\x40\x00\x2b\x3a\x04"
    acts2 = tracker.handle_advertisement(2005.0, "11:22:33:44:55:66", -50, service_data={BTHOME_V2_UUID: bthome_btn2})
    assert len(acts2) == 1
    assert acts2[0].event_data["action"] == "long_press"


def test_ble_service_describe_and_validation():
    svc = BLE(
        uri="mqtt://localhost:1883",
        settings={
            "scanner_name": "office",
            "location": ["House", "Office"],
            "beacons": {"keys": "aa:bb:cc:dd:ee:01"},
            "sensors": {"climate": "a4:c1:38:11:22:33"},
        },
    )
    svc.onInit()
    devices = {d["id"]: d for d in svc.describe_devices()}
    assert set(devices) == {"system", "keys", "climate"}
    assert devices["keys"]["classes"] == ["presence"]
    assert devices["keys"]["location"] == ["House", "Office"]

    with pytest.raises(ValueError, match="overlap"):
        bad = BLE(
            uri="mqtt://localhost:1883",
            settings={"beacons": {"dup": "aa:bb:cc:dd:ee:01"}, "sensors": {"dup": "aa:bb:cc:dd:ee:02"}},
        )
        bad.onInit()
