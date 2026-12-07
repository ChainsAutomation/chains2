// Package unifi connects Chains to a UniFi Network controller for Wi-Fi/LAN presence and AP roaming.
package unifi

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

// ClientConfig configures how the UniFi HTTP/WebSocket client talks to the controller.
type ClientConfig struct {
	BaseURL            string
	Site               string
	UniFiOS            bool
	Username           string
	Password           string
	CAFile             string
	InsecureSkipVerify bool
	RequestTimeout     time.Duration
}

// Station represents an active client returned by /stat/sta.
type Station struct {
	MAC      string `json:"mac"`
	Hostname string `json:"hostname"`
	Name     string `json:"name"`
	IP       string `json:"ip"`
	APMAC    string `json:"ap_mac"`
	ESSID    string `json:"essid"`
	RSSI     int    `json:"rssi"`
	Signal   int    `json:"signal"`
	IsWired  bool   `json:"is_wired"`
	LastSeen int64  `json:"last_seen"`
}

// EffectiveRSSI returns Signal (dBm, negative) when present, falling back to RSSI.
func (s Station) EffectiveRSSI() int {
	if s.Signal != 0 {
		return s.Signal
	}
	return s.RSSI
}

// ControllerEvent represents a UniFi WebSocket event item.
type ControllerEvent struct {
	Key    string `json:"key"`
	User   string `json:"user"`
	AP     string `json:"ap"`
	APFrom string `json:"ap_from"`
	APTo   string `json:"ap_to"`
	SSID   string `json:"ssid"`
	Time   int64  `json:"time"`
}

// Client communicates with a self-hosted UniFi Network Application or UniFi OS controller.
type Client struct {
	cfg        ClientConfig
	baseURL    *url.URL
	httpClient *http.Client
	jar        *cookiejar.Jar
	tlsConfig  *tls.Config

	mu        sync.Mutex
	csrfToken string
	loggedIn  bool
}

// NormalizeMAC normalizes a MAC address (colon, hyphen, or bare hex) to lowercase aa:bb:cc:dd:ee:ff.
func NormalizeMAC(raw string) (string, bool) {
	cleaned := strings.ToLower(strings.TrimSpace(raw))
	cleaned = strings.ReplaceAll(cleaned, "-", "")
	cleaned = strings.ReplaceAll(cleaned, ":", "")
	if len(cleaned) != 12 {
		return "", false
	}
	for i := 0; i < 12; i++ {
		c := cleaned[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return "", false
		}
	}
	return fmt.Sprintf("%s:%s:%s:%s:%s:%s",
		cleaned[0:2], cleaned[2:4], cleaned[4:6], cleaned[6:8], cleaned[8:10], cleaned[10:12]), true
}

// NewClient validates cfg and builds a UniFi controller client.
func NewClient(cfg ClientConfig) (*Client, error) {
	parsed, err := url.Parse(strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/"))
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return nil, errors.New("unifi url must be a valid http or https URL")
	}
	if strings.TrimSpace(cfg.Site) == "" {
		cfg.Site = "default"
	}
	if cfg.RequestTimeout <= 0 {
		cfg.RequestTimeout = 10 * time.Second
	}
	tlsCfg := &tls.Config{
		MinVersion:         tls.VersionTLS12,
		InsecureSkipVerify: cfg.InsecureSkipVerify, //nolint:gosec // explicit opt-in for self-signed controllers
	}
	if cfg.CAFile != "" {
		pemBytes, err := os.ReadFile(cfg.CAFile)
		if err != nil {
			return nil, fmt.Errorf("read unifi ca_file: %w", err)
		}
		pool, err := x509.SystemCertPool()
		if err != nil || pool == nil {
			pool = x509.NewCertPool()
		}
		if !pool.AppendCertsFromPEM(pemBytes) {
			return nil, errors.New("unifi ca_file contains no valid PEM certificates")
		}
		tlsCfg.RootCAs = pool
	}
	jar, err := cookiejar.New(nil)
	if err != nil {
		return nil, err
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.TLSClientConfig = tlsCfg
	return &Client{
		cfg:     cfg,
		baseURL: parsed,
		httpClient: &http.Client{
			Jar:       jar,
			Transport: transport,
			Timeout:   cfg.RequestTimeout,
		},
		jar:       jar,
		tlsConfig: tlsCfg,
	}, nil
}

func (c *Client) loginPath() string {
	if c.cfg.UniFiOS {
		return "/api/auth/login"
	}
	return "/api/login"
}

func (c *Client) apiPath(suffix string) string {
	prefix := ""
	if c.cfg.UniFiOS {
		prefix = "/proxy/network"
	}
	return fmt.Sprintf("%s/api/s/%s/%s", prefix, url.PathEscape(c.cfg.Site), strings.TrimLeft(suffix, "/"))
}

func (c *Client) wsURL() string {
	u := *c.baseURL
	if u.Scheme == "https" {
		u.Scheme = "wss"
	} else {
		u.Scheme = "ws"
	}
	prefix := ""
	if c.cfg.UniFiOS {
		prefix = "/proxy/network"
	}
	u.Path = fmt.Sprintf("%s/wss/s/%s/events", prefix, url.PathEscape(c.cfg.Site))
	return u.String()
}

// Login authenticates against the controller and stores session cookies / CSRF token.
func (c *Client) Login(ctx context.Context) error {
	payload, err := json.Marshal(map[string]any{
		"username": c.cfg.Username,
		"password": c.cfg.Password,
		"remember": true,
	})
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL.String()+c.loginPath(), bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("unifi login request: %w", err)
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("unifi login failed with status %d", resp.StatusCode)
	}
	c.mu.Lock()
	if token := resp.Header.Get("X-CSRF-Token"); token != "" {
		c.csrfToken = token
	}
	c.loggedIn = true
	c.mu.Unlock()
	return nil
}

func (c *Client) ensureLoggedIn(ctx context.Context) error {
	c.mu.Lock()
	ok := c.loggedIn
	c.mu.Unlock()
	if ok {
		return nil
	}
	return c.Login(ctx)
}

func (c *Client) getJSON(ctx context.Context, path string, out any) error {
	if err := c.ensureLoggedIn(ctx); err != nil {
		return err
	}
	for attempt := 0; attempt < 2; attempt++ {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL.String()+path, nil)
		if err != nil {
			return err
		}
		c.mu.Lock()
		csrf := c.csrfToken
		c.mu.Unlock()
		if csrf != "" {
			req.Header.Set("X-CSRF-Token", csrf)
		}
		resp, err := c.httpClient.Do(req)
		if err != nil {
			return err
		}
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
		resp.Body.Close()
		if readErr != nil {
			return readErr
		}
		if resp.StatusCode == http.StatusUnauthorized && attempt == 0 {
			c.mu.Lock()
			c.loggedIn = false
			c.mu.Unlock()
			if err := c.Login(ctx); err != nil {
				return err
			}
			continue
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return fmt.Errorf("unifi GET %s failed with status %d", path, resp.StatusCode)
		}
		return json.Unmarshal(body, out)
	}
	return errors.New("unifi authentication retry exhausted")
}

// ActiveClients fetches all currently connected clients from /stat/sta.
func (c *Client) ActiveClients(ctx context.Context) ([]Station, error) {
	var envelope struct {
		Data []Station `json:"data"`
	}
	if err := c.getJSON(ctx, c.apiPath("stat/sta"), &envelope); err != nil {
		return nil, err
	}
	for i := range envelope.Data {
		if norm, ok := NormalizeMAC(envelope.Data[i].MAC); ok {
			envelope.Data[i].MAC = norm
		}
		if norm, ok := NormalizeMAC(envelope.Data[i].APMAC); ok {
			envelope.Data[i].APMAC = norm
		}
	}
	return envelope.Data, nil
}

// AccessPoints fetches UniFi devices from /stat/device and returns a map of normalized MAC -> friendly name.
func (c *Client) AccessPoints(ctx context.Context) (map[string]string, error) {
	var envelope struct {
		Data []struct {
			MAC   string `json:"mac"`
			Name  string `json:"name"`
			Model string `json:"model"`
		} `json:"data"`
	}
	if err := c.getJSON(ctx, c.apiPath("stat/device"), &envelope); err != nil {
		return nil, err
	}
	names := make(map[string]string, len(envelope.Data))
	for _, dev := range envelope.Data {
		mac, ok := NormalizeMAC(dev.MAC)
		if !ok {
			continue
		}
		label := strings.TrimSpace(dev.Name)
		if label == "" {
			label = strings.TrimSpace(dev.Model)
		}
		if label != "" {
			names[mac] = label
		}
	}
	return names, nil
}

type wsFrame struct {
	Meta struct {
		Message string `json:"message"`
	} `json:"meta"`
	Data []ControllerEvent `json:"data"`
}

// StreamEvents connects to the UniFi WebSocket event feed and invokes handler for each event until ctx is cancelled or the connection closes.
func (c *Client) StreamEvents(ctx context.Context, handler func(ControllerEvent)) error {
	if err := c.ensureLoggedIn(ctx); err != nil {
		return err
	}
	headers := http.Header{}
	if cookies := c.jar.Cookies(c.baseURL); len(cookies) > 0 {
		parts := make([]string, 0, len(cookies))
		for _, ck := range cookies {
			parts = append(parts, ck.Name+"="+ck.Value)
		}
		headers.Set("Cookie", strings.Join(parts, "; "))
	}
	c.mu.Lock()
	csrf := c.csrfToken
	c.mu.Unlock()
	if csrf != "" {
		headers.Set("X-CSRF-Token", csrf)
	}
	wsTransport := http.DefaultTransport.(*http.Transport).Clone()
	wsTransport.TLSClientConfig = c.tlsConfig
	wsHTTP := &http.Client{Transport: wsTransport}

	conn, resp, err := websocket.Dial(ctx, c.wsURL(), &websocket.DialOptions{
		HTTPClient: wsHTTP,
		HTTPHeader: headers,
	})
	if err != nil {
		if resp != nil && resp.StatusCode == http.StatusUnauthorized {
			c.mu.Lock()
			c.loggedIn = false
			c.mu.Unlock()
		}
		return err
	}
	defer conn.CloseNow()
	conn.SetReadLimit(4 << 20)

	for {
		_, data, err := conn.Read(ctx)
		if err != nil {
			return err
		}
		var frame wsFrame
		if err := json.Unmarshal(data, &frame); err != nil {
			continue
		}
		if frame.Meta.Message != "events" {
			continue
		}
		for _, ev := range frame.Data {
			if norm, ok := NormalizeMAC(ev.User); ok {
				ev.User = norm
			}
			if norm, ok := NormalizeMAC(ev.AP); ok {
				ev.AP = norm
			}
			if norm, ok := NormalizeMAC(ev.APFrom); ok {
				ev.APFrom = norm
			}
			if norm, ok := NormalizeMAC(ev.APTo); ok {
				ev.APTo = norm
			}
			handler(ev)
		}
	}
}
