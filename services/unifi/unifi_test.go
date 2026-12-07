package unifi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"chains-automation/sdk"
	"github.com/coder/websocket"
)

func TestNormalizeMAC(t *testing.T) {
	cases := []struct {
		in   string
		want string
		ok   bool
	}{
		{"AA:BB:CC:DD:EE:FF", "aa:bb:cc:dd:ee:ff", true},
		{"aa-bb-cc-dd-ee-ff", "aa:bb:cc:dd:ee:ff", true},
		{"AABBCCDDEEFF", "aa:bb:cc:dd:ee:ff", true},
		{"  01:23:45:67:89:ab ", "01:23:45:67:89:ab", true},
		{"zz:bb:cc:dd:ee:ff", "", false},
		{"aa:bb:cc", "", false},
	}
	for _, tc := range cases {
		got, ok := NormalizeMAC(tc.in)
		if ok != tc.ok || got != tc.want {
			t.Errorf("NormalizeMAC(%q) = (%q, %v), want (%q, %v)", tc.in, got, ok, tc.want, tc.ok)
		}
	}
}

func TestTrackerLifecycleAndDebounce(t *testing.T) {
	base := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	tracker := NewTracker([]TrackedClient{
		{ID: "phone_chris", Name: "Chris", MAC: "aa:bb:cc:dd:ee:01", Household: true},
		{ID: "phone_alex", Name: "Alex", MAC: "aa:bb:cc:dd:ee:02", Household: true},
		{ID: "laptop", Name: "Laptop", MAC: "aa:bb:cc:dd:ee:03", Household: false},
	}, 180*time.Second, map[string]string{
		"11:22:33:44:55:02": "Garage Override",
	})

	aps := map[string]string{
		"11:22:33:44:55:01": "House AP",
		"11:22:33:44:55:02": "Garage AP",
	}

	// Initial baseline seeds state without emitting arrival/occupied events.
	init := tracker.ApplySnapshot(base, []Station{
		{MAC: "aa:bb:cc:dd:ee:01", APMAC: "11:22:33:44:55:01", ESSID: "HomeWiFi", IP: "10.1.0.50", Signal: -55},
	}, aps)
	if len(init) != 4 {
		t.Fatalf("expected 4 seed transitions (3 clients + household), got %d", len(init))
	}
	for _, tr := range init {
		if !tr.Seed || tr.Event != "" {
			t.Fatalf("expected seed-only transition on baseline, got %+v", tr)
		}
	}

	// WebSocket roam from House AP to Garage Override.
	roam := tracker.ApplyEvent(base.Add(10*time.Second), ControllerEvent{
		Key:    "EVT_WU_Roam",
		User:   "aa:bb:cc:dd:ee:01",
		APFrom: "11:22:33:44:55:01",
		APTo:   "11:22:33:44:55:02",
		SSID:   "HomeWiFi",
	})
	if len(roam) != 1 || roam[0].Event != EventRoamed {
		t.Fatalf("expected single roamed event, got %+v", roam)
	}
	if roam[0].Data["from_ap"] != "House AP" || roam[0].Data["to_ap"] != "Garage Override" {
		t.Fatalf("unexpected roam AP names: %+v", roam[0].Data)
	}

	// Disconnect starts grace period — no departure yet.
	disc := tracker.ApplyEvent(base.Add(20*time.Second), ControllerEvent{
		Key:  "EVT_WU_Disconnected",
		User: "aa:bb:cc:dd:ee:01",
	})
	if len(disc) != 0 {
		t.Fatalf("expected no immediate departure during grace period, got %+v", disc)
	}

	// Reappear before grace expires -> timer cancelled, no flap.
	reappear := tracker.ApplySnapshot(base.Add(100*time.Second), []Station{
		{MAC: "aa:bb:cc:dd:ee:01", APMAC: "11:22:33:44:55:02", ESSID: "HomeWiFi", IP: "10.1.0.50", Signal: -58},
	}, aps)
	for _, tr := range reappear {
		if tr.Event != "" {
			t.Fatalf("expected no event on reconnect within grace period, got %+v", tr)
		}
	}
	if expired := tracker.CheckExpirations(base.Add(250 * time.Second)); len(expired) != 0 {
		t.Fatalf("expected cancelled grace timer to produce no departure, got %+v", expired)
	}

	// Now go absent and let grace period expire -> departed + household vacant.
	absent := tracker.ApplySnapshot(base.Add(300*time.Second), nil, aps)
	if len(absent) != 0 {
		t.Fatalf("expected grace timer start on absence, got %+v", absent)
	}
	if mid := tracker.CheckExpirations(base.Add(479 * time.Second)); len(mid) != 0 {
		t.Fatalf("expected no departure before grace deadline, got %+v", mid)
	}
	dep := tracker.CheckExpirations(base.Add(480 * time.Second))
	if len(dep) != 2 || dep[0].Event != EventDeparted || dep[1].Event != EventVacant {
		t.Fatalf("expected departed + vacant transitions, got %+v", dep)
	}
	if dep[0].Data["last_ap"] != "Garage Override" {
		t.Fatalf("expected last_ap=Garage Override, got %+v", dep[0].Data)
	}

	// Non-household laptop arriving should emit arrived, NOT household occupied.
	lap := tracker.ApplyEvent(base.Add(500*time.Second), ControllerEvent{
		Key:  "EVT_LU_Connected",
		User: "aa:bb:cc:dd:ee:03",
	})
	if len(lap) != 1 || lap[0].Event != EventArrived || lap[0].Device != "laptop" {
		t.Fatalf("expected only laptop arrived event, got %+v", lap)
	}

	// Household member arriving emits arrived + occupied.
	alex := tracker.ApplyEvent(base.Add(510*time.Second), ControllerEvent{
		Key:  "EVT_WU_Connected",
		User: "aa:bb:cc:dd:ee:02",
		AP:   "11:22:33:44:55:01",
		SSID: "HomeWiFi",
	})
	if len(alex) != 2 || alex[0].Event != EventArrived || alex[1].Event != EventOccupied {
		t.Fatalf("expected arrived + occupied, got %+v", alex)
	}
}

func TestClientSelfHostedAndReauthAndWebSocket(t *testing.T) {
	var logins atomic.Int32
	var staCalls atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/login":
			logins.Add(1)
			http.SetCookie(w, &http.Cookie{Name: "unifises", Value: "sess-1", Path: "/"})
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"meta":{"rc":"ok"},"data":[]}`))
		case "/api/s/default/stat/sta":
			n := staCalls.Add(1)
			if n == 2 {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_, _ = w.Write([]byte(`{"meta":{"rc":"ok"},"data":[{"mac":"AA:BB:CC:DD:EE:01","ap_mac":"11:22:33:44:55:01","essid":"Home","ip":"10.1.0.50","signal":-61}]}`))
		case "/api/s/default/stat/device":
			_, _ = w.Write([]byte(`{"meta":{"rc":"ok"},"data":[{"mac":"11:22:33:44:55:01","name":"Living Room AP"}]}`))
		case "/wss/s/default/events":
			conn, err := websocket.Accept(w, r, nil)
			if err != nil {
				return
			}
			defer conn.CloseNow()
			frame, _ := json.Marshal(map[string]any{
				"meta": map[string]any{"message": "events"},
				"data": []map[string]any{
					{"key": "EVT_WU_Connected", "user": "AA:BB:CC:DD:EE:01", "ap": "11:22:33:44:55:01", "ssid": "Home"},
				},
			})
			_ = conn.Write(r.Context(), websocket.MessageText, frame)
			_ = conn.Close(websocket.StatusNormalClosure, "done")
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	client, err := NewClient(ClientConfig{
		BaseURL:  srv.URL,
		Site:     "default",
		Username: "chains-reader",
		Password: "secret",
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	aps, err := client.AccessPoints(ctx)
	if err != nil || aps["11:22:33:44:55:01"] != "Living Room AP" {
		t.Fatalf("AccessPoints = (%v, %v)", aps, err)
	}
	stations, err := client.ActiveClients(ctx)
	if err != nil || len(stations) != 1 || stations[0].MAC != "aa:bb:cc:dd:ee:01" {
		t.Fatalf("ActiveClients = (%+v, %v)", stations, err)
	}
	// Second call triggers 401 -> automatic re-login -> succeeds.
	if _, err := client.ActiveClients(ctx); err != nil {
		t.Fatalf("ActiveClients after 401 re-auth failed: %v", err)
	}
	if logins.Load() != 2 {
		t.Fatalf("expected 2 logins (initial + re-auth), got %d", logins.Load())
	}

	gotEvents := []ControllerEvent{}
	_ = client.StreamEvents(ctx, func(ev ControllerEvent) {
		gotEvents = append(gotEvents, ev)
	})
	if len(gotEvents) != 1 || gotEvents[0].Key != "EVT_WU_Connected" || gotEvents[0].User != "aa:bb:cc:dd:ee:01" {
		t.Fatalf("unexpected ws events: %+v", gotEvents)
	}
}

func TestClientUniFiOSPaths(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/auth/login":
			w.Header().Set("X-CSRF-Token", "csrf-abc")
			http.SetCookie(w, &http.Cookie{Name: "TOKEN", Value: "jwt-1", Path: "/"})
			w.WriteHeader(http.StatusOK)
		case "/proxy/network/api/s/home/stat/sta":
			if r.Header.Get("X-CSRF-Token") != "csrf-abc" {
				w.WriteHeader(http.StatusForbidden)
				return
			}
			_, _ = w.Write([]byte(`{"meta":{"rc":"ok"},"data":[]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	client, err := NewClient(ClientConfig{
		BaseURL:  srv.URL,
		Site:     "home",
		UniFiOS:  true,
		Username: "chains-reader",
		Password: "secret",
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	if _, err := client.ActiveClients(context.Background()); err != nil {
		t.Fatalf("UniFi OS ActiveClients failed: %v", err)
	}
}

func TestConfigLoadingAndValidation(t *testing.T) {
	settings := DefaultSettings()
	_, err := sdk.LoadConfig("unifi", []string{
		"--url", "https://unifi.local",
		"--username", "chains-reader",
		"--password", "secret",
		"--clients", `{ phone_chris = "aa:bb:cc:dd:ee:ff" }`,
	}, &settings)
	if err != nil {
		t.Fatalf("LoadConfig failed: %v", err)
	}
	def := Definition(settings)
	if err := def.Hooks.OnInit(context.Background(), nil); err != nil {
		t.Fatalf("OnInit failed: %v", err)
	}
	if len(def.Service.Devices) != 3 {
		t.Fatalf("expected 3 devices (phone_chris, household, system), got %d", len(def.Service.Devices))
	}
}
