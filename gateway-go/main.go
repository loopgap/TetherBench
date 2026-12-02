// TetherBench local Gateway — Go equivalence experiment (ADR 0001).
// Behavior source of truth: contracts/gateway-conformance.md, mirrored from
// apps/gateway/server.mjs (Node reference). Standard library only.
package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf16"
)

const (
	defaultPort      = 4175
	maxBodyBytes     = 16 * 1024
	maxDevices       = 64
	maxCapabilities  = 16
	maxDataBytes     = 4096
	maxNameLen       = 64
	heartbeatTimeout = 15 * time.Second
	sweepInterval    = 1 * time.Second
)

var (
	reDeviceID   = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`)
	reCapability = regexp.MustCompile(`^[a-z][a-z0-9._-]{0,63}$`)

	reDevicePath     = regexp.MustCompile(`^/api/v1/devices/([^/]+)$`)
	reHeartbeat      = regexp.MustCompile(`^/api/v1/devices/([^/]+)/heartbeat$`)
	reDeviceSessions = regexp.MustCompile(`^/api/v1/devices/([^/]+)/sessions$`)
	reExchange       = regexp.MustCompile(`^/api/v1/sessions/([^/]+)/exchange$`)
	reSessionPath    = regexp.MustCompile(`^/api/v1/sessions/([^/]+)$`)
)

// staticFiles mirrors the Node STATIC_FILES map: URL path -> console file + type.
var staticFiles = map[string]struct{ file, contentType string }{
	"/":           {"index.html", "text/html; charset=utf-8"},
	"/app.js":     {"app.js", "text/javascript; charset=utf-8"},
	"/styles.css": {"styles.css", "text/css; charset=utf-8"},
}

// httpError mirrors the Node HttpError class.
type httpError struct {
	status  int
	code    string
	message string
}

func fail(status int, code, message string) *httpError {
	return &httpError{status: status, code: code, message: message}
}

type device struct {
	id           string
	name         string
	capabilities []string
	lastSeen     time.Time
	sessionID    string // internal; never serialized
}

type session struct {
	id        string
	deviceID  string
	createdAt string
}

type gateway struct {
	port           int
	version        string
	consoleDir     string
	allowedHosts   []string
	allowedOrigins []string

	mu       sync.Mutex // guards all state below; changes are serialized (spec invariant 5)
	devices  map[string]*device
	order    []string // insertion order, so GET /api/v1/devices matches Node's Map ordering
	sessions map[string]*session
}

// utf16Len mirrors JavaScript's String.length (UTF-16 code units).
func utf16Len(s string) int {
	return len(utf16.Encode([]rune(s)))
}

// ---------- JSON response shapes ----------

type publicDevice struct {
	ID            string   `json:"id"`
	Name          string   `json:"name"`
	Capabilities  []string `json:"capabilities"`
	Connected     bool     `json:"connected"`
	LastSeenAt    string   `json:"lastSeenAt"`
	SessionActive bool     `json:"sessionActive"`
}

type healthResponse struct {
	State    string `json:"state"`
	Version  string `json:"version"`
	Devices  int    `json:"devices"`
	Sessions int    `json:"sessions"`
}

type deviceListResponse struct {
	Devices []publicDevice `json:"devices"`
}

type heartbeatResponse struct {
	ID         string `json:"id"`
	LastSeenAt string `json:"lastSeenAt"`
}

type disconnectResponse struct {
	Disconnected    bool `json:"disconnected"`
	ReleasedSession bool `json:"releasedSession"`
}

type sessionResponse struct {
	ID        string `json:"id"`
	DeviceID  string `json:"deviceId"`
	CreatedAt string `json:"createdAt"`
}

type exchangeResponse struct {
	Data       string `json:"data"`
	ByteLength int    `json:"byteLength"`
}

type releaseResponse struct {
	Released bool   `json:"released"`
	ID       string `json:"id"`
}

type errorEnvelope struct {
	Error errorPayload `json:"error"`
}

type errorPayload struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func (d *device) public() publicDevice {
	return publicDevice{
		ID:            d.id,
		Name:          d.name,
		Capabilities:  d.capabilities,
		Connected:     true,
		LastSeenAt:    isoTime(d.lastSeen),
		SessionActive: d.sessionID != "",
	}
}

// isoTime formats like JavaScript's Date.toISOString() (UTC, milliseconds).
func isoTime(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false) // match JSON.stringify: no <-style escaping
	if err := enc.Encode(v); err != nil {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusInternalServerError)
		fmt.Fprint(w, `{"error":{"code":"internal_error","message":"Gateway request failed."}}`)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	w.Write(buf.Bytes())
}

// newSessionID returns a RFC 4122 v4 UUID from crypto/rand (mirrors randomUUID).
func newSessionID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "s-" + strconv.FormatInt(time.Now().UnixNano(), 36) // ponytail: crypto/rand is fatal anyway; keeps server up
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

// ---------- request helpers ----------

// readJSON mirrors Node readJson ordering: size cap -> content type -> empty -> parse.
func readJSON(r *http.Request) (any, *httpError) {
	body, err := io.ReadAll(io.LimitReader(r.Body, maxBodyBytes+1))
	if err != nil {
		return nil, fail(400, "invalid_json", "Request body is not valid JSON.")
	}
	if len(body) > maxBodyBytes {
		return nil, fail(413, "body_too_large", "Request body exceeds 16 KiB.")
	}
	ct := r.Header.Get("Content-Type")
	if i := strings.IndexByte(ct, ';'); i >= 0 {
		ct = ct[:i]
	}
	if strings.ToLower(strings.TrimSpace(ct)) != "application/json" {
		return nil, fail(415, "unsupported_media_type", "Content-Type must be application/json.")
	}
	if len(body) == 0 {
		return nil, fail(400, "empty_body", "A JSON request body is required.")
	}
	var v any
	if json.Unmarshal(body, &v) != nil {
		return nil, fail(400, "invalid_json", "Request body is not valid JSON.")
	}
	return v, nil
}

// decodeSegment mirrors decodeURIComponent, including the URIError -> 400 mapping.
func decodeSegment(raw string) (string, *httpError) {
	s, err := url.PathUnescape(raw)
	if err != nil {
		return "", fail(400, "invalid_path", "Path encoding is invalid.")
	}
	return s, nil
}

type deviceInput struct {
	id           string
	name         string
	capabilities []string
}

// validateDevice mirrors Node validateDevice: object -> id -> name -> capabilities -> duplicates.
func validateDevice(v any) (deviceInput, *httpError) {
	var in deviceInput
	obj, ok := v.(map[string]any)
	if !ok {
		return in, fail(400, "invalid_device", "Device must be a JSON object.")
	}
	id, _ := obj["id"].(string)
	if !reDeviceID.MatchString(id) {
		return in, fail(400, "invalid_device_id", "Device ID has an invalid format.")
	}
	name, ok := obj["name"].(string)
	if !ok || utf16Len(strings.TrimSpace(name)) < 1 || utf16Len(name) > maxNameLen {
		return in, fail(400, "invalid_device_name", "Device name must contain 1 to 64 characters.")
	}
	rawCaps, ok := obj["capabilities"].([]any)
	if !ok || len(rawCaps) > maxCapabilities {
		return in, fail(400, "invalid_capabilities", "Capabilities must contain at most 16 valid names.")
	}
	caps := make([]string, 0, len(rawCaps))
	for _, item := range rawCaps {
		s, ok := item.(string)
		if !ok || !reCapability.MatchString(s) {
			return in, fail(400, "invalid_capabilities", "Capabilities must contain at most 16 valid names.")
		}
		caps = append(caps, s)
	}
	seen := make(map[string]bool, len(caps))
	for _, c := range caps {
		if seen[c] {
			return in, fail(400, "duplicate_capability", "Capabilities must be unique.")
		}
		seen[c] = true
	}
	in.id, in.name, in.capabilities = id, strings.TrimSpace(name), caps
	return in, nil
}

// allowedMethodsFor mirrors the Node function of the same name (encoded path).
func allowedMethodsFor(pathname string) []string {
	if _, ok := staticFiles[pathname]; ok {
		return []string{"GET"}
	}
	switch pathname {
	case "/api/v1/health", "/api/v1/devices":
		return []string{"GET", "POST"}
	}
	switch {
	case reHeartbeat.MatchString(pathname), reDeviceSessions.MatchString(pathname), reExchange.MatchString(pathname):
		return []string{"POST"}
	case reDevicePath.MatchString(pathname), reSessionPath.MatchString(pathname):
		return []string{"DELETE"}
	}
	return nil
}

// ---------- state ----------

// removeDeviceLocked deletes the device and cascades to its session (spec invariant 3/4).
func (g *gateway) removeDeviceLocked(id string) bool {
	d := g.devices[id]
	if d == nil {
		return false
	}
	if d.sessionID != "" {
		delete(g.sessions, d.sessionID)
	}
	delete(g.devices, id)
	g.order = slices.DeleteFunc(g.order, func(x string) bool { return x == id })
	return true
}

func (g *gateway) sweep() {
	cutoff := time.Now().Add(-heartbeatTimeout)
	g.mu.Lock()
	defer g.mu.Unlock()
	for id, d := range g.devices {
		if d.lastSeen.Before(cutoff) {
			g.removeDeviceLocked(id)
		}
	}
}

// ---------- HTTP ----------

func (g *gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
	// Spec invariant 1: bodies ignored by an endpoint must still be consumed
	// (bounded) so the keep-alive connection stays reusable.
	if r.Body != nil {
		defer io.Copy(io.Discard, io.LimitReader(r.Body, maxBodyBytes+1))
	}
	if herr := g.route(w, r); herr != nil {
		writeJSON(w, herr.status, errorEnvelope{Error: errorPayload{Code: herr.code, Message: herr.message}})
	}
}

func (g *gateway) route(w http.ResponseWriter, r *http.Request) *httpError {
	if !slices.Contains(g.allowedHosts, r.Host) {
		return fail(421, "invalid_host", "Use the loopback Gateway address.")
	}
	if origin := r.Header.Get("Origin"); origin != "" && !slices.Contains(g.allowedOrigins, origin) {
		return fail(403, "origin_not_allowed", "Cross-origin requests are not allowed.")
	}

	pathname := r.URL.EscapedPath() // encoded form, like Node's new URL(...).pathname
	method := r.Method

	if st, ok := staticFiles[pathname]; ok && method == "GET" {
		data, err := os.ReadFile(filepath.Join(g.consoleDir, st.file))
		if err != nil {
			return fail(500, "internal_error", "Gateway request failed.")
		}
		w.Header().Set("Content-Type", st.contentType)
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		w.Write(data)
		return nil
	}

	if method == "GET" && pathname == "/api/v1/health" {
		g.mu.Lock()
		devices, sessions := len(g.devices), len(g.sessions)
		g.mu.Unlock()
		writeJSON(w, 200, healthResponse{State: "prototype", Version: g.version, Devices: devices, Sessions: sessions})
		return nil
	}

	if method == "GET" && pathname == "/api/v1/devices" {
		g.mu.Lock()
		list := make([]publicDevice, 0, len(g.devices))
		for _, id := range g.order {
			list = append(list, g.devices[id].public())
		}
		g.mu.Unlock()
		writeJSON(w, 200, deviceListResponse{Devices: list})
		return nil
	}

	if method == "POST" && pathname == "/api/v1/devices" {
		body, herr := readJSON(r)
		if herr != nil {
			return herr
		}
		in, herr := validateDevice(body)
		if herr != nil {
			return herr
		}
		g.mu.Lock()
		defer g.mu.Unlock()
		if _, exists := g.devices[in.id]; exists {
			return fail(409, "device_exists", "A device with this ID is already registered.")
		}
		if len(g.devices) >= maxDevices {
			return fail(429, "device_limit", "The prototype supports at most 64 devices.")
		}
		d := &device{id: in.id, name: in.name, capabilities: in.capabilities, lastSeen: time.Now()}
		g.devices[d.id] = d
		g.order = append(g.order, d.id)
		writeJSON(w, 201, d.public())
		return nil
	}

	if m := reHeartbeat.FindStringSubmatch(pathname); method == "POST" && m != nil {
		id, herr := decodeSegment(m[1])
		if herr != nil {
			return herr
		}
		g.mu.Lock()
		defer g.mu.Unlock()
		d := g.devices[id]
		if d == nil {
			return fail(404, "device_not_found", "Device is not registered.")
		}
		d.lastSeen = time.Now()
		writeJSON(w, 200, heartbeatResponse{ID: d.id, LastSeenAt: isoTime(d.lastSeen)})
		return nil
	}

	if m := reDevicePath.FindStringSubmatch(pathname); method == "DELETE" && m != nil {
		id, herr := decodeSegment(m[1])
		if herr != nil {
			return herr
		}
		g.mu.Lock()
		defer g.mu.Unlock()
		d := g.devices[id]
		if d == nil {
			return fail(404, "device_not_found", "Device is not registered.")
		}
		releasedSession := d.sessionID != ""
		g.removeDeviceLocked(id)
		writeJSON(w, 200, disconnectResponse{Disconnected: true, ReleasedSession: releasedSession})
		return nil
	}

	if m := reDeviceSessions.FindStringSubmatch(pathname); method == "POST" && m != nil {
		id, herr := decodeSegment(m[1])
		if herr != nil {
			return herr
		}
		g.mu.Lock()
		defer g.mu.Unlock()
		d := g.devices[id]
		if d == nil {
			return fail(404, "device_not_found", "Device is not registered.")
		}
		if d.sessionID != "" {
			return fail(409, "session_busy", "Device already has an active session.")
		}
		s := &session{id: newSessionID(), deviceID: id, createdAt: isoTime(time.Now())}
		d.sessionID = s.id
		g.sessions[s.id] = s
		writeJSON(w, 201, sessionResponse{ID: s.id, DeviceID: s.deviceID, CreatedAt: s.createdAt})
		return nil
	}

	if m := reExchange.FindStringSubmatch(pathname); method == "POST" && m != nil {
		id, herr := decodeSegment(m[1])
		if herr != nil {
			return herr
		}
		g.mu.Lock()
		s := g.sessions[id]
		g.mu.Unlock()
		if s == nil {
			return fail(404, "session_not_found", "Session is not active.")
		}
		body, herr := readJSON(r)
		if herr != nil {
			return herr
		}
		data, ok := body.(map[string]any)["data"].(string)
		if !ok {
			return fail(400, "invalid_data", "Data must be a string.")
		}
		if len(data) > maxDataBytes { // UTF-8 bytes, not runes (spec invariant 7)
			return fail(413, "data_too_large", "Simulated data exceeds 4096 bytes.")
		}
		writeJSON(w, 200, exchangeResponse{Data: data, ByteLength: len(data)})
		return nil
	}

	if m := reSessionPath.FindStringSubmatch(pathname); method == "DELETE" && m != nil {
		id, herr := decodeSegment(m[1])
		if herr != nil {
			return herr
		}
		g.mu.Lock()
		defer g.mu.Unlock()
		s := g.sessions[id]
		if s == nil {
			return fail(404, "session_not_found", "Session is not active.")
		}
		delete(g.sessions, id)
		if d := g.devices[s.deviceID]; d != nil && d.sessionID == id {
			d.sessionID = ""
		}
		writeJSON(w, 200, releaseResponse{Released: true, ID: id})
		return nil
	}

	if allowed := allowedMethodsFor(pathname); len(allowed) > 0 && !slices.Contains(allowed, method) {
		w.Header().Set("Allow", strings.Join(allowed, ", "))
		return fail(405, "method_not_allowed", "Method is not allowed for this endpoint.")
	}

	return fail(404, "not_found", "Endpoint was not found.")
}

// ---------- bootstrap ----------

// repoRoot walks up from the executable and the working directory looking for
// the repo root (VERSION + apps/console), so static files and VERSION are read
// in place instead of being copied into gateway-go/.
func repoRoot() string {
	var starts []string
	if exe, err := os.Executable(); err == nil {
		starts = append(starts, filepath.Dir(exe))
	}
	if wd, err := os.Getwd(); err == nil {
		starts = append(starts, wd)
	}
	for _, start := range starts {
		dir := start
		for i := 0; i < 6; i++ {
			v := filepath.Join(dir, "VERSION")
			c := filepath.Join(dir, "apps", "console")
			if vb, err := os.Stat(v); err == nil && !vb.IsDir() {
				if cb, err := os.Stat(c); err == nil && cb.IsDir() {
					return dir
				}
			}
			parent := filepath.Dir(dir)
			if parent == dir {
				break
			}
			dir = parent
		}
	}
	return ""
}

func main() {
	port := defaultPort
	if v, defined := os.LookupEnv("TETHERBENCH_PORT"); defined {
		p, err := strconv.Atoi(strings.TrimSpace(v))
		if err != nil || p < 1 || p > 65535 {
			fmt.Fprintln(os.Stderr, "TETHERBENCH_PORT must be an integer between 1 and 65535.")
			os.Exit(2)
		}
		port = p
	}

	root := repoRoot()
	if root == "" {
		fmt.Fprintln(os.Stderr, "Cannot locate the repository root (VERSION + apps/console).")
		os.Exit(2)
	}
	raw, err := os.ReadFile(filepath.Join(root, "VERSION"))
	if err != nil {
		fmt.Fprintf(os.Stderr, "Cannot read VERSION: %v\n", err)
		os.Exit(2)
	}

	g := &gateway{
		port:           port,
		version:        strings.TrimSpace(string(raw)),
		consoleDir:     filepath.Join(root, "apps", "console"),
		allowedHosts:   []string{"127.0.0.1:" + strconv.Itoa(port), "localhost:" + strconv.Itoa(port)},
		allowedOrigins: []string{"http://127.0.0.1:" + strconv.Itoa(port), "http://localhost:" + strconv.Itoa(port)},
		devices:        make(map[string]*device),
		sessions:       make(map[string]*session),
	}

	// Loopback only, per spec — never 0.0.0.0.
	ln, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
	if err != nil {
		fmt.Fprintf(os.Stderr, "Cannot listen on 127.0.0.1:%d: %v\n", port, err)
		os.Exit(1)
	}

	srv := &http.Server{
		Handler:           g,
		ReadHeaderTimeout: 10 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	// Heartbeat sweep; stops with the context (spec invariant 8).
	go func() {
		ticker := time.NewTicker(sweepInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				g.sweep()
			}
		}
	}()

	// Graceful shutdown: stop accepting, bounded wait for in-flight requests.
	go func() {
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		srv.Shutdown(shutdownCtx)
	}()

	fmt.Printf("TetherBench prototype: http://127.0.0.1:%d\n", port)
	if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
		fmt.Fprintf(os.Stderr, "Gateway stopped: %v\n", err)
		os.Exit(1)
	}
}
