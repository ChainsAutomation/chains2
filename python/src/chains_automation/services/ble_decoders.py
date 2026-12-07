"""Pure-Python passive BLE advertisement decoders (iBeacon, BTHome v2, Xiaomi MiBeacon)."""

from __future__ import annotations

from dataclasses import dataclass, field
import re
import struct
from typing import Any


BTHOME_V2_UUID = "0000fcd2-0000-1000-8000-00805f9b34fb"
MIBEACON_UUID = "0000fe95-0000-1000-8000-00805f9b34fb"
APPLE_COMPANY_ID = 0x004C

_MAC_HEX = re.compile(r"^[0-9a-f]{12}$")
_UUID_HEX = re.compile(r"^[0-9a-f]{32}$")

_BTHOME_BUTTON_ACTIONS = {
    0x01: "press",
    0x02: "double_press",
    0x03: "triple_press",
    0x04: "long_press",
    0x05: "long_double_press",
    0x06: "long_triple_press",
    0x80: "hold_press",
}


@dataclass(frozen=True)
class DecodedSensor:
    protocol: str
    packet_id: int | None = None
    values: dict[str, Any] = field(default_factory=dict)
    buttons: tuple[str, ...] = ()


def normalize_mac(raw: str) -> str | None:
    """Normalize a MAC address to lowercase colon-separated aa:bb:cc:dd:ee:ff."""
    cleaned = raw.strip().lower().replace("-", "").replace(":", "")
    if not _MAC_HEX.fullmatch(cleaned):
        return None
    return ":".join(cleaned[i:i + 2] for i in range(0, 12, 2))


def normalize_ibeacon_spec(raw: str) -> tuple[str, int, int] | None:
    """Parse ibeacon:<uuid>:<major>:<minor> into normalized (uuid, major, minor)."""
    parts = raw.strip().lower().split(":")
    if len(parts) != 4 or parts[0] != "ibeacon":
        return None
    uuid_hex = parts[1].replace("-", "")
    if not _UUID_HEX.fullmatch(uuid_hex):
        return None
    try:
        major = int(parts[2])
        minor = int(parts[3])
    except ValueError:
        return None
    if not (0 <= major <= 0xFFFF and 0 <= minor <= 0xFFFF):
        return None
    canonical = f"{uuid_hex[0:8]}-{uuid_hex[8:12]}-{uuid_hex[12:16]}-{uuid_hex[16:20]}-{uuid_hex[20:32]}"
    return canonical, major, minor


def parse_ibeacon(manufacturer_data: dict[int, bytes] | None) -> tuple[str, int, int] | None:
    """Extract (uuid, major, minor) from Apple iBeacon manufacturer data."""
    if not manufacturer_data:
        return None
    payload = manufacturer_data.get(APPLE_COMPANY_ID)
    if not payload or len(payload) < 23 or payload[0] != 0x02 or payload[1] != 0x15:
        return None
    uuid_hex = payload[2:18].hex()
    major, minor = struct.unpack(">HH", payload[18:22])
    canonical = f"{uuid_hex[0:8]}-{uuid_hex[8:12]}-{uuid_hex[12:16]}-{uuid_hex[16:20]}-{uuid_hex[20:32]}"
    return canonical, major, minor


def decode_bthome_v2(payload: bytes) -> DecodedSensor | None:
    """Decode an unencrypted BTHome v2 service-data payload (UUID 0xFCD2)."""
    if len(payload) < 2:
        return None
    header = payload[0]
    version = (header >> 5) & 0x07
    encrypted = bool(header & 0x01)
    if version != 2 or encrypted:
        return None

    idx = 1
    packet_id: int | None = None
    values: dict[str, Any] = {}
    buttons: list[str] = []

    while idx < len(payload):
        obj_id = payload[idx]
        idx += 1

        if obj_id == 0x00 and idx + 1 <= len(payload):
            packet_id = payload[idx]
            idx += 1
        elif obj_id == 0x01 and idx + 1 <= len(payload):
            values["battery"] = payload[idx]
            idx += 1
        elif obj_id == 0x02 and idx + 2 <= len(payload):
            raw = struct.unpack_from("<h", payload, idx)[0]
            values["temperature"] = round(raw * 0.01, 2)
            idx += 2
        elif obj_id == 0x45 and idx + 2 <= len(payload):
            raw = struct.unpack_from("<h", payload, idx)[0]
            values["temperature"] = round(raw * 0.1, 1)
            idx += 2
        elif obj_id == 0x03 and idx + 2 <= len(payload):
            raw = struct.unpack_from("<H", payload, idx)[0]
            values["humidity"] = round(raw * 0.01, 2)
            idx += 2
        elif obj_id == 0x2E and idx + 1 <= len(payload):
            values["humidity"] = float(payload[idx])
            idx += 1
        elif obj_id == 0x04 and idx + 3 <= len(payload):
            raw = int.from_bytes(payload[idx:idx + 3], "little")
            values["pressure"] = round(raw * 0.01, 2)
            idx += 3
        elif obj_id == 0x05 and idx + 3 <= len(payload):
            raw = int.from_bytes(payload[idx:idx + 3], "little")
            values["illuminance"] = round(raw * 0.01, 2)
            idx += 3
        elif obj_id == 0x0C and idx + 2 <= len(payload):
            raw = struct.unpack_from("<H", payload, idx)[0]
            values["voltage"] = round(raw * 0.001, 3)
            idx += 2
        elif obj_id in (0x1A, 0x2D) and idx + 1 <= len(payload):
            values["contact"] = bool(payload[idx])
            idx += 1
        elif obj_id == 0x21 and idx + 1 <= len(payload):
            values["motion"] = bool(payload[idx])
            idx += 1
        elif obj_id == 0x23 and idx + 1 <= len(payload):
            values["presence"] = bool(payload[idx])
            idx += 1
        elif obj_id == 0x3A and idx + 1 <= len(payload):
            action = _BTHOME_BUTTON_ACTIONS.get(payload[idx])
            if action is not None:
                buttons.append(action)
            idx += 1
        else:
            # Unknown object ID: cannot safely know its byte length, stop parsing remaining bytes.
            break

    if not values and not buttons:
        return None
    return DecodedSensor(protocol="bthome_v2", packet_id=packet_id, values=values, buttons=tuple(buttons))


def decode_mibeacon(payload: bytes) -> DecodedSensor | None:
    """Decode an unencrypted Xiaomi MiBeacon service-data payload (UUID 0xFE95)."""
    if len(payload) < 5:
        return None
    frame_ctrl, _product_id, packet_id = struct.unpack_from("<HHB", payload, 0)
    encrypted = bool(frame_ctrl & 0x0008)
    has_mac = bool(frame_ctrl & 0x0010)
    has_capability = bool(frame_ctrl & 0x0020)
    has_object = bool(frame_ctrl & 0x0040)
    if encrypted or not has_object:
        return None

    idx = 5
    if has_mac:
        idx += 6
    if has_capability:
        if idx >= len(payload):
            return None
        cap = payload[idx]
        idx += 1
        if cap & 0x20:
            idx += 2

    values: dict[str, Any] = {}
    while idx + 3 <= len(payload):
        obj_type, obj_len = struct.unpack_from("<HB", payload, idx)
        idx += 3
        if idx + obj_len > len(payload):
            break
        data = payload[idx:idx + obj_len]
        idx += obj_len

        if obj_type == 0x1004 and obj_len == 2:
            values["temperature"] = round(struct.unpack("<h", data)[0] * 0.1, 1)
        elif obj_type == 0x1006 and obj_len == 2:
            values["humidity"] = round(struct.unpack("<H", data)[0] * 0.1, 1)
        elif obj_type == 0x100A and obj_len == 1:
            values["battery"] = data[0]
        elif obj_type == 0x100D and obj_len == 4:
            temp, hum = struct.unpack("<hH", data)
            values["temperature"] = round(temp * 0.1, 1)
            values["humidity"] = round(hum * 0.1, 1)
        elif obj_type == 0x1007 and obj_len == 3:
            values["illuminance"] = float(int.from_bytes(data, "little"))
        elif obj_type == 0x1019 and obj_len == 1:
            values["contact"] = bool(data[0])
        elif obj_type == 0x1017 and obj_len == 4:
            values["motion"] = int.from_bytes(data, "little") == 0

    if not values:
        return None
    return DecodedSensor(protocol="mibeacon", packet_id=packet_id, values=values)


def decode_advertisement(service_data: dict[str, bytes] | None) -> DecodedSensor | None:
    """Decode supported passive BLE sensor formats from advertisement service_data."""
    if not service_data:
        return None
    normalized = {k.lower(): v for k, v in service_data.items()}
    if BTHOME_V2_UUID in normalized:
        decoded = decode_bthome_v2(normalized[BTHOME_V2_UUID])
        if decoded is not None:
            return decoded
    if MIBEACON_UUID in normalized:
        decoded = decode_mibeacon(normalized[MIBEACON_UUID])
        if decoded is not None:
            return decoded
    return None
