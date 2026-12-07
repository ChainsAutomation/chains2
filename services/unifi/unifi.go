package unifi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"slices"
	"strings"
	"time"

	chains "chains-automation"
	"chains-automation/sdk"
)

// Settings configures the UniFi Network presence service.
type Settings struct {
	URL                string              `toml:"url" required:"true" help:"UniFi controller base URL (e.g. https://unifi.local)"`
	Site               string              `toml:"site" help:"UniFi site name (default: default)"`
	UniFiOS            bool                `toml:"unifi_os" help:"Use UniFi OS / UDM API paths (/api/auth/login and /proxy/network)"`
	Username           string              `toml:"username" required:"true" help:"Local read-only UniFi username"`
	Password           string              `toml:"password" required:"true" help:"Local UniFi password (prefer CHAINS_SETTINGS__PASSWORD)"`
	CAFile             string              `toml:"ca_file" help:"Optional PEM CA bundle for controller TLS verification"`
	InsecureSkipVerify bool                `toml:"insecure_skip_verify" help:"Skip TLS certificate verification for self-signed controllers"`
	SyncInterval       float64             `toml:"sync_interval" help:"Seconds between REST client/AP reconciliation polls"`
	AwayGrace          float64             `toml:"away_grace" help:"Seconds a client must remain unseen before departing"`
	RequestTimeout     float64             `toml:"request_timeout" help:"HTTP request timeout in seconds"`
	Websocket          bool                `toml:"websocket" help:"Subscribe to real-time UniFi WebSocket events"`
	Clients            map[string]string   `toml:"clients" help:"Map of client device IDs to MAC addresses"`
	HouseholdClients   []string            `toml:"household_clients" help:"Client IDs counted toward household occupancy (defaults to all clients)"`
	ClientNames        map[string]string   `toml:"client_names" help:"Optional display names by client ID"`
	ClientTags         map[string][]string `toml:"client_tags" help:"Optional tags by client ID"`
	APNames            map[string]string   `toml:"ap_names" help:"Optional AP display name overrides by AP MAC"`
}

// DefaultSettings returns sensible defaults for the UniFi Network service.
func DefaultSettings() Settings {
	return Settings{
		Site:           "default",
		SyncInterval:   15,
		AwayGrace:      180,
		RequestTimeout: 10,
		Websocket:      true,
	}
}

const (
	stringSchema  = `{"type":"string"}`
	integerSchema = `{"type":"integer"}`
	arraySchema   = `{"type":"array","items":{"type":"string"}}`

	arrivedSchema  = `{"type":"object","required":["client","mac","ap","ap_mac","ssid","ip","wired"],"properties":{"client":{"type":"string"},"mac":{"type":"string"},"ap":{"type":"string"},"ap_mac":{"type":"string"},"ssid":{"type":"string"},"ip":{"type":"string"},"wired":{"type":"boolean"}},"additionalProperties":false}`
	departedSchema = `{"type":"object","required":["client","mac","last_ap","last_ap_mac"],"properties":{"client":{"type":"string"},"mac":{"type":"string"},"last_ap":{"type":"string"},"last_ap_mac":{"type":"string"}},"additionalProperties":false}`
	roamedSchema   = `{"type":"object","required":["client","mac","from_ap","from_ap_mac","to_ap","to_ap_mac","ssid","rssi"],"properties":{"client":{"type":"string"},"mac":{"type":"string"},"from_ap":{"type":"string"},"from_ap_mac":{"type":"string"},"to_ap":{"type":"string"},"to_ap_mac":{"type":"string"},"ssid":{"type":"string"},"rssi":{"type":"integer"}},"additionalProperties":false}`
	occupiedSchema = `{"type":"object","required":["occupied","present_count","present_clients"],"properties":{"occupied":{"type":"boolean"},"present_count":{"type":"integer"},"present_clients":{"type":"array","items":{"type":"string"}}},"additionalProperties":false}`
)

func buildTrackedClients(settings Settings) ([]TrackedClient, error) {
	if len(settings.Clients) == 0 {
		return nil, errors.New("unifi requires at least one entry in settings.clients")
	}
	householdSet := map[string]bool{}
	if len(settings.HouseholdClients) == 0 {
		for id := range settings.Clients {
			householdSet[id] = true
		}
	} else {
		for _, id := range settings.HouseholdClients {
			if _, ok := settings.Clients[id]; !ok {
				return nil, fmt.Errorf("household_clients references unknown client %q", id)
			}
			householdSet[id] = true
		}
	}
	ids := make([]string, 0, len(settings.Clients))
	for id := range settings.Clients {
		ids = append(ids, id)
	}
	slices.Sort(ids)

	seenMAC := map[string]string{}
	clients := make([]TrackedClient, 0, len(ids))
	for _, id := range ids {
		if !chains.Segment(id) || id == "system" || id == "household" {
			return nil, fmt.Errorf("invalid unifi client id %q", id)
		}
		mac, ok := NormalizeMAC(settings.Clients[id])
		if !ok {
			return nil, fmt.Errorf("invalid MAC address %q for client %q", settings.Clients[id], id)
		}
		if other, dup := seenMAC[mac]; dup {
			return nil, fmt.Errorf("duplicate MAC address %s for clients %q and %q", mac, other, id)
		}
		seenMAC[mac] = id
		name := strings.TrimSpace(settings.ClientNames[id])
		if name == "" {
			name = id
		}
		clients = append(clients, TrackedClient{
			ID:        id,
			Name:      name,
			MAC:       mac,
			Household: householdSet[id],
			Tags:      settings.ClientTags[id],
		})
	}
	return clients, nil
}

func clientDevice(c TrackedClient) chains.Device {
	return chains.Device{
		ID:        c.ID,
		Name:      c.Name,
		Placement: chains.Placement{Tags: c.Tags},
		Classes:   []string{"presence"},
		Attributes: map[string]chains.Attribute{
			"present":   {Schema: json.RawMessage(chains.PowerSchema), Label: "Present"},
			"ap":        {Schema: json.RawMessage(stringSchema), Label: "Access point"},
			"ap_mac":    {Schema: json.RawMessage(stringSchema), Label: "Access point MAC"},
			"ssid":      {Schema: json.RawMessage(stringSchema), Label: "SSID"},
			"ip":        {Schema: json.RawMessage(stringSchema), Label: "IP address"},
			"rssi":      {Schema: json.RawMessage(integerSchema), Label: "Signal", Unit: "dBm"},
			"wired":     {Schema: json.RawMessage(chains.PowerSchema), Label: "Wired"},
			"last_seen": {Schema: json.RawMessage(stringSchema), Label: "Last seen"},
		},
	}
}

func validateDuration(name string, seconds float64, minVal float64) error {
	if math.IsNaN(seconds) || math.IsInf(seconds, 0) || seconds < minVal || seconds >= float64(math.MaxInt64)/float64(time.Second) {
		return fmt.Errorf("invalid unifi %s", name)
	}
	return nil
}

// Definition builds the Chains SDK service definition for UniFi Network presence.
func Definition(settings Settings) sdk.Definition {
	d := sdk.Definition{
		Service: chains.Service{
			ServiceType: "unifi",
			Description: "UniFi Network Wi-Fi/LAN presence and roaming",
			Events: map[string]map[string]json.RawMessage{
				EventArrived:  {"1": json.RawMessage(arrivedSchema)},
				EventDeparted: {"1": json.RawMessage(departedSchema)},
				EventRoamed:   {"1": json.RawMessage(roamedSchema)},
				EventOccupied: {"1": json.RawMessage(occupiedSchema)},
				EventVacant:   {"1": json.RawMessage(occupiedSchema)},
			},
		},
	}

	var (
		tracked []TrackedClient
		client  *Client
		initErr error
	)
	if parsed, err := buildTrackedClients(settings); err != nil {
		initErr = err
	} else {
		tracked = parsed
		for _, c := range tracked {
			d.Service.Devices = append(d.Service.Devices, clientDevice(c))
		}
	}

	d.Service.Devices = append(d.Service.Devices,
		chains.Device{
			ID:      "household",
			Name:    "Household presence",
			Classes: []string{"presence"},
			Attributes: map[string]chains.Attribute{
				"occupied":        {Schema: json.RawMessage(chains.PowerSchema), Label: "Occupied"},
				"present_count":   {Schema: json.RawMessage(integerSchema), Label: "Present count"},
				"present_clients": {Schema: json.RawMessage(arraySchema), Label: "Present clients"},
			},
		},
		chains.Device{
			ID:   "system",
			Name: "UniFi controller",
			Attributes: map[string]chains.Attribute{
				"connected": {Schema: json.RawMessage(chains.PowerSchema), Description: "UniFi controller API is reachable and authenticated"},
			},
		},
	)

	d.Hooks.OnInit = func(_ context.Context, _ *sdk.Runtime) error {
		if initErr != nil {
			return initErr
		}
		if err := validateDuration("sync_interval", settings.SyncInterval, 5); err != nil {
			return err
		}
		if err := validateDuration("away_grace", settings.AwayGrace, 0); err != nil {
			return err
		}
		if err := validateDuration("request_timeout", settings.RequestTimeout, 1); err != nil {
			return err
		}
		var err error
		client, err = NewClient(ClientConfig{
			BaseURL:            settings.URL,
			Site:               settings.Site,
			UniFiOS:            settings.UniFiOS,
			Username:           settings.Username,
			Password:           settings.Password,
			CAFile:             settings.CAFile,
			InsecureSkipVerify: settings.InsecureSkipVerify,
			RequestTimeout:     time.Duration(settings.RequestTimeout * float64(time.Second)),
		})
		return err
	}

	d.Hooks.OnStart = func(_ context.Context, r *sdk.Runtime) error {
		tracker := NewTracker(tracked, time.Duration(settings.AwayGrace*float64(time.Second)), settings.APNames)
		r.Go(func(ctx context.Context) error {
			runService(ctx, r, client, tracker, settings)
			return nil
		})
		return nil
	}

	return d
}

func emitTransitions(ctx context.Context, r *sdk.Runtime, transitions []Transition) {
	now := time.Now().UTC()
	for _, tr := range transitions {
		var err error
		switch {
		case tr.Seed:
			err = r.SeedState(tr.Device, now, tr.Values)
		case tr.Event != "":
			err = r.Event(ctx, tr.Event, tr.Device, "1", tr.Data, tr.Values)
		default:
			err = r.SetState(ctx, tr.Device, tr.Values)
		}
		if err != nil && ctx.Err() == nil {
			slog.Warn("unifi publish failed", "device", tr.Device, "event", tr.Event, "error", err)
		}
	}
}

func runService(ctx context.Context, r *sdk.Runtime, client *Client, tracker *Tracker, settings Settings) {
	connected := false
	setConnected := func(state bool) {
		if state == connected {
			return
		}
		connected = state
		if err := r.SetState(ctx, "system", map[string]any{"connected": state}); err != nil && ctx.Err() == nil {
			slog.Warn("unifi system state update failed", "error", err)
		}
	}

	poll := func() {
		apNames, apErr := client.AccessPoints(ctx)
		if apErr != nil && ctx.Err() == nil {
			slog.Debug("unifi AP refresh failed", "error", apErr)
		}
		stations, err := client.ActiveClients(ctx)
		if err != nil {
			if ctx.Err() == nil {
				slog.Warn("unifi poll failed", "error", err)
				setConnected(false)
			}
			return
		}
		setConnected(true)
		transitions := tracker.ApplySnapshot(time.Now(), stations, apNames)
		emitTransitions(ctx, r, transitions)
	}

	events := make(chan ControllerEvent, 64)
	if settings.Websocket {
		go func() {
			backoff := 2 * time.Second
			for ctx.Err() == nil {
				err := client.StreamEvents(ctx, func(ev ControllerEvent) {
					select {
					case events <- ev:
					default:
					}
				})
				if ctx.Err() != nil {
					return
				}
				slog.Warn("unifi websocket disconnected; retrying", "error", err, "backoff", backoff)
				timer := time.NewTimer(backoff)
				select {
				case <-ctx.Done():
					timer.Stop()
					return
				case <-timer.C:
				}
				if backoff < 30*time.Second {
					backoff = min(30*time.Second, backoff*2)
				}
			}
		}()
	}

	poll()

	pollTicker := time.NewTicker(time.Duration(settings.SyncInterval * float64(time.Second)))
	defer pollTicker.Stop()
	expireTicker := time.NewTicker(time.Second)
	defer expireTicker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-pollTicker.C:
			poll()
		case <-expireTicker.C:
			transitions := tracker.CheckExpirations(time.Now())
			emitTransitions(ctx, r, transitions)
		case ev := <-events:
			transitions := tracker.ApplyEvent(time.Now(), ev)
			emitTransitions(ctx, r, transitions)
		}
	}
}
