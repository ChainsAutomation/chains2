# UniFi Network presence

The `unifi` Go service connects Chains to a local **UniFi Network Application** (self-hosted) or **UniFi OS** controller (UDM / Cloud Key) to track Wi-Fi/LAN client presence, access-point roaming, and household occupancy.

Because it talks to the controller over HTTPS and WebSockets, it runs cleanly as an unprivileged pod in Kubernetes or as a standalone host process—no `hostNetwork`, `CAP_NET_RAW`, or ARP scanning required.

## Controller prerequisites

Create a **local-only, read-only** user on your UniFi controller (for example `chains-reader`) with view/read-only access to the target site. Pass the password via `CHAINS_SETTINGS__PASSWORD` rather than storing it in plaintext TOML.

## Configuration

```toml
# unifi.toml
[service]
service_id = "unifi"
name = "UniFi Network"
uri = "mqtt://localhost:1883"

[settings]
url = "https://unifi.local:8443"
site = "default"
unifi_os = false          # set true for UDM / UniFi OS controllers
username = "chains-reader"
sync_interval = 15        # seconds between REST reconciliation polls (min 5)
away_grace = 180          # seconds unseen before marking departed
request_timeout = 10      # HTTP timeout in seconds
websocket = true          # real-time /wss/s/<site>/events stream
# ca_file = "/etc/ssl/certs/unifi-ca.pem"
# insecure_skip_verify = false

[settings.clients]
phone_chris = "aa:bb:cc:dd:ee:01"
phone_alex = "aa:bb:cc:dd:ee:02"
laptop_work = "11:22:33:44:55:66"

# Optional: subset of clients counted toward household.occupied.
# Defaults to all configured clients when omitted.
household_clients = ["phone_chris", "phone_alex"]

[settings.client_names]
phone_chris = "Chris's Phone"
phone_alex = "Alex's Phone"
laptop_work = "Work Laptop"

[settings.client_tags]
phone_chris = ["person", "phone"]
phone_alex = ["person", "phone"]

# Optional: override AP names reported by UniFi (keyed by AP MAC).
[settings.ap_names]
"11:22:33:44:55:01" = "Living Room AP"
```

Run the service:

```sh
CHAINS_SETTINGS__PASSWORD='your-password' chains-go-service unifi -f unifi.toml
```

Run `chains-go-service unifi --help` to see all generated CLI flags and `CHAINS_SETTINGS__*` environment variables.

## Devices, attributes, and events

### Tracked client devices (`<client_id>`)

Each entry in `[settings.clients]` is registered as a device with class `presence`:

| Attribute | Type | Description |
| --- | --- | --- |
| `present` | boolean | Debounced presence state |
| `ap` | string | Friendly access point name (or AP MAC if unnamed) |
| `ap_mac` | string | Connected access point MAC (empty when wired) |
| `ssid` | string | Connected Wi-Fi SSID (empty when wired) |
| `ip` | string | Last observed IP address |
| `rssi` | integer (`dBm`) | Wi-Fi signal strength |
| `wired` | boolean | `true` for Ethernet clients |
| `last_seen` | string (RFC3339) | Last observed UTC timestamp |

Events emitted on `<client_id>`:

- `unifi.arrived` — emitted immediately when `present` changes `false → true` (`client`, `mac`, `ap`, `ap_mac`, `ssid`, `ip`, `wired`).
- `unifi.departed` — emitted when `away_grace` expires without reconnecting (`client`, `mac`, `last_ap`, `last_ap_mac`).
- `unifi.roamed` — emitted when a present client moves between APs (`client`, `mac`, `from_ap`, `from_ap_mac`, `to_ap`, `to_ap_mac`, `ssid`, `rssi`).

The initial startup poll seeds current state without emitting arrival or occupancy events.

### Household aggregate (`household`)

| Attribute | Type | Description |
| --- | --- | --- |
| `occupied` | boolean | `true` while at least one `household_clients` member is present |
| `present_count` | integer | Number of currently present household members |
| `present_clients` | array of strings | Sorted IDs of present household members |

Events emitted on `household`:

- `unifi.occupied` — first household member arrives (`0 → 1+`).
- `unifi.vacant` — last household member departs (`1+ → 0`).

### System device (`system`)

- `connected` (boolean) — `true` while the controller API is reachable and authenticated.

## Example rules

Turn off the receiver when everyone leaves home:

```text
Event(type="unifi.vacant", service_id="unifi", device_id="household")
Action("set_power", service_id="onkyo", device_id="main", value=false)
```

Welcome home notification when someone arrives after 17:00:

```text
ev = Event(type="unifi.arrived", service_id="unifi") when LocalTime().hour >= 17
Action("notify", service_id="ntfy", device_id="notifications", title="Home", message=ev.data.client + " arrived on " + ev.data.ap)
```
