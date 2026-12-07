"""Passive Bluetooth Low Energy (BLE) presence beacons and BTHome/MiBeacon sensors."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from datetime import datetime, timezone
import logging
from math import isfinite
import socket
from typing import Any

from ..client import IDENTIFIER
from ..description import capability
from ._reader import ReaderService
from .ble_decoders import (
    DecodedSensor,
    decode_advertisement,
    normalize_ibeacon_spec,
    normalize_mac,
    parse_ibeacon,
)


log = logging.getLogger(__name__)

SENSOR_ATTRIBUTE_SCHEMAS: dict[str, dict[str, Any]] = {
    "temperature": {"schema": {"type": "number"}, "label": "Temperature", "unit": "°C"},
    "humidity": {"schema": {"type": "number"}, "label": "Humidity", "unit": "%"},
    "battery": {"schema": {"type": "integer"}, "label": "Battery", "unit": "%"},
    "illuminance": {"schema": {"type": "number"}, "label": "Illuminance", "unit": "lx"},
    "pressure": {"schema": {"type": "number"}, "label": "Pressure", "unit": "hPa"},
    "voltage": {"schema": {"type": "number"}, "label": "Voltage", "unit": "V"},
    "motion": {"schema": {"type": "boolean"}, "label": "Motion"},
    "contact": {"schema": {"type": "boolean"}, "label": "Contact"},
    "presence": {"schema": {"type": "boolean"}, "label": "Presence"},
    "last_button": {"schema": {"type": "string"}, "label": "Last button"},
    "rssi": {"schema": {"type": "integer"}, "label": "Signal", "unit": "dBm"},
    "scanner": {"schema": {"type": "string"}, "label": "Scanner"},
    "protocol": {"schema": {"type": "string"}, "label": "Protocol"},
    "last_seen": {"schema": {"type": "string"}, "label": "Last seen"},
}

BEACON_ATTRIBUTE_SCHEMAS: dict[str, dict[str, Any]] = {
    "present": {"schema": {"type": "boolean"}, "label": "Present"},
    "rssi": {"schema": {"type": "integer"}, "label": "Signal", "unit": "dBm"},
    "scanner": {"schema": {"type": "string"}, "label": "Scanner"},
    "last_seen": {"schema": {"type": "string"}, "label": "Last seen"},
}


@dataclass
class BLESettings:
    adapter: str = field(default="hci0", metadata={"help": "Linux BlueZ HCI adapter name (e.g. hci0)"})
    scanner_name: str = field(default="", metadata={"help": "Friendly scanner/room name (defaults to host name)"})
    away_grace: float = field(default=60.0, metadata={"help": "Seconds without a sighting before marking a beacon away"})
    rssi_interval: float = field(default=10.0, metadata={"help": "Minimum seconds between RSSI-only state updates"})
    reconnect_interval: float = field(default=5.0, metadata={"help": "Seconds between scanner restarts on BlueZ errors"})
    discover_sensors: bool = field(default=True, metadata={"help": "Auto-register passive BTHome v2 and Xiaomi MiBeacon sensors"})
    location: list[str] = field(default_factory=list, metadata={"help": "Default location segments for devices seen by this scanner"})
    tags: list[str] = field(default_factory=list, metadata={"help": "Default tags for devices seen by this scanner"})
    beacons: dict[str, str] = field(default_factory=dict, metadata={"help": "Tracked presence beacons: alias -> MAC or ibeacon:<uuid>:<major>:<minor>"})
    beacon_names: dict[str, str] = field(default_factory=dict, metadata={"help": "Optional display names for tracked beacons"})
    sensors: dict[str, str] = field(default_factory=dict, metadata={"help": "Explicitly named passive sensors: alias -> MAC"})
    sensor_names: dict[str, str] = field(default_factory=dict, metadata={"help": "Optional display names for passive sensors"})


@dataclass
class _BeaconState:
    device_id: str
    name: str
    present: bool = False
    rssi: int = 0
    last_seen: float = 0.0
    last_published: float = 0.0


@dataclass
class _SensorState:
    device_id: str
    name: str
    mac: str
    last_packet_id: int | None = None
    last_values: dict[str, Any] = field(default_factory=dict)
    last_rssi_publish: float = 0.0


@dataclass(frozen=True)
class BLEAction:
    kind: str  # "arrived", "departed", "beacon_state", "sensor_reading", "button"
    device_id: str
    device_name: str
    mac: str
    values: dict[str, Any]
    event_data: dict[str, Any] | None = None


def _iso_utc(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class BLETracker:
    """Pure state machine for BLE beacon presence, RSSI throttling, and sensor deduplication."""

    def __init__(
        self,
        scanner_name: str,
        away_grace: float,
        rssi_interval: float,
        discover_sensors: bool,
        beacons: dict[str, str],
        beacon_names: dict[str, str],
        sensors: dict[str, str],
        sensor_names: dict[str, str],
    ):
        self.scanner_name = scanner_name
        self.away_grace = away_grace
        self.rssi_interval = rssi_interval
        self.discover_sensors = discover_sensors

        self._beacons_by_mac: dict[str, _BeaconState] = {}
        self._beacons_by_ibeacon: dict[tuple[str, int, int], _BeaconState] = {}
        self._all_beacons: list[_BeaconState] = []

        for alias, target in beacons.items():
            name = beacon_names.get(alias, "").strip() or alias
            state = _BeaconState(device_id=alias, name=name)
            mac = normalize_mac(target)
            if mac is not None:
                if mac in self._beacons_by_mac:
                    raise ValueError(f"Duplicate BLE beacon MAC {mac}")
                self._beacons_by_mac[mac] = state
            else:
                ibeacon = normalize_ibeacon_spec(target)
                if ibeacon is None:
                    raise ValueError(f"Invalid BLE beacon target {target!r} for {alias!r}")
                if ibeacon in self._beacons_by_ibeacon:
                    raise ValueError(f"Duplicate iBeacon target {target}")
                self._beacons_by_ibeacon[ibeacon] = state
            self._all_beacons.append(state)

        self._sensors_by_mac: dict[str, _SensorState] = {}
        for alias, raw_mac in sensors.items():
            mac = normalize_mac(raw_mac)
            if mac is None:
                raise ValueError(f"Invalid BLE sensor MAC {raw_mac!r} for {alias!r}")
            if mac in self._sensors_by_mac:
                raise ValueError(f"Duplicate BLE sensor MAC {mac}")
            name = sensor_names.get(alias, "").strip() or alias
            self._sensors_by_mac[mac] = _SensorState(device_id=alias, name=name, mac=mac)

    def handle_advertisement(
        self,
        now: float,
        address: str,
        rssi: int,
        local_name: str | None = None,
        service_data: dict[str, bytes] | None = None,
        manufacturer_data: dict[int, bytes] | None = None,
    ) -> list[BLEAction]:
        mac = normalize_mac(address) or address.lower()
        actions: list[BLEAction] = []

        # 1. Check tracked presence beacons (by MAC or iBeacon).
        beacon = self._beacons_by_mac.get(mac)
        if beacon is None:
            ibeacon = parse_ibeacon(manufacturer_data)
            if ibeacon is not None:
                beacon = self._beacons_by_ibeacon.get(ibeacon)

        if beacon is not None:
            iso = _iso_utc(now)
            was_present = beacon.present
            beacon.present = True
            beacon.rssi = int(rssi)
            beacon.last_seen = now
            values = {
                "present": True,
                "rssi": int(rssi),
                "scanner": self.scanner_name,
                "last_seen": iso,
            }
            if not was_present:
                beacon.last_published = now
                actions.append(
                    BLEAction(
                        kind="arrived",
                        device_id=beacon.device_id,
                        device_name=beacon.name,
                        mac=mac,
                        values=values,
                        event_data={
                            "beacon": beacon.device_id,
                            "mac": mac,
                            "rssi": int(rssi),
                            "scanner": self.scanner_name,
                            "last_seen": iso,
                        },
                    )
                )
            elif now - beacon.last_published >= self.rssi_interval:
                beacon.last_published = now
                actions.append(
                    BLEAction(
                        kind="beacon_state",
                        device_id=beacon.device_id,
                        device_name=beacon.name,
                        mac=mac,
                        values=values,
                    )
                )

        # 2. Check passive BLE sensors (BTHome v2 / Xiaomi MiBeacon).
        decoded: DecodedSensor | None = decode_advertisement(service_data)
        if decoded is not None:
            sensor = self._sensors_by_mac.get(mac)
            if sensor is None and self.discover_sensors:
                device_id = "ble_" + mac.replace(":", "")
                friendly = (local_name or "").strip() or f"BLE {mac}"
                sensor = _SensorState(device_id=device_id, name=friendly, mac=mac)
                self._sensors_by_mac[mac] = sensor

            if sensor is not None:
                duplicate = decoded.packet_id is not None and decoded.packet_id == sensor.last_packet_id
                if decoded.packet_id is not None:
                    sensor.last_packet_id = decoded.packet_id

                if not duplicate:
                    iso = _iso_utc(now)
                    for button_action in decoded.buttons:
                        values = {
                            "last_button": button_action,
                            "rssi": int(rssi),
                            "scanner": self.scanner_name,
                            "protocol": decoded.protocol,
                            "last_seen": iso,
                        }
                        actions.append(
                            BLEAction(
                                kind="button",
                                device_id=sensor.device_id,
                                device_name=sensor.name,
                                mac=mac,
                                values=values,
                                event_data={
                                    "sensor": sensor.device_id,
                                    "mac": mac,
                                    "action": button_action,
                                    "rssi": int(rssi),
                                    "scanner": self.scanner_name,
                                    "protocol": decoded.protocol,
                                    "last_seen": iso,
                                },
                            )
                        )

                    if decoded.values:
                        changed = any(sensor.last_values.get(k) != v for k, v in decoded.values.items())
                        if changed or (now - sensor.last_rssi_publish >= self.rssi_interval):
                            sensor.last_values.update(decoded.values)
                            sensor.last_rssi_publish = now
                            values = dict(decoded.values)
                            values["rssi"] = int(rssi)
                            values["scanner"] = self.scanner_name
                            values["protocol"] = decoded.protocol
                            values["last_seen"] = iso
                            actions.append(
                                BLEAction(
                                    kind="sensor_reading",
                                    device_id=sensor.device_id,
                                    device_name=sensor.name,
                                    mac=mac,
                                    values=values,
                                    event_data={
                                        "sensor": sensor.device_id,
                                        "mac": mac,
                                        "protocol": decoded.protocol,
                                        "scanner": self.scanner_name,
                                        "rssi": int(rssi),
                                        "readings": dict(decoded.values),
                                        "last_seen": iso,
                                    },
                                )
                            )

        return actions

    def check_expirations(self, now: float) -> list[BLEAction]:
        actions: list[BLEAction] = []
        for beacon in self._all_beacons:
            if beacon.present and (now - beacon.last_seen) >= self.away_grace:
                beacon.present = False
                actions.append(
                    BLEAction(
                        kind="departed",
                        device_id=beacon.device_id,
                        device_name=beacon.name,
                        mac="",
                        values={"present": False},
                        event_data={
                            "beacon": beacon.device_id,
                            "scanner": self.scanner_name,
                        },
                    )
                )
        return actions


def _validate_device_id(alias: str, kind: str) -> None:
    if not alias or alias == "system" or not IDENTIFIER.fullmatch(alias):
        raise ValueError(f"Invalid BLE {kind} ID {alias!r}")


class BLE(ReaderService):
    service_type = "ble"
    settings_type = BLESettings
    retain_devices = True
    event_attributes = {
        "event_arrived": None,
        "event_departed": None,
        "event_button": None,
        "event_reading": None,
    }

    def onInit(self):
        if not self.settings.adapter.strip():
            raise ValueError("BLE adapter cannot be empty")
        if not isfinite(self.settings.away_grace) or self.settings.away_grace < 1.0:
            raise ValueError("BLE away_grace must be at least 1 second")
        if not isfinite(self.settings.rssi_interval) or self.settings.rssi_interval < 0.0:
            raise ValueError("BLE rssi_interval must be non-negative")
        self.validate_reconnect_interval(self.settings.reconnect_interval)

        for alias in self.settings.beacons:
            _validate_device_id(alias, "beacon")
        for alias in self.settings.sensors:
            _validate_device_id(alias, "sensor")
        overlap = set(self.settings.beacons) & set(self.settings.sensors)
        if overlap:
            raise ValueError(f"BLE beacon and sensor IDs overlap: {sorted(overlap)}")

        self._scanner_name = self.settings.scanner_name.strip() or socket.gethostname()
        self._tracker = BLETracker(
            scanner_name=self._scanner_name,
            away_grace=self.settings.away_grace,
            rssi_interval=self.settings.rssi_interval,
            discover_sensors=self.settings.discover_sensors,
            beacons=self.settings.beacons,
            beacon_names=self.settings.beacon_names,
            sensors=self.settings.sensors,
            sensor_names=self.settings.sensor_names,
        )

    def _beacon_description(self, device_id: str, name: str) -> dict[str, Any]:
        desc: dict[str, Any] = {
            "id": device_id,
            "name": name,
            "classes": ["presence"],
            "attributes": BEACON_ATTRIBUTE_SCHEMAS,
        }
        if self.settings.location:
            desc["location"] = list(self.settings.location)
        if self.settings.tags:
            desc["tags"] = list(self.settings.tags)
        return desc

    def _sensor_description(self, device_id: str, name: str) -> dict[str, Any]:
        desc: dict[str, Any] = {
            "id": device_id,
            "name": name,
            "classes": [],
            "attributes": SENSOR_ATTRIBUTE_SCHEMAS,
        }
        if self.settings.location:
            desc["location"] = list(self.settings.location)
        if self.settings.tags:
            desc["tags"] = list(self.settings.tags)
        return desc

    def describe_devices(self):
        devices: list[dict[str, Any]] = [
            {
                "id": "system",
                "name": f"BLE scanner ({self._scanner_name})",
                "classes": [],
                "attributes": {
                    "scanning": {"schema": {"type": "boolean"}, "label": "Scanning"},
                    "scanner": {"schema": {"type": "string"}, "label": "Scanner"},
                    "adapter": {"schema": {"type": "string"}, "label": "Adapter"},
                },
            }
        ]
        for alias in sorted(self.settings.beacons):
            name = self.settings.beacon_names.get(alias, "").strip() or alias
            devices.append(self._beacon_description(alias, name))
        for alias in sorted(self.settings.sensors):
            name = self.settings.sensor_names.get(alias, "").strip() or alias
            devices.append(self._sensor_description(alias, name))
        return devices

    def _apply_actions(self, actions: list[BLEAction]) -> None:
        for act in actions:
            if act.kind == "arrived":
                self.register_device(self._beacon_description(act.device_id, act.device_name))
                self.publish_input(self.event_arrived, act.event_data)
            elif act.kind == "departed":
                self.publish_input(self.event_departed, act.event_data)
            elif act.kind == "beacon_state":
                try:
                    self.set_state(act.device_id, act.values)
                except (OSError, ValueError, RuntimeError) as exc:
                    if not self.stopping:
                        log.warning("BLE beacon state update failed (%s)", type(exc).__name__)
            elif act.kind == "button":
                self.register_device(self._sensor_description(act.device_id, act.device_name))
                self.publish_input(self.event_button, act.event_data)
            elif act.kind == "sensor_reading":
                self.register_device(self._sensor_description(act.device_id, act.device_name))
                self.publish_input(self.event_reading, act.event_data)

    def read_source(self):
        try:
            from bleak import BleakScanner
        except ImportError as exc:
            raise RuntimeError(
                "BLE scanning requires bleak; install the ble extra (uv sync --project python --extra ble)"
            ) from exc

        async def _scan():
            loop = asyncio.get_running_loop()

            def on_detect(device, adv_data):
                if self.stopping:
                    return
                now = datetime.now(tz=timezone.utc).timestamp()
                rssi = getattr(adv_data, "rssi", None)
                if rssi is None:
                    rssi = getattr(device, "rssi", 0) or 0
                actions = self._tracker.handle_advertisement(
                    now=now,
                    address=device.address,
                    rssi=int(rssi),
                    local_name=getattr(adv_data, "local_name", None) or getattr(device, "name", None),
                    service_data=getattr(adv_data, "service_data", None),
                    manufacturer_data=getattr(adv_data, "manufacturer_data", None),
                )
                if actions:
                    self._apply_actions(actions)

            scanner = BleakScanner(detection_callback=on_detect, adapter=self.settings.adapter)
            await scanner.start()
            try:
                try:
                    self.set_state("system", {"scanning": True, "scanner": self._scanner_name, "adapter": self.settings.adapter})
                except (OSError, ValueError, RuntimeError):
                    pass
                while not self.stopping and not self._source_stop.is_set():
                    await asyncio.sleep(1.0)
                    expired = self._tracker.check_expirations(datetime.now(tz=timezone.utc).timestamp())
                    if expired:
                        self._apply_actions(expired)
            finally:
                await scanner.stop()
                if not self.stopping:
                    try:
                        self.set_state("system", {"scanning": False})
                    except (OSError, ValueError, RuntimeError):
                        pass

        asyncio.run(_scan())

    @capability(name="ble.arrived")
    def event_arrived(self, beacon: str, mac: str, rssi: int, scanner: str, last_seen: str):
        self._send_event(
            _device=beacon,
            _values={"present": True, "rssi": rssi, "scanner": scanner, "last_seen": last_seen},
        )

    @capability(name="ble.departed")
    def event_departed(self, beacon: str, scanner: str):
        self._send_event(_device=beacon, _values={"present": False})

    @capability(name="ble.button")
    def event_button(self, sensor: str, mac: str, action: str, rssi: int, scanner: str, protocol: str, last_seen: str):
        self._send_event(
            _device=sensor,
            _values={
                "last_button": action,
                "rssi": rssi,
                "scanner": scanner,
                "protocol": protocol,
                "last_seen": last_seen,
            },
        )

    @capability(name="ble.reading")
    def event_reading(self, sensor: str, mac: str, protocol: str, scanner: str, rssi: int, readings: dict[str, Any], last_seen: str):
        values = dict(readings)
        values.update({"rssi": rssi, "scanner": scanner, "protocol": protocol, "last_seen": last_seen})
        self._send_event(_device=sensor, _values=values)
