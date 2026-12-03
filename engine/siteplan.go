package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"chains-automation/operator"
)

const (
	sitePlanCacheTTL = 30 * time.Second
	sitePlanMaxBytes = 4 << 20
)

type sitePlanCache struct {
	Plan      json.RawMessage `json:"plan,omitempty"`
	PlanID    string          `json:"plan_id,omitempty"`
	Revision  int             `json:"revision,omitempty"`
	ETag      string          `json:"etag,omitempty"`
	UpdatedAt string          `json:"updated_at,omitempty"`
	SyncedAt  string          `json:"synced_at,omitempty"`
}

type sitePlanResponse struct {
	Plan               json.RawMessage `json:"plan"`
	PlanID             string          `json:"plan_id,omitempty"`
	Revision           int             `json:"revision"`
	UpdatedAt          string          `json:"updated_at,omitempty"`
	SyncedAt           string          `json:"synced_at,omitempty"`
	EditorURL          string          `json:"editor_url,omitempty"`
	UpstreamConfigured bool            `json:"upstream_configured"`
	Stale              bool            `json:"stale,omitempty"`
	Error              string          `json:"error,omitempty"`
}

type sitePlanManager struct {
	url       string
	publicURL string
	token     string
	client    *http.Client

	mu        sync.Mutex
	lastCheck time.Time
}

func newSitePlanManager(rawURL, publicURL, token string) *sitePlanManager {
	return &sitePlanManager{
		url:       strings.TrimSpace(rawURL),
		publicURL: strings.TrimSpace(publicURL),
		token:     strings.TrimSpace(token),
		client:    &http.Client{Timeout: 8 * time.Second},
	}
}

func (m *sitePlanManager) upstreamEndpoint() string {
	if m == nil || m.url == "" {
		return ""
	}
	trimmed := strings.TrimRight(m.url, "/")
	if strings.Contains(trimmed, "/api/v1/") {
		return trimmed
	}
	return trimmed + "/api/v1/plan"
}

func (m *sitePlanManager) editorURL(planID string) string {
	if m == nil || m.publicURL == "" {
		return ""
	}
	base := strings.TrimRight(m.publicURL, "/")
	if planID != "" {
		return base + "/?plan=" + url.QueryEscape(planID)
	}
	return base
}

func readSitePlanCache(raw json.RawMessage) sitePlanCache {
	var c sitePlanCache
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &c)
	}
	return c
}

func validateSitePlanDoc(raw json.RawMessage) (json.RawMessage, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil, errors.New("plan is required")
	}
	var probe struct {
		Format    string          `json:"format"`
		Version   int             `json:"version"`
		Name      string          `json:"name"`
		Site      json.RawMessage `json:"site"`
		Buildings json.RawMessage `json:"buildings"`
		Levels    json.RawMessage `json:"levels"`
	}
	if err := json.Unmarshal(trimmed, &probe); err != nil {
		return nil, fmt.Errorf("invalid siteplan JSON: %w", err)
	}
	if probe.Format != "siteplan" || probe.Version != 1 {
		return nil, fmt.Errorf("unsupported siteplan format %q v%d (expected siteplan v1)", probe.Format, probe.Version)
	}
	if len(probe.Site) == 0 || len(probe.Buildings) == 0 || len(probe.Levels) == 0 {
		return nil, errors.New("siteplan must include site, buildings, and levels")
	}
	return bytes.Clone(trimmed), nil
}

func (e *Engine) loadSitePlanCache() sitePlanCache {
	if e.authority == nil {
		return sitePlanCache{}
	}
	raw, err := e.authority.SitePlanCache()
	if err != nil {
		return sitePlanCache{}
	}
	return readSitePlanCache(raw)
}

func (e *Engine) saveSitePlanCache(c sitePlanCache) error {
	if e.authority == nil {
		return errors.New("authority required")
	}
	raw, err := json.Marshal(c)
	if err != nil {
		return err
	}
	return e.authority.SetSitePlanCache(raw)
}

func (e *Engine) sitePlanResponseFromCache(c sitePlanCache, stale bool, errMsg string) sitePlanResponse {
	plan := c.Plan
	if len(plan) == 0 {
		plan = json.RawMessage("null")
	}
	return sitePlanResponse{
		Plan:               plan,
		PlanID:             c.PlanID,
		Revision:           c.Revision,
		UpdatedAt:          c.UpdatedAt,
		SyncedAt:           c.SyncedAt,
		EditorURL:          e.sitePlan.editorURL(c.PlanID),
		UpstreamConfigured: e.sitePlan != nil && e.sitePlan.upstreamEndpoint() != "",
		Stale:              stale,
		Error:              errMsg,
	}
}

func (e *Engine) syncSitePlan(ctx context.Context, force bool) (sitePlanResponse, error) {
	c := e.loadSitePlanCache()
	if e.sitePlan == nil || e.sitePlan.upstreamEndpoint() == "" {
		return e.sitePlanResponseFromCache(c, false, ""), nil
	}

	e.sitePlan.mu.Lock()
	defer e.sitePlan.mu.Unlock()

	// Re-read inside lock in case another goroutine updated cache.
	c = e.loadSitePlanCache()
	if !force && len(c.Plan) > 0 && time.Since(e.sitePlan.lastCheck) < sitePlanCacheTTL {
		return e.sitePlanResponseFromCache(c, false, ""), nil
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, e.sitePlan.upstreamEndpoint(), nil)
	if err != nil {
		return e.sitePlanResponseFromCache(c, len(c.Plan) > 0, err.Error()), err
	}
	if e.sitePlan.token != "" {
		req.Header.Set("Authorization", "Bearer "+e.sitePlan.token)
	}
	if c.ETag != "" {
		req.Header.Set("If-None-Match", c.ETag)
	}

	resp, err := e.sitePlan.client.Do(req)
	if err != nil {
		return e.sitePlanResponseFromCache(c, len(c.Plan) > 0, err.Error()), err
	}
	defer resp.Body.Close()

	now := time.Now().UTC().Format(time.RFC3339)
	if resp.StatusCode == http.StatusNotModified {
		e.sitePlan.lastCheck = time.Now()
		return e.sitePlanResponseFromCache(c, false, ""), nil
	}
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		err := fmt.Errorf("siteplan upstream returned %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
		return e.sitePlanResponseFromCache(c, len(c.Plan) > 0, err.Error()), err
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, sitePlanMaxBytes+1))
	if err != nil {
		return e.sitePlanResponseFromCache(c, len(c.Plan) > 0, err.Error()), err
	}
	if len(body) > sitePlanMaxBytes {
		err := errors.New("siteplan upstream response too large")
		return e.sitePlanResponseFromCache(c, len(c.Plan) > 0, err.Error()), err
	}

	// Accept either a PlanEnvelope { plan, plan_id, revision, updated_at } or a raw siteplan v1 document.
	var envelope struct {
		Plan      json.RawMessage `json:"plan"`
		PlanID    string          `json:"plan_id"`
		Revision  int             `json:"revision"`
		UpdatedAt string          `json:"updated_at"`
		Format    string          `json:"format"`
		Version   int             `json:"version"`
	}
	if err := json.Unmarshal(body, &envelope); err != nil {
		return e.sitePlanResponseFromCache(c, len(c.Plan) > 0, err.Error()), err
	}

	var planRaw json.RawMessage
	if envelope.Format == "siteplan" && envelope.Version == 1 {
		planRaw = body
	} else if len(envelope.Plan) > 0 && !bytes.Equal(bytes.TrimSpace(envelope.Plan), []byte("null")) {
		planRaw = envelope.Plan
	} else {
		// Upstream returned an empty default plan (plan: null)
		e.sitePlan.lastCheck = time.Now()
		c.Plan = nil
		c.PlanID = envelope.PlanID
		c.Revision = envelope.Revision
		c.UpdatedAt = envelope.UpdatedAt
		c.ETag = resp.Header.Get("ETag")
		c.SyncedAt = now
		_ = e.saveSitePlanCache(c)
		return e.sitePlanResponseFromCache(c, false, ""), nil
	}

	validated, err := validateSitePlanDoc(planRaw)
	if err != nil {
		return e.sitePlanResponseFromCache(c, len(c.Plan) > 0, err.Error()), err
	}

	c = sitePlanCache{
		Plan:      validated,
		PlanID:    envelope.PlanID,
		Revision:  envelope.Revision,
		ETag:      resp.Header.Get("ETag"),
		UpdatedAt: envelope.UpdatedAt,
		SyncedAt:  now,
	}
	if err := e.saveSitePlanCache(c); err != nil {
		return e.sitePlanResponseFromCache(c, len(c.Plan) > 0, err.Error()), err
	}
	e.sitePlan.lastCheck = time.Now()
	return e.sitePlanResponseFromCache(c, false, ""), nil
}

func (e *Engine) operatorSitePlanRoutes(mux *http.ServeMux, auth func(http.HandlerFunc) http.HandlerFunc) {
	base := operator.Base + "/siteplan"
	mux.HandleFunc("GET "+base, auth(func(w http.ResponseWriter, r *http.Request) {
		res, _ := e.syncSitePlan(r.Context(), false)
		writeJSON(w, http.StatusOK, res)
	}))
	mux.HandleFunc("POST "+base+"/sync", auth(func(w http.ResponseWriter, r *http.Request) {
		res, err := e.syncSitePlan(r.Context(), true)
		if err != nil {
			writeJSON(w, http.StatusBadGateway, res)
			return
		}
		writeJSON(w, http.StatusOK, res)
	}))
	mux.HandleFunc("PUT "+base, auth(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, sitePlanMaxBytes))
		if err != nil {
			http.Error(w, "invalid or oversized siteplan", http.StatusBadRequest)
			return
		}
		var wrapper struct {
			Plan    json.RawMessage `json:"plan"`
			PlanID  string          `json:"plan_id"`
			Format  string          `json:"format"`
			Version int             `json:"version"`
		}
		if err := json.Unmarshal(body, &wrapper); err != nil {
			http.Error(w, "invalid JSON", http.StatusBadRequest)
			return
		}
		rawPlan := body
		if wrapper.Format == "" && len(wrapper.Plan) > 0 {
			rawPlan = wrapper.Plan
		}
		validated, err := validateSitePlanDoc(rawPlan)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		prev := e.loadSitePlanCache()
		now := time.Now().UTC().Format(time.RFC3339)
		planID := wrapper.PlanID
		if planID == "" {
			planID = prev.PlanID
		}
		if planID == "" {
			planID = "local"
		}
		next := sitePlanCache{
			Plan:      validated,
			PlanID:    planID,
			Revision:  prev.Revision + 1,
			UpdatedAt: now,
			SyncedAt:  now,
		}
		if err := e.saveSitePlanCache(next); err != nil {
			http.Error(w, "failed to save siteplan", http.StatusInternalServerError)
			return
		}
		writeJSON(w, http.StatusOK, e.sitePlanResponseFromCache(next, false, ""))
	}))
}

func (e *Engine) householdSitePlanRoutes(mux *http.ServeMux, sessions *browserSessions) {
	mux.HandleFunc("GET "+householdBase+"/siteplan", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		session, ok := sessions.lookup(r)
		if !ok {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if e.authority == nil {
			http.NotFound(w, r)
			return
		}
		ctx, cancel := context.WithCancel(r.Context())
		defer cancel()
		stop := context.AfterFunc(session.Context, cancel)
		defer stop()
		res, _ := e.syncSitePlan(ctx, false)
		writeJSON(w, http.StatusOK, res)
	})
}
