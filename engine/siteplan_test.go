package engine

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"testing/fstest"

	chains "chains-automation"
	"chains-automation/bus"
	"chains-automation/operator"
	"chains-automation/state"
)

const testSitePlanDoc = `{
  "format": "siteplan",
  "version": 1,
  "unit": "m",
  "name": "Test Property",
  "site": { "width_m": 20, "height_m": 15, "north_deg": 0, "grid_m": 0.5 },
  "buildings": [{ "id": "house", "name": "House", "origin_m": [1, 1], "rotation_deg": 0, "footprint": [[0,0],[10,0],[10,8],[0,8]] }],
  "levels": [{ "id": "house-g", "building_id": "house", "ordinal": 0, "name": "1st floor", "elevation_m": 0, "ceiling_height_m": 2.4, "path_prefix": ["house", "1st_floor"] }],
  "walls": [],
  "zones": [],
  "fixtures": []
}`

func TestSpatialPlacementAndSitePlanSync(t *testing.T) {
	var upstreamHits atomic.Int32
	var upstreamDown atomic.Bool
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer read-secret" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if upstreamDown.Load() {
			http.Error(w, "down", http.StatusServiceUnavailable)
			return
		}
		upstreamHits.Add(1)
		const etag = `"home:3"`
		if r.Header.Get("If-None-Match") == etag {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("ETag", etag)
		_, _ = w.Write([]byte(`{"plan_id":"home","name":"Home","revision":3,"updated_at":"2026-12-03T12:00:00Z","plan":` + testSitePlanDoc + `}`))
	}))
	defer upstream.Close()

	dbPath := filepath.Join(t.TempDir(), "state.db")
	fixture := newFixture(t, (&memoryBroker{}).open)
	e, err := Open(fixture.ctx, fixture.open(t), Options{
		ID: authorityID, AuthorityID: authorityID, Database: dbPath, OperatorAPI: true,
		SitePlanURL:       upstream.URL,
		SitePlanPublicURL: "https://siteplan.k8s.int.kotelett.no",
		SitePlanToken:     "read-secret",
		OpenOperatorBus: func(ctx context.Context, sub bus.Subscription) (bus.Bus, error) {
			return fixture.connect(ctx, fixture.namespace, sub)
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(fixture.ctx)
	done := make(chan struct{})
	go func() { defer close(done); _ = e.Run(ctx) }()
	closed := false
	stopEngine := func() {
		if !closed {
			closed = true
			cancel()
			<-done
			e.Close()
		}
	}
	defer stopEngine()

	reg, err := chains.New(chains.Registration, "zigbee", chains.Service{
		UUID: "zigbee", Name: "Zigbee", ServiceType: "zigbee2mqtt",
		Devices: []chains.Device{{ID: "lamp1", Name: "Living Lamp", Classes: []string{"toggle"}, Attributes: map[string]chains.Attribute{"power": chains.Writable(chains.PowerSchema, "set_power")}, Actions: []string{"set_power"}}},
		Actions: map[string]map[string]json.RawMessage{"set_power": {"1": json.RawMessage(`{"type":"object","required":["value"],"properties":{"value":{"type":"boolean"}},"additionalProperties":false}`)}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := e.handle(fixture.ctx, reg); err != nil {
		t.Fatal(err)
	}

	assets := fstest.MapFS{"ui/index.html": {Data: []byte("Operator")}, "index.html": {Data: []byte("Household")}}
	handler := e.WebHTTP("op-secret", nil, assets, WebOptions{Operator: true, Household: true, HouseholdToken: "family"})

	// Verify SPA routes for floorplan exist in both apps.
	for _, route := range []string{"/ui/floorplan", "/floorplan"} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1"+route, nil)
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s = %d, want 200", route, rec.Code)
		}
	}

	// Operator PATCH spatial placement + location + sparse attrs (blank value stripped).
	patchReq := httptest.NewRequest(http.MethodPatch, "http://127.0.0.1"+operator.Base+"/devices/zigbee/lamp1/placement",
		strings.NewReader(`{"location":["house","living_room"],"spatial":{"level_id":"house-g","x_m":4.2,"y_m":3.1,"z_m":2.4,"mount":"ceiling"},"attrs":{"height":"high","unused":"   "}}`))
	patchReq.Header.Set("Authorization", "Bearer op-secret")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, patchReq)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("PATCH placement = %d: %s", rec.Code, rec.Body.String())
	}

	_, d, ok := e.view.ServiceDevice("zigbee", "lamp1")
	if !ok || d.Spatial == nil || d.Spatial.LevelID != "house-g" || d.Spatial.XM != 4.2 || d.Spatial.ZM == nil || *d.Spatial.ZM != 2.4 || d.Spatial.Mount != "ceiling" {
		t.Fatalf("unexpected spatial placement: %+v", d.Spatial)
	}
	if len(d.Attrs) != 1 || d.Attrs["height"] != "high" {
		t.Fatalf("expected sparse attrs {height:high} with blank stripped, got %+v", d.Attrs)
	}

	// Verify Placement JSON (used on MQTT events) stays lean without spatial or attrs.
	placementJSON, _ := json.Marshal(d.Placement)
	if strings.Contains(string(placementJSON), "spatial") || strings.Contains(string(placementJSON), "attrs") {
		t.Fatalf("expected lean event Placement JSON, got %s", placementJSON)
	}

	// Verify GET /devices?attr=height=high filters by sparse attrs.
	listReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1"+operator.Base+"/devices?attr=height=high", nil)
	listReq.Header.Set("Authorization", "Bearer op-secret")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, listReq)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"lamp1"`) {
		t.Fatalf("GET /devices?attr=height=high failed: %d %s", rec.Code, rec.Body.String())
	}
	missReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1"+operator.Base+"/devices?attr=height=low", nil)
	missReq.Header.Set("Authorization", "Bearer op-secret")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, missReq)
	if rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), `"lamp1"`) {
		t.Fatalf("GET /devices?attr=height=low unexpectedly matched lamp1: %s", rec.Body.String())
	}

	// Operator GET siteplan fetches from upstream and caches in SQLite.
	getReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1"+operator.Base+"/siteplan", nil)
	getReq.Header.Set("Authorization", "Bearer op-secret")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, getReq)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET siteplan = %d: %s", rec.Code, rec.Body.String())
	}
	var spResp sitePlanResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &spResp); err != nil {
		t.Fatal(err)
	}
	if !spResp.UpstreamConfigured || spResp.PlanID != "home" || spResp.Revision != 3 || spResp.EditorURL != "https://siteplan.k8s.int.kotelett.no/?plan=home" {
		t.Fatalf("unexpected siteplan response: %+v", spResp)
	}

	// Force sync hits upstream with If-None-Match -> 304 Not Modified.
	syncReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1"+operator.Base+"/siteplan/sync", nil)
	syncReq.Header.Set("Authorization", "Bearer op-secret")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, syncReq)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST sync = %d: %s", rec.Code, rec.Body.String())
	}
	if upstreamHits.Load() != 2 {
		t.Fatalf("expected 2 upstream hits (initial + 304), got %d", upstreamHits.Load())
	}

	// Household GET siteplan works with household session cookie even if upstream goes down (serves cached copy).
	loginReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1"+householdBase+"/session", strings.NewReader(`{"token":"family"}`))
	loginReq.RemoteAddr = "127.0.0.1:4321"
	loginReq.Header.Set("Origin", "http://127.0.0.1")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, loginReq)
	if rec.Code != http.StatusOK {
		t.Fatalf("household login = %d", rec.Code)
	}
	cookie := rec.Result().Cookies()[0]

	upstreamDown.Store(true)
	e.sitePlan.lastCheck = e.sitePlan.lastCheck.Add(-sitePlanCacheTTL * 2)
	hhReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1"+householdBase+"/siteplan", nil)
	hhReq.AddCookie(cookie)
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, hhReq)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET household siteplan = %d: %s", rec.Code, rec.Body.String())
	}
	var hhResp sitePlanResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &hhResp); err != nil {
		t.Fatal(err)
	}
	if !hhResp.Stale || hhResp.PlanID != "home" || len(hhResp.Plan) == 0 {
		t.Fatalf("expected stale cached plan when upstream down: %+v", hhResp)
	}

	// Clear spatial placement via null while preserving location.
	clearReq := httptest.NewRequest(http.MethodPatch, "http://127.0.0.1"+operator.Base+"/devices/zigbee/lamp1/placement",
		strings.NewReader(`{"spatial":null}`))
	clearReq.Header.Set("Authorization", "Bearer op-secret")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, clearReq)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("PATCH clear spatial = %d: %s", rec.Code, rec.Body.String())
	}
	_, d, _ = e.view.ServiceDevice("zigbee", "lamp1")
	if d.Spatial != nil || len(d.Location) != 2 {
		t.Fatalf("expected spatial nil and location preserved, got spatial=%+v location=%+v", d.Spatial, d.Location)
	}

	// Verify persistence across SQLite reopen.
	stopEngine()

	reopened, err := state.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	cachedRaw, err := reopened.SitePlanCache()
	if err != nil || len(cachedRaw) == 0 {
		t.Fatalf("expected persisted siteplan_cache, got err=%v len=%d", err, len(cachedRaw))
	}
}
