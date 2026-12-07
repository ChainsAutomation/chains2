package unifi

import (
	"slices"
	"time"
)

const (
	EventArrived  = "unifi.arrived"
	EventDeparted = "unifi.departed"
	EventRoamed   = "unifi.roamed"
	EventOccupied = "unifi.occupied"
	EventVacant   = "unifi.vacant"
)

// TrackedClient configures one monitored MAC address.
type TrackedClient struct {
	ID        string
	Name      string
	MAC       string
	Household bool
	Tags      []string
}

// Transition describes either a state update or a state-backed Chains event emitted by Tracker.
type Transition struct {
	Device string
	Event  string // empty for state-only observation/seed
	Seed   bool
	Data   map[string]any
	Values map[string]any
}

type clientState struct {
	config       TrackedClient
	present      bool
	ap           string
	apMAC        string
	ssid         string
	ip           string
	rssi         int
	wired        bool
	lastSeen     string
	awayDeadline time.Time
}

// Tracker maintains presence, roaming, grace timers, and household occupancy.
type Tracker struct {
	awayGrace   time.Duration
	apOverrides map[string]string
	apNames     map[string]string
	byMAC       map[string]*clientState
	ordered     []*clientState

	initialized    bool
	occupied       bool
	presentClients []string
}

// NewTracker creates a presence tracker for the configured clients.
func NewTracker(clients []TrackedClient, awayGrace time.Duration, apOverrides map[string]string) *Tracker {
	t := &Tracker{
		awayGrace:   awayGrace,
		apOverrides: map[string]string{},
		apNames:     map[string]string{},
		byMAC:       make(map[string]*clientState, len(clients)),
		ordered:     make([]*clientState, 0, len(clients)),
	}
	for mac, name := range apOverrides {
		if norm, ok := NormalizeMAC(mac); ok {
			t.apOverrides[norm] = name
		}
	}
	for _, c := range clients {
		st := &clientState{config: c}
		t.byMAC[c.MAC] = st
		t.ordered = append(t.ordered, st)
	}
	return t
}

func (t *Tracker) resolveAP(apMAC string) string {
	if apMAC == "" {
		return ""
	}
	if name, ok := t.apOverrides[apMAC]; ok && name != "" {
		return name
	}
	if name, ok := t.apNames[apMAC]; ok && name != "" {
		return name
	}
	return apMAC
}

func (st *clientState) fullValues() map[string]any {
	return map[string]any{
		"present":   st.present,
		"ap":        st.ap,
		"ap_mac":    st.apMAC,
		"ssid":      st.ssid,
		"ip":        st.ip,
		"rssi":      st.rssi,
		"wired":     st.wired,
		"last_seen": st.lastSeen,
	}
}

func (t *Tracker) computeHousehold() (bool, []string) {
	present := []string{}
	for _, st := range t.ordered {
		if st.config.Household && st.present {
			present = append(present, st.config.ID)
		}
	}
	slices.Sort(present)
	return len(present) > 0, present
}

func (t *Tracker) householdTransition(seed bool) (Transition, bool) {
	occupied, present := t.computeHousehold()
	prevOccupied := t.occupied
	changed := seed || occupied != prevOccupied || !slices.Equal(present, t.presentClients)
	t.occupied = occupied
	t.presentClients = present
	if !changed {
		return Transition{}, false
	}
	values := map[string]any{
		"occupied":        occupied,
		"present_count":   len(present),
		"present_clients": present,
	}
	tr := Transition{
		Device: "household",
		Seed:   seed,
		Values: values,
	}
	if !seed && occupied != prevOccupied {
		if occupied {
			tr.Event = EventOccupied
		} else {
			tr.Event = EventVacant
		}
		tr.Data = map[string]any{
			"occupied":        occupied,
			"present_count":   len(present),
			"present_clients": present,
		}
	}
	return tr, true
}

// ApplySnapshot reconciles a full REST /stat/sta snapshot and AP name map.
func (t *Tracker) ApplySnapshot(now time.Time, stations []Station, apNames map[string]string) []Transition {
	for mac, name := range apNames {
		if norm, ok := NormalizeMAC(mac); ok && name != "" {
			t.apNames[norm] = name
		}
	}
	seen := make(map[string]Station, len(stations))
	for _, sta := range stations {
		if norm, ok := NormalizeMAC(sta.MAC); ok {
			sta.MAC = norm
			seen[norm] = sta
		}
	}

	initial := !t.initialized
	t.initialized = true
	nowStr := now.UTC().Format(time.RFC3339)
	var out []Transition

	for _, st := range t.ordered {
		sta, online := seen[st.config.MAC]
		if initial {
			if online {
				st.present = true
				st.apMAC = sta.APMAC
				st.ap = t.resolveAP(sta.APMAC)
				st.ssid = sta.ESSID
				st.ip = sta.IP
				st.rssi = sta.EffectiveRSSI()
				st.wired = sta.IsWired
				st.lastSeen = nowStr
			}
			out = append(out, Transition{
				Device: st.config.ID,
				Seed:   true,
				Values: st.fullValues(),
			})
			continue
		}

		if online {
			prevPresent := st.present
			prevAP := st.ap
			prevAPMAC := st.apMAC
			newAP := t.resolveAP(sta.APMAC)
			metadataChanged := st.ap != newAP || st.apMAC != sta.APMAC || st.ssid != sta.ESSID ||
				st.ip != sta.IP || st.rssi != sta.EffectiveRSSI() || st.wired != sta.IsWired

			st.present = true
			st.awayDeadline = time.Time{}
			st.apMAC = sta.APMAC
			st.ap = newAP
			st.ssid = sta.ESSID
			st.ip = sta.IP
			st.rssi = sta.EffectiveRSSI()
			st.wired = sta.IsWired
			st.lastSeen = nowStr

			if !prevPresent {
				out = append(out, Transition{
					Device: st.config.ID,
					Event:  EventArrived,
					Data: map[string]any{
						"client": st.config.ID,
						"mac":    st.config.MAC,
						"ap":     st.ap,
						"ap_mac": st.apMAC,
						"ssid":   st.ssid,
						"ip":     st.ip,
						"wired":  st.wired,
					},
					Values: st.fullValues(),
				})
			} else if prevAPMAC != "" && sta.APMAC != "" && prevAPMAC != sta.APMAC {
				out = append(out, Transition{
					Device: st.config.ID,
					Event:  EventRoamed,
					Data: map[string]any{
						"client":      st.config.ID,
						"mac":         st.config.MAC,
						"from_ap":     prevAP,
						"from_ap_mac": prevAPMAC,
						"to_ap":       st.ap,
						"to_ap_mac":   st.apMAC,
						"ssid":        st.ssid,
						"rssi":        st.rssi,
					},
					Values: st.fullValues(),
				})
			} else if metadataChanged {
				out = append(out, Transition{
					Device: st.config.ID,
					Values: st.fullValues(),
				})
			}
			continue
		}

		// Client not in active stations.
		if st.present {
			if t.awayGrace <= 0 {
				out = append(out, t.markDeparted(st))
			} else if st.awayDeadline.IsZero() {
				st.awayDeadline = now.Add(t.awayGrace)
			}
		}
	}

	if hh, ok := t.householdTransition(initial); ok {
		out = append(out, hh)
	}
	return out
}

func (t *Tracker) markDeparted(st *clientState) Transition {
	lastAP := st.ap
	lastAPMAC := st.apMAC
	st.present = false
	st.awayDeadline = time.Time{}
	return Transition{
		Device: st.config.ID,
		Event:  EventDeparted,
		Data: map[string]any{
			"client":      st.config.ID,
			"mac":         st.config.MAC,
			"last_ap":     lastAP,
			"last_ap_mac": lastAPMAC,
		},
		Values: map[string]any{
			"present": false,
		},
	}
}

// ApplyEvent processes a real-time UniFi WebSocket event.
func (t *Tracker) ApplyEvent(now time.Time, ev ControllerEvent) []Transition {
	if !t.initialized {
		return nil
	}
	mac, ok := NormalizeMAC(ev.User)
	if !ok {
		return nil
	}
	st, tracked := t.byMAC[mac]
	if !tracked {
		return nil
	}
	nowStr := now.UTC().Format(time.RFC3339)
	var out []Transition

	switch ev.Key {
	case "EVT_WU_Connected", "EVT_LU_Connected":
		prevPresent := st.present
		st.present = true
		st.awayDeadline = time.Time{}
		st.wired = ev.Key == "EVT_LU_Connected"
		if ev.AP != "" {
			st.apMAC = ev.AP
			st.ap = t.resolveAP(ev.AP)
		}
		if ev.SSID != "" {
			st.ssid = ev.SSID
		}
		st.lastSeen = nowStr
		if !prevPresent {
			out = append(out, Transition{
				Device: st.config.ID,
				Event:  EventArrived,
				Data: map[string]any{
					"client": st.config.ID,
					"mac":    st.config.MAC,
					"ap":     st.ap,
					"ap_mac": st.apMAC,
					"ssid":   st.ssid,
					"ip":     st.ip,
					"wired":  st.wired,
				},
				Values: st.fullValues(),
			})
		}

	case "EVT_WU_Roam", "EVT_WU_RoamRadio":
		prevPresent := st.present
		prevAP := st.ap
		prevAPMAC := st.apMAC
		if ev.APFrom != "" && prevAPMAC == "" {
			prevAPMAC = ev.APFrom
			prevAP = t.resolveAP(ev.APFrom)
		}
		newAPMAC := ev.APTo
		if newAPMAC == "" {
			newAPMAC = ev.AP
		}
		st.present = true
		st.awayDeadline = time.Time{}
		if newAPMAC != "" {
			st.apMAC = newAPMAC
			st.ap = t.resolveAP(newAPMAC)
		}
		if ev.SSID != "" {
			st.ssid = ev.SSID
		}
		st.lastSeen = nowStr
		if !prevPresent {
			out = append(out, Transition{
				Device: st.config.ID,
				Event:  EventArrived,
				Data: map[string]any{
					"client": st.config.ID,
					"mac":    st.config.MAC,
					"ap":     st.ap,
					"ap_mac": st.apMAC,
					"ssid":   st.ssid,
					"ip":     st.ip,
					"wired":  st.wired,
				},
				Values: st.fullValues(),
			})
		} else if prevAPMAC != "" && st.apMAC != "" && prevAPMAC != st.apMAC {
			out = append(out, Transition{
				Device: st.config.ID,
				Event:  EventRoamed,
				Data: map[string]any{
					"client":      st.config.ID,
					"mac":         st.config.MAC,
					"from_ap":     prevAP,
					"from_ap_mac": prevAPMAC,
					"to_ap":       st.ap,
					"to_ap_mac":   st.apMAC,
					"ssid":        st.ssid,
					"rssi":        st.rssi,
				},
				Values: st.fullValues(),
			})
		}

	case "EVT_WU_Disconnected", "EVT_LU_Disconnected":
		if st.present {
			if t.awayGrace <= 0 {
				out = append(out, t.markDeparted(st))
			} else if st.awayDeadline.IsZero() {
				st.awayDeadline = now.Add(t.awayGrace)
			}
		}
	}

	if len(out) > 0 {
		if hh, ok := t.householdTransition(false); ok {
			out = append(out, hh)
		}
	}
	return out
}

// CheckExpirations marks any client whose away grace period has elapsed as departed.
func (t *Tracker) CheckExpirations(now time.Time) []Transition {
	if !t.initialized {
		return nil
	}
	var out []Transition
	for _, st := range t.ordered {
		if st.present && !st.awayDeadline.IsZero() && !now.Before(st.awayDeadline) {
			out = append(out, t.markDeparted(st))
		}
	}
	if len(out) > 0 {
		if hh, ok := t.householdTransition(false); ok {
			out = append(out, hh)
		}
	}
	return out
}
