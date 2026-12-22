// TetherBench local Gateway — Go equivalence experiment (ADR 0001).
// Behavior source of truth: contracts/gateway-conformance.md, mirrored from
// apps/gateway/server.ts (the reference implementation). Standard library only.
package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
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
	"unicode/utf8"
)

const (
	defaultPort        = 4175
	maxBodyBytes       = 16 * 1024
	maxDevices         = 64
	maxConnections     = 128
	maxRequests        = 64
	maxCapabilities    = 16
	maxDataBytes       = 4096
	maxNameLen         = 64
	heartbeatTimeout   = 15 * time.Second
	sweepInterval      = 1 * time.Second
	requestBodyTimeout = 10 * time.Second
	// drainTimeout bounds the post-response body drain: a client that declares a
	// huge Content-Length and dribbles bytes can otherwise pin the connection for
	// Server.ReadTimeout (measured 30s). Mirrors Rust's DRAIN_TIMEOUT.
	drainTimeout = 2 * time.Second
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

// staticFiles mirrors the reference STATIC_FILES map: URL path -> file (relative
// to the repository root) + content type. The console migrated to TypeScript, so
// index.html/styles.css are still source under apps/console/ while the .js files
// are build products under build/console/ (npm run build:web). The map is a fixed
// allowlist of constant paths, so nothing user-controlled reaches the join below.
var staticFiles = map[string]struct{ file, contentType string }{
	"/":                   {"apps/console/index.html", "text/html; charset=utf-8"},
	"/styles.css":         {"apps/console/styles.css", "text/css; charset=utf-8"},
	"/app.js":             {"build/console/app.js", "text/javascript; charset=utf-8"},
	"/wireless.js":        {"build/console/wireless.js", "text/javascript; charset=utf-8"},
	"/control-model.js":   {"build/console/control-model.js", "text/javascript; charset=utf-8"},
	"/chain-dashboard.js": {"build/console/chain-dashboard.js", "text/javascript; charset=utf-8"},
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
	port         int
	version      string
	rootDir      string // repository root; staticFiles are relative to it
	allowedHosts []string

	mu       sync.Mutex // guards all state below; changes are serialized (spec invariant 5)
	devices  map[string]*device
	order    []string // insertion order, so GET /api/v1/devices matches Node's Map ordering
	sessions map[string]*session
	requests requestLimiter
}

type requestLimiter struct {
	slots chan struct{}
}

func newRequestLimiter(limit int) requestLimiter {
	return requestLimiter{slots: make(chan struct{}, limit)}
}

func (l requestLimiter) tryAcquire() bool {
	select {
	case l.slots <- struct{}{}:
		return true
	default:
		return false
	}
}

func (l requestLimiter) release() {
	<-l.slots
}

type limitedListener struct {
	net.Listener
	slots chan struct{}
}

func limitConnections(listener net.Listener, limit int) net.Listener {
	return &limitedListener{Listener: listener, slots: make(chan struct{}, limit)}
}

func (l *limitedListener) Accept() (net.Conn, error) {
	for {
		conn, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		select {
		case l.slots <- struct{}{}:
			return &limitedConn{Conn: conn, slots: l.slots}, nil
		default:
			_ = conn.Close()
		}
	}
}

type limitedConn struct {
	net.Conn
	slots chan struct{}
	once  sync.Once
	err   error
}

func (c *limitedConn) Close() error {
	c.once.Do(func() {
		c.err = c.Conn.Close()
		<-c.slots
	})
	return c.err
}

func (c *limitedConn) CloseWrite() error {
	closeWriter, ok := c.Conn.(interface{ CloseWrite() error })
	if !ok {
		return errors.ErrUnsupported
	}
	return closeWriter.CloseWrite()
}

// utf16Len mirrors JavaScript's String.length (UTF-16 code units).
func utf16Len(s string) int {
	return len(utf16.Encode([]rune(s)))
}

// isJSTrimSpace reports whether r is in ECMAScript's WhiteSpace + LineTerminator
// set. strings.TrimSpace cannot be used here: it follows the Unicode White_Space
// property, which differs from JS in two places that matter for contract parity.
// Go trims U+0085 (NEL), which JS does not; JS trims U+FEFF (BOM), which Go does not.
// The BOM difference was measured: a name of "U+FEFF" + "ab" + "U+FEFF" stores
// "ab" in the reference but kept the BOM here.
func isJSTrimSpace(r rune) bool {
	switch r {
	case '\t', '\n', '\v', '\f', '\r', ' ', 0xA0, 0xFEFF:
		return true
	case 0x1680, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000:
		return true
	}
	return r >= 0x2000 && r <= 0x200A
}

// trimJS mirrors JavaScript String.prototype.trim.
func trimJS(s string) string {
	return strings.TrimFunc(s, isJSTrimSpace)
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
	enc.SetEscapeHTML(false) // Match JSON.stringify's non-HTML escaping; Go still escapes U+2028/U+2029.
	if err := enc.Encode(v); err != nil {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = fmt.Fprint(w, `{"error":{"code":"internal_error","message":"Gateway request failed."}}`)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	// Encoder.Encode 追加换行符，JSON.stringify 不追加：逐字节等价须去掉它。
	_, _ = w.Write(bytes.TrimSuffix(buf.Bytes(), []byte("\n")))
}

// newSessionID returns a RFC 4122 v4 UUID from crypto/rand (mirrors randomUUID).
//
// 会话 ID 是能力凭证（持有即可 exchange/DELETE），不可预测性优先于可用性：
// crypto/rand 失败时不降级到时间派生的可预测值，直接终止进程。
func newSessionID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic("crypto/rand unavailable: cannot mint unpredictable session ids")
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

// ---------- request helpers ----------

// readJSON mirrors Node readJson ordering for in-limit bodies:
// size cap -> content type -> empty -> parse.
//
// 超限体不会走到这里：ServeHTTP 在路由前已按 Content-Length 拒绝（契约规定
// 413 优先于 415）。此处的 LimitReader 仍保留，用于兜住 chunked（无
// Content-Length，无法在路由前判定）的请求。
func readJSON(w http.ResponseWriter, r *http.Request) (any, *httpError) {
	// 媒体类型先判，与参考实现一致：无需读体即可判定，故对 chunked 超限 + 错误
	// 媒体类型的请求也返回 415（而非 413），逐字节对齐 Node readJson。
	ct := r.Header.Get("Content-Type")
	if i := strings.IndexByte(ct, ';'); i >= 0 {
		ct = ct[:i]
	}
	if strings.ToLower(strings.TrimSpace(ct)) != "application/json" {
		return nil, fail(415, "unsupported_media_type", "Content-Type must be application/json.")
	}
	rc := http.NewResponseController(w)
	if err := rc.SetReadDeadline(time.Now().Add(requestBodyTimeout)); err != nil {
		return nil, fail(500, "internal_error", "Gateway request failed.")
	}
	defer func() { _ = rc.SetReadDeadline(time.Time{}) }()
	body, err := io.ReadAll(io.LimitReader(r.Body, maxBodyBytes+1))
	if err != nil {
		return nil, fail(400, "invalid_json", "Request body is not valid JSON.")
	}
	if len(body) > maxBodyBytes {
		return nil, fail(413, "body_too_large", "Request body exceeds 16 KiB.")
	}
	if len(body) == 0 {
		return nil, fail(400, "empty_body", "A JSON request body is required.")
	}
	// 契约 §JSON 解析的边界语义：非法 UTF-8 一律拒绝。json.Unmarshal 对字符串内
	// 的非法字节是**静默有损接受**（替换 U+FFFD，实测 {"n":"a\xff"} 解析成功），
	// 故必须像参考实现的 isUtf8 前置门禁一样显式校验。有损解码会改写 JSON 文本
	// 语义——信任边界上的输入校验，fail-closed 优先。
	if !utf8.Valid(body) {
		return nil, fail(400, "invalid_json", "Request body must contain valid UTF-8 JSON.")
	}
	var v any
	if json.Unmarshal(body, &v) != nil {
		return nil, fail(400, "invalid_json", "Request body is not valid JSON.")
	}
	return v, nil
}

// emptyBody mirrors the reference emptyBody(): endpoints with no request body must
// reject one, fail-closed, before any state change. ContentLength is 0 when the
// client declared no body and -1 when the framing is unknown (chunked or
// close-delimited), so != 0 covers both "declared non-empty" and "unknown".
// net/http moves Transfer-Encoding into r.TransferEncoding and deletes the header.
func emptyBody(r *http.Request) *httpError {
	if len(r.TransferEncoding) > 0 || r.ContentLength != 0 {
		return fail(400, "unexpected_body", "This operation has no request body.")
	}
	return nil
}

// decodeSegment mirrors decodeURIComponent, including the URIError -> 400 mapping.
//
// url.PathUnescape 只校验十六进制合法性，不校验 UTF-8；decodeURIComponent 对
// 非法 UTF-8（%FF%FE、overlong %C0%80、代理 %ED%A0%80）会抛 URIError。补一次
// utf8.ValidString 才能与参考实现等价。
//
// 注：畸形十六进制（如 %A）到不了这里——net/http 在 url.ParseRequestURI 阶段
// 就以纯文本 400 拒绝，属契约已澄清的合规实现差异。
func decodeSegment(raw string) (string, *httpError) {
	s, err := url.PathUnescape(raw)
	if err != nil || !utf8.ValidString(s) {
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
	// 长度按裁剪后的值校验：存储的就是裁剪后的值，用原始长度校验会与参考实现
	// 分叉（"  "+63*'n' 原始 67 字符、裁剪后 63，参考实现接受）。
	rawName, ok := obj["name"].(string)
	if !ok {
		return in, fail(400, "invalid_device_name", "Device name must contain 1 to 64 characters.")
	}
	name := trimJS(rawName)
	if utf16Len(name) < 1 || utf16Len(name) > maxNameLen {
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
	in.id, in.name, in.capabilities = id, name, caps
	return in, nil
}

// allowedMethodsFor mirrors the Node function of the same name (encoded path).
func allowedMethodsFor(pathname string) []string {
	if _, ok := staticFiles[pathname]; ok {
		return []string{"GET"}
	}
	// Allow 只能列真正可用的方法：/api/v1/health 只有 GET 路由，广告 POST 会让
	// Allow 与实际的 404 自相矛盾。
	switch pathname {
	case "/api/v1/health":
		return []string{"GET"}
	case "/api/v1/devices":
		return []string{"GET", "POST"}
	}
	switch {
	case reHeartbeat.MatchString(pathname), reDeviceSessions.MatchString(pathname), reExchange.MatchString(pathname):
		return []string{"POST"}
	case reSessionPath.MatchString(pathname):
		return []string{"GET", "DELETE"}
	case reDevicePath.MatchString(pathname):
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

func rejectsExpectation(r *http.Request) bool {
	values := r.Header.Values("Expect")
	if len(values) == 0 {
		return false
	}
	if len(values) != 1 || strings.Contains(values[0], ",") ||
		!strings.EqualFold(strings.Trim(values[0], " \t"), "100-continue") {
		return true
	}
	return r.ContentLength == 0 && len(r.TransferEncoding) == 0
}

func (g *gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	requestAcquired := g.requests.tryAcquire()
	if requestAcquired {
		defer g.requests.release()
	}
	// 排空必须在**任何**提前返回之前注册，包括下面的 boundary 与体积检查：契约
	// "超限体的处理"要求 413/415/403 完整送达，且不得断链或零字节。接收缓冲里残留
	// 未读字节时关闭连接，TCP 会发 RST 并丢弃发送缓冲——实测症状正是
	// `Connection: close` + 未读体得到零字节响应（keep-alive 下 net/http 自行排空，
	// 故既有套件用 fetch 测超限体时完全不复现）。
	//
	// 上限必须是**全部已声明字节**，不能是一个与体积无关的常数：排空不足等于没排空，
	// 剩余字节照样触发 RST（实测 1 MiB 体配 32 KiB 上限仍有 1–2/6 次零字节，而
	// Node/Rust 6/6 干净）。io.Copy 到 Discard 是流式的，内存恒为 8 KiB 缓冲；
	// 慢速客户端由下面的 SetReadDeadline 总时限兜住，与 Rust 的 DRAIN_TIMEOUT 同法。
	if r.Body != nil {
		defer func() {
			rc := http.NewResponseController(w)
			// net/http 在 Flush 响应头时也可能先处理未读请求体。先设置期限，
			// 让这一步和下面的显式排空共用同一个绝对 2 秒预算。
			_ = rc.SetReadDeadline(time.Now().Add(drainTimeout))
			_ = rc.Flush()
			// chunked（ContentLength < 0）边界不可预知，只排到契约上限即止；
			// net/http 已把定长 Body 的读取封顶在 ContentLength，故无需再限一次。
			if r.ContentLength >= 0 {
				io.Copy(io.Discard, r.Body) //nolint:errcheck // 排空失败时 net/http 关闭连接
			} else {
				io.Copy(io.Discard, io.LimitReader(r.Body, maxBodyBytes+1)) //nolint:errcheck
			}
		}()
	}
	if !requestAcquired {
		h.Set("Connection", "close")
		writeJSON(w, 429, errorEnvelope{Error: errorPayload{Code: "request_limit", Message: "Gateway supports at most 64 active HTTP requests."}})
		return
	}
	// Host/Origin 边界检查先于体积检查：
	// 来自不允许的 Origin/Host 的请求，连它的请求体大小都不该被检视。放在 413 之后
	// 会让"既超限又跨源"的请求返回 413 而非 403/421，与参考实现分歧。
	if herr := g.boundary(r); herr != nil {
		writeJSON(w, herr.status, errorEnvelope{Error: errorPayload{Code: herr.code, Message: herr.message}})
		return
	}
	// net/http sends 100 Continue on the first body read and rejects unknown
	// values before this handler. Reject repeated fields and comma lists here,
	// before the deferred drain can read the body or acknowledge the expectation.
	if rejectsExpectation(r) {
		h.Set("Connection", "close")
		writeJSON(w, 417, errorEnvelope{Error: errorPayload{Code: "expectation_not_supported", Message: "Expect requests are not supported."}})
		return
	}
	if values := r.Header.Values("Content-Encoding"); len(values) > 0 && strings.Join(values, ", ") != "identity" {
		writeJSON(w, 415, errorEnvelope{Error: errorPayload{Code: "unsupported_content_encoding", Message: "Compressed request bodies are not supported."}})
		return
	}
	// 契约不变式 2：超限体在任何端点、路由之前一律 413，且不得断链。用声明的
	// Content-Length 判定，无需读体。这让 413 优先于 readJSON 里的 415（媒体类型），
	// 与参考实现逐字节一致。无 Content-Length（chunked）的请求落到 readJSON 的
	// LimitReader 兜底。
	if r.ContentLength > maxBodyBytes {
		writeJSON(w, 413, errorEnvelope{Error: errorPayload{Code: "body_too_large", Message: "Request body exceeds 16 KiB."}})
		return
	}
	// Spec invariant 1: bodies ignored by an endpoint must still be consumed
	// (bounded) so the keep-alive connection stays reusable. Drain happens after
	// the response is written, so it never delays the reply.
	if herr := g.route(w, r); herr != nil {
		writeJSON(w, herr.status, errorEnvelope{Error: errorPayload{Code: herr.code, Message: herr.message}})
	}
}

// isSingleDotSegment / isDoubleDotSegment follow the URL Standard, which counts
// the encoded form "%2e" as a dot (ASCII case-insensitive).
func isSingleDotSegment(seg string) bool {
	return seg == "." || strings.EqualFold(seg, "%2e")
}

func isDoubleDotSegment(seg string) bool {
	return seg == ".." || strings.EqualFold(seg, ".%2e") ||
		strings.EqualFold(seg, "%2e.") || strings.EqualFold(seg, "%2e%2e")
}

// normalizePath applies WHATWG dot-segment removal to an escaped path so that
// "/./app.js" and "/api/v1/./health" route like the reference implementation,
// which parses the request URL with new URL(). Empty segments are preserved, so
// "/api/v1//health" still 404s exactly as the reference does.
func normalizePath(p string) string {
	// 快路径：绝大多数字符串不含点段，避免每次请求都 split/join。
	// 必须同时看编码形式 "%2e"（ASCII 大小写不敏感）：URL Standard 把它当作点段，
	// 而它不含字面 '.'，故只判 Contains(".") 会让 "/api/v1/%2e/health" 逃过归一化
	// 直接 404，与用 new URL() 解析的参考实现分歧。
	if !strings.Contains(p, ".") && !strings.Contains(strings.ToLower(p), "%2e") {
		return p
	}
	segments := strings.Split(p, "/")
	out := make([]string, 0, len(segments))
	for i, seg := range segments {
		isLast := i == len(segments)-1
		switch {
		case isSingleDotSegment(seg):
			if isLast {
				out = append(out, "")
			}
		case isDoubleDotSegment(seg):
			// WHATWG "shorten path": drop the last segment unless at root.
			if len(out) > 1 {
				out = out[:len(out)-1]
			}
			if isLast {
				out = append(out, "")
			}
		default:
			out = append(out, seg)
		}
	}
	return strings.Join(out, "/")
}

// boundary 执行 Host/Origin 白名单检查。
// 由 ServeHTTP 在体积检查之前调用，故跨源/错 Host 的请求连体大小都不被检视。
// 重复 Host 与缺失 Host 由 net/http 在到达此处之前按 RFC 9112 §3.2 拒绝（400）。
func (g *gateway) boundary(r *http.Request) *httpError {
	if !slices.Contains(g.allowedHosts, r.Host) {
		return fail(421, "invalid_host", "Use the loopback Gateway address.")
	}
	// Header.Get 只返回第一个 Origin：把恶意值放在第二个头即可绕过这道
	// DNS-rebinding/CSRF 防线。参考实现读到的是逗号拼接串（必然不在允许集合，
	// 403 fail-closed），这里用 Values+Join 逐字节对齐。
	if origins := r.Header.Values("Origin"); len(origins) > 0 && strings.Join(origins, ", ") != "http://"+r.Host {
		return fail(403, "origin_not_allowed", "Cross-origin requests are not allowed.")
	}
	// Sec-Fetch-Site 检查：浏览器对跨站/同站请求可能不带 Origin，
	// 只查 Origin 会让这类请求长驱直入（实测 DELETE 能一路走到资源查询）。
	// same-origin 与 none 放行，与参考实现 server.ts 逐条对齐。
	switch r.Header.Get("Sec-Fetch-Site") {
	case "cross-site", "same-site":
		return fail(403, "origin_not_allowed", "Cross-origin requests are not allowed.")
	}
	return nil
}

func (g *gateway) route(w http.ResponseWriter, r *http.Request) *httpError {
	// encoded form, like Node's new URL(...).pathname — but that constructor also
	// performs dot-segment removal, which EscapedPath does not, so do it here.
	pathname := normalizePath(r.URL.EscapedPath())
	method := r.Method

	// 无体方法一律要求空请求体（契约 gateway-http.md §输入与资源限制），与参考实现
	// 同在路由之前判定：连 404/405 路径也先给 400 unexpected_body。体积检查已在
	// ServeHTTP 里先跑过，故超限体仍是 413。
	if method == "GET" || method == "HEAD" || method == "DELETE" {
		if herr := emptyBody(r); herr != nil {
			return herr
		}
	}

	if st, ok := staticFiles[pathname]; ok && method == "GET" {
		data, err := os.ReadFile(filepath.Join(g.rootDir, st.file))
		if err != nil {
			return fail(500, "internal_error", "Gateway request failed.")
		}
		w.Header().Set("Content-Type", st.contentType)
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
		body, herr := readJSON(w, r)
		if herr != nil {
			return herr
		}
		in, herr := validateDevice(body)
		if herr != nil {
			return herr
		}
		// 快照后解锁再写：持锁跨 socket 写会让慢客户端（填满内核发送缓冲区后
		// 阻塞 Write）拖住全局锁与心跳扫荡。public() 必须在锁内调用——它读
		// lastSeen/sessionID，而扫荡会改这些字段。
		g.mu.Lock()
		if _, exists := g.devices[in.id]; exists {
			g.mu.Unlock()
			return fail(409, "device_exists", "A device with this ID is already registered.")
		}
		if len(g.devices) >= maxDevices {
			g.mu.Unlock()
			return fail(429, "device_limit", "The prototype supports at most 64 devices.")
		}
		d := &device{id: in.id, name: in.name, capabilities: in.capabilities, lastSeen: time.Now()}
		g.devices[d.id] = d
		g.order = append(g.order, d.id)
		pub := d.public()
		g.mu.Unlock()
		writeJSON(w, 201, pub)
		return nil
	}

	if m := reHeartbeat.FindStringSubmatch(pathname); method == "POST" && m != nil {
		if herr := emptyBody(r); herr != nil {
			return herr
		}
		id, herr := decodeSegment(m[1])
		if herr != nil {
			return herr
		}
		g.mu.Lock()
		d := g.devices[id]
		if d == nil {
			g.mu.Unlock()
			return fail(404, "device_not_found", "Device is not registered.")
		}
		d.lastSeen = time.Now()
		resp := d.public()
		g.mu.Unlock()
		writeJSON(w, 200, resp) // 锁外写响应，见 POST /devices 的 M4 说明
		return nil
	}

	if m := reDevicePath.FindStringSubmatch(pathname); method == "DELETE" && m != nil {
		id, herr := decodeSegment(m[1])
		if herr != nil {
			return herr
		}
		g.mu.Lock()
		d := g.devices[id]
		if d == nil {
			g.mu.Unlock()
			return fail(404, "device_not_found", "Device is not registered.")
		}
		releasedSession := d.sessionID != ""
		g.removeDeviceLocked(id)
		g.mu.Unlock()
		writeJSON(w, 200, disconnectResponse{Disconnected: true, ReleasedSession: releasedSession}) // 锁外写，见 M4
		return nil
	}

	if m := reDeviceSessions.FindStringSubmatch(pathname); method == "POST" && m != nil {
		if herr := emptyBody(r); herr != nil {
			return herr
		}
		id, herr := decodeSegment(m[1])
		if herr != nil {
			return herr
		}
		g.mu.Lock()
		d := g.devices[id]
		if d == nil {
			g.mu.Unlock()
			return fail(404, "device_not_found", "Device is not registered.")
		}
		if d.sessionID != "" {
			g.mu.Unlock()
			return fail(409, "session_busy", "Device already has an active session.")
		}
		s := &session{id: newSessionID(), deviceID: id, createdAt: isoTime(time.Now())}
		d.sessionID = s.id
		g.sessions[s.id] = s
		resp := sessionResponse{ID: s.id, DeviceID: s.deviceID, CreatedAt: s.createdAt}
		g.mu.Unlock()
		writeJSON(w, 201, resp) // 锁外写，见 M4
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
		body, herr := readJSON(w, r)
		if herr != nil {
			return herr
		}
		// 两级断言必须分别用 comma-ok：body.(map[string]any)["data"].(string) 只保护
		// 第二级，body 顶层不是对象（数组/null/字符串/数字/布尔）时会 panic，客户端
		// 收到零字节响应而非 400（违反不变式 6）。
		obj, ok := body.(map[string]any)
		if !ok {
			return fail(400, "invalid_data", "Data must be a string.")
		}
		data, ok := obj["data"].(string)
		if !ok {
			return fail(400, "invalid_data", "Data must be a string.")
		}
		if len(data) > maxDataBytes { // UTF-8 bytes, not runes (spec invariant 7)
			return fail(413, "data_too_large", "Simulated data exceeds 4096 bytes.")
		}
		g.mu.Lock()
		active := g.sessions[id] == s
		g.mu.Unlock()
		if !active {
			return fail(404, "session_not_found", "Session is not active.")
		}
		writeJSON(w, 200, exchangeResponse{Data: data, ByteLength: len(data)})
		return nil
	}

	// GET /api/v1/sessions/{id}（契约 mock-gateway-api.md §会话生命周期）：控制台
	// app.ts 每次加载都调它恢复上次会话，且只容忍 404（其余状态直接抛出）。缺这条
	// 路由会让控制台在 Go/Rust 后端上恢复会话即崩，而既有一致性套件从不调用它，
	// 故这个缺口能穿过所有门禁——现已补上用例（见 test/conformance.test.mjs）。
	if m := reSessionPath.FindStringSubmatch(pathname); method == "GET" && m != nil {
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
		writeJSON(w, 200, sessionResponse{ID: s.id, DeviceID: s.deviceID, CreatedAt: s.createdAt})
		return nil
	}

	if m := reSessionPath.FindStringSubmatch(pathname); method == "DELETE" && m != nil {
		id, herr := decodeSegment(m[1])
		if herr != nil {
			return herr
		}
		g.mu.Lock()
		s := g.sessions[id]
		if s == nil {
			g.mu.Unlock()
			return fail(404, "session_not_found", "Session is not active.")
		}
		delete(g.sessions, id)
		if d := g.devices[s.deviceID]; d != nil && d.sessionID == id {
			d.sessionID = ""
		}
		g.mu.Unlock()
		writeJSON(w, 200, releaseResponse{Released: true, ID: id}) // 锁外写，见 M4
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

func gatewayExitCode(shutdownErr, serveErr error) int {
	if shutdownErr != nil || (serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed)) {
		return 1
	}
	return 0
}

func serveUntilStopped(ctx context.Context, srv *http.Server, listener net.Listener, shutdownTimeout time.Duration) (error, error) {
	serveErrors := make(chan error, 1)
	go func() { serveErrors <- srv.Serve(listener) }()

	select {
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
		defer cancel()
		shutdownErr := srv.Shutdown(shutdownCtx)
		if shutdownErr != nil {
			if closeErr := srv.Close(); closeErr != nil {
				shutdownErr = errors.Join(shutdownErr, fmt.Errorf("force closing active connections failed: %w", closeErr))
			}
		}
		return shutdownErr, <-serveErrors
	case serveErr := <-serveErrors:
		if !errors.Is(serveErr, http.ErrServerClosed) {
			if closeErr := srv.Close(); closeErr != nil {
				serveErr = fmt.Errorf("%w (closing active connections failed: %v)", serveErr, closeErr)
			}
		}
		return nil, serveErr
	}
}

func main() {
	os.Exit(run())
}

func run() int {
	port := defaultPort
	if v, defined := os.LookupEnv("TETHERBENCH_PORT"); defined {
		p, err := strconv.Atoi(strings.TrimSpace(v))
		if err != nil || p < 1 || p > 65535 {
			fmt.Fprintln(os.Stderr, "TETHERBENCH_PORT must be an integer between 1 and 65535.")
			return 2
		}
		port = p
	}

	root := repoRoot()
	if root == "" {
		fmt.Fprintln(os.Stderr, "Cannot locate the repository root (VERSION + apps/console).")
		return 2
	}
	raw, err := os.ReadFile(filepath.Join(root, "VERSION"))
	if err != nil {
		fmt.Fprintf(os.Stderr, "Cannot read VERSION: %v\n", err)
		return 2
	}

	g := &gateway{
		port:         port,
		version:      strings.TrimSpace(string(raw)),
		rootDir:      root,
		allowedHosts: []string{"127.0.0.1:" + strconv.Itoa(port), "localhost:" + strconv.Itoa(port)},
		devices:      make(map[string]*device),
		sessions:     make(map[string]*session),
		requests:     newRequestLimiter(maxRequests),
	}

	// Loopback only, per spec — never 0.0.0.0.
	ln, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
	if err != nil {
		fmt.Fprintf(os.Stderr, "Cannot listen on 127.0.0.1:%d: %v\n", port, err)
		return 1
	}

	srv := &http.Server{
		Handler:           g,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		// 对齐参考实现的 keepAliveTimeout（5s）：空闲 keep-alive 连接须回收，
		// 否则本地进程可无界占用连接（每条一个 goroutine + 读写缓冲）。
		IdleTimeout: 5 * time.Second,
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

	fmt.Printf("TetherBench prototype: http://127.0.0.1:%d\n", port)

	// Shutdown 的第一个动作是关闭 listener，Serve 随即返回 ErrServerClosed；
	// 收到信号时先等待有界排空。Serve 若先因其他原因退出，则立即关闭剩余连接并
	// 返回错误码，避免主协程无限等待信号。
	shutdownErr, serveErr := serveUntilStopped(ctx, srv, limitConnections(ln, maxConnections), 5*time.Second)
	if shutdownErr != nil {
		fmt.Fprintf(os.Stderr, "Graceful shutdown failed: %v\n", shutdownErr)
	}
	if serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
		fmt.Fprintf(os.Stderr, "Gateway stopped: %v\n", serveErr)
	}
	return gatewayExitCode(shutdownErr, serveErr)
}
