# ADR 0014: UniFi Network and BLE Presence Services

- **Status:** Accepted
- **Date:** 2026-12-07

## Context

Chains Automation ships integrations for Zigbee2MQTT, Onkyo receivers, USB keyboards, RFLink, Frigate, Radicale, Tibber Pulse, and ntfy, but had no built-in way to derive household presence or ambient sensor readings from common homelab network and Bluetooth hardware.

Two complementary presence sources fit typical homelab environments:

1. **UniFi Network controllers** (both self-hosted UniFi Network Application and UniFi OS / UDM) already track Wi-Fi/LAN clients and which access point each client is associated with. Querying the controller API requires no `hostNetwork` or raw socket privileges in Kubernetes and avoids unreliable ARP/ICMP probing of sleeping phones.
2. **Passive Bluetooth Low Energy (BLE) scanning** on Bluetooth-equipped hosts or Kubernetes nodes provides room-level beacon presence (MAC and iBeacon) and zero-pairing passive sensor decoding (BTHome v2 and Xiaomi MiBeacon).

## Decision

1. **UniFi Network service (`unifi`) as a bundled Go service (`chains-go-service`):**
   - Implemented in `services/unifi/` using Go's `net/http` and `github.com/coder/websocket`.
   - Supports both self-hosted controllers (`/api/login`, `/api/s/<site>/...`, `/wss/s/<site>/events`) and UniFi OS (`/api/auth/login` with CSRF token, `/proxy/network/...`) via `settings.unifi_os`.
   - Combines real-time WebSocket events with periodic REST reconciliation (`sync_interval`) and a configurable departure grace period (`away_grace`, default `180s`) so Wi-Fi power-saving sleep does not cause presence flapping.
   - Publishes per-client presence devices (`unifi.arrived`, `unifi.departed`, `unifi.roamed`), a `household` occupancy aggregate (`unifi.occupied`, `unifi.vacant`), and a `system` connectivity device.
   - Kept strictly read-only (no Wake-on-LAN or controller mutation actions).

2. **Bluetooth / BLE service (`ble`) as a bundled Python service (`chains-service`):**
   - Implemented in `python/src/chains_automation/services/ble.py` with pure-Python BTHome v2, Xiaomi MiBeacon, and iBeacon decoders in `ble_decoders.py`.
   - Packaged behind the optional `ble` extra (`bleak>=0.22,<2`) and included in `deploy/python.Dockerfile` so it runs cleanly on both standalone Linux hosts (systemd + BlueZ) and node-pinned Kubernetes pods with `/run/dbus` mounted.
   - Tracks configured presence beacons with configurable `away_grace` and `rssi_interval` throttling (`ble.arrived`, `ble.departed`), and decodes passive BTHome v2 / MiBeacon sensors with packet-ID deduplication (`ble.reading`, `ble.button`).
   - Multi-room deployments run one scanner instance per host/adapter with distinct `service_id` / `scanner_name` and `location` tags.

## Alternatives Considered

- **Generic ARP/ICMP LAN scanner with Wake-on-LAN:** Requires `hostNetwork` and `CAP_NET_RAW` in Kubernetes, misses sleeping mobile devices aggressively, and provides no AP-level roaming data. Deferred as a separate future service if needed.
- **Implementing BLE in Go:** Linux BlueZ D-Bus support in Go is more fragmented than Python's `bleak`, and Python already hosts Chains' hardware-attached `rflink` service.
- **Third-party BLE decoder libraries:** BTHome v2 and unencrypted MiBeacon frames are compact and stable; a small, dependency-free decoder module keeps the runtime footprint minimal and straightforward to test.

## Consequences

- `chains-go-service` gains a single small Go dependency (`github.com/coder/websocket`) and a `unifi` service ready for unprivileged Kubernetes or standalone deployment.
- `chains-service` gains an optional `ble` extra (`bleak`), included in the bundled Python container image for node-attached pods while remaining cleanly optional for non-BLE host installs.
- Both services adhere to ADR 0001 (every emitted event carries its corresponding state attribute update) and seed/reconcile cleanly across restarts.
