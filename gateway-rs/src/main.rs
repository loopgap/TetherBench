//! TetherBench 本地 Gateway 的 Rust 实验实现（ADR 0001 运行时选型等价性实验）。
//! 行为真源：contracts/gateway-conformance.md；对照 Node 参考实现 apps/gateway/server.mjs。
//! 仅依赖 std：手写最小 HTTP/1.1 + JSON（json.rs）。仅监听 127.0.0.1。

use std::cell::Cell;
use std::collections::HashMap;
use std::hash::BuildHasher;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

mod json;
use json::Json;

const MAX_BODY_BYTES: u64 = 16 * 1024;
const MAX_DEVICES: usize = 64;
const MAX_CAPABILITIES: usize = 16;
const MAX_DATA_BYTES: usize = 4096;
const MAX_ID_LEN: usize = 64;
const MAX_NAME_UTF16: usize = 64;
const MAX_HEADER_BYTES: usize = 32 * 1024;
const HEARTBEAT_TIMEOUT_MS: u64 = 15_000;
const SWEEP_TICK_MS: u64 = 1_000;
const IO_TIMEOUT: Duration = Duration::from_secs(30);
const DEFAULT_PORT: u16 = 4174;
const CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
const JSON_CT: &str = "application/json; charset=utf-8";

/// (挂载路径, 相对仓库根的文件, Content-Type)。文件始终从磁盘读取（no-store）。
const STATIC_FILES: [(&str, &str, &str); 3] = [
    ("/", "apps/console/index.html", "text/html; charset=utf-8"),
    (
        "/app.js",
        "apps/console/app.js",
        "text/javascript; charset=utf-8",
    ),
    (
        "/styles.css",
        "apps/console/styles.css",
        "text/css; charset=utf-8",
    ),
];

static SHUTDOWN: AtomicBool = AtomicBool::new(false);

// ---------------------------------------------------------------------------
// 错误与响应
// ---------------------------------------------------------------------------

struct HttpError {
    status: u16,
    code: &'static str,
    message: &'static str,
}

impl HttpError {
    const fn new(status: u16, code: &'static str, message: &'static str) -> Self {
        Self {
            status,
            code,
            message,
        }
    }
}

type Res<T> = Result<T, HttpError>;

struct Response {
    status: u16,
    content_type: &'static str,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

fn json_response(status: u16, body: String) -> Response {
    Response {
        status,
        content_type: JSON_CT,
        headers: Vec::new(),
        body: body.into_bytes(),
    }
}

fn error_body(code: &str, message: &str) -> String {
    format!(
        "{{\"error\":{{\"code\":{},\"message\":{}}}}}",
        json::q(code),
        json::q(message)
    )
}

fn error_response(e: &HttpError) -> Response {
    json_response(e.status, error_body(e.code, e.message))
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        201 => "Created",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        413 => "Payload Too Large",
        415 => "Unsupported Media Type",
        421 => "Misdirected Request",
        429 => "Too Many Requests",
        500 => "Internal Server Error",
        501 => "Not Implemented",
        _ => "Unknown",
    }
}

fn render(resp: &Response, keep_alive: bool) -> Vec<u8> {
    let mut out = Vec::with_capacity(320 + resp.body.len());
    let _ = write!(out, "HTTP/1.1 {} {}\r\n", resp.status, reason(resp.status));
    let _ = write!(out, "Date: {}\r\n", http_date(now_ms() / 1000));
    out.extend_from_slice(b"X-Content-Type-Options: nosniff\r\n");
    out.extend_from_slice(b"Referrer-Policy: no-referrer\r\n");
    let _ = write!(out, "Content-Security-Policy: {}\r\n", CSP);
    let _ = write!(out, "Content-Type: {}\r\n", resp.content_type);
    for (k, v) in &resp.headers {
        let _ = write!(out, "{}: {}\r\n", k, v);
    }
    let _ = write!(out, "Content-Length: {}\r\n", resp.body.len());
    out.extend_from_slice(if keep_alive {
        b"Connection: keep-alive\r\n"
    } else {
        b"Connection: close\r\n"
    });
    out.extend_from_slice(b"\r\n");
    out.extend_from_slice(&resp.body);
    out
}

// ---------------------------------------------------------------------------
// 时间与会话 ID
// ---------------------------------------------------------------------------

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Howard Hinnant civil_from_days：纪元天数 -> (年, 月, 日)。
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]，3 月起始
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    (y + i64::from(m <= 2), m, d)
}

/// 等价于 new Date(ms).toISOString()。
fn iso_string(ms: u64) -> String {
    let days = (ms / 86_400_000) as i64;
    let rem = ms % 86_400_000;
    let (y, mo, d) = civil_from_days(days);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        y,
        mo,
        d,
        rem / 3_600_000,
        rem / 60_000 % 60,
        rem / 1000 % 60,
        rem % 1000
    )
}

/// 等价于 Node 的 Date 头（IMF-fixdate）。1970-01-01 是星期四。
fn http_date(secs: u64) -> String {
    const DOW: [&str; 7] = ["Thu", "Fri", "Sat", "Sun", "Mon", "Tue", "Wed"];
    const MON: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let (y, mo, d) = civil_from_days(days);
    format!(
        "{}, {:02} {} {:04} {:02}:{:02}:{:02} GMT",
        DOW[days.rem_euclid(7) as usize],
        d,
        MON[(mo - 1) as usize],
        y,
        rem / 3600,
        rem / 60 % 60,
        rem % 60
    )
}

/// 会话 ID：v4 形状的 UUID。熵来自 std RandomState（进程内 getrandom 播种）+
/// 每线程计数器 + 纳秒时钟 + 线程栈地址；非加密强度，本机回环原型足够。
fn random_uuid_v4() -> String {
    use std::collections::hash_map::RandomState;
    thread_local! {
        static CTR: Cell<u64> = const { Cell::new(0) };
        static SEED: RandomState = RandomState::new();
    }
    let ctr = CTR.with(|c| {
        let v = c.get();
        c.set(v + 1);
        v
    });
    let marker = 0u8;
    let stack_addr = &marker as *const u8 as u64;
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos() as u64;
    let (a, b) = SEED.with(|seed| {
        let a = seed.hash_one((ctr, nanos, stack_addr));
        let b = seed.hash_one((a, ctr.wrapping_mul(0x9E37_79B9_7F4A_7C15)));
        (a, b)
    });
    let mut bytes = [0u8; 16];
    bytes[..8].copy_from_slice(&a.to_be_bytes());
    bytes[8..].copy_from_slice(&b.to_be_bytes());
    bytes[6] = (bytes[6] & 0x0F) | 0x40; // version 4
    bytes[8] = (bytes[8] & 0x3F) | 0x80; // variant 10
    let hex: String = bytes.iter().map(|x| format!("{x:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    )
}

// ---------------------------------------------------------------------------
// 校验（与 Node 参考实现的正则/顺序一致）
// ---------------------------------------------------------------------------

/// `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`
fn valid_device_id(s: &str) -> bool {
    let b = s.as_bytes();
    (1..=MAX_ID_LEN).contains(&b.len())
        && b[0].is_ascii_alphanumeric()
        && b[1..]
            .iter()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
}

/// `^[a-z][a-z0-9._-]{0,63}$`
fn valid_capability(s: &str) -> bool {
    let b = s.as_bytes();
    (1..=MAX_ID_LEN).contains(&b.len())
        && b[0].is_ascii_lowercase()
        && b[1..].iter().all(|c| {
            c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'.' | b'_' | b'-')
        })
}

/// ECMAScript `String.prototype.trim` 的空白集。不能直接用 `str::trim`：它依据
/// Unicode White_Space 属性，与 JS 有两处差异——Rust 裁 U+0085(NEL) 而 JS 不裁；
/// JS 裁 U+FEFF(BOM) 而 Rust 不裁。后者是已实测的分歧：名为 "\u{FEFF}ab\u{FEFF}"
/// 时参考实现存 "ab"，而 `trim` 会保留 BOM。
fn is_js_trim_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n'
            | '\u{B}'
            | '\u{C}'
            | '\r'
            | ' '
            | '\u{A0}'
            | '\u{1680}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    ) || ('\u{2000}'..='\u{200A}').contains(&c)
}

fn trim_js(s: &str) -> &str {
    s.trim_matches(is_js_trim_space)
}

/// 名称：按**裁剪后**的字符串计 UTF-16 单元（同 JS .length），须在 1..=64。
/// 存储的就是裁剪后的值，故校验值与存储值必须是同一字符串；用原始长度校验会与
/// 参考实现分叉（原始 67 字符、裁剪后 63 字符的名字参考实现接受）。
fn valid_name(s: &str) -> bool {
    let trimmed = trim_js(s);
    !trimmed.is_empty() && trimmed.encode_utf16().count() <= MAX_NAME_UTF16
}

/// 等价 decodeURIComponent：解码 %XX，校验 UTF-8；非法序列返回 Err（-> 400）。
fn percent_decode(s: &str) -> Result<String, ()> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            if i + 2 >= b.len() {
                return Err(());
            }
            let hi = (b[i + 1] as char).to_digit(16).ok_or(())?;
            let lo = (b[i + 2] as char).to_digit(16).ok_or(())?;
            out.push((hi * 16 + lo) as u8);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| ())
}

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------

struct Device {
    name: String,
    capabilities: Vec<String>,
    last_seen_ms: u64,
    session_id: Option<String>,
}

struct Session {
    device_id: String,
}

#[derive(Default)]
struct State {
    // Vec 而非 HashMap：GET /devices 必须按插入序返回（差分测试对照 Node Map）。
    // 上限 64 个设备，线性查找开销可忽略。
    devices: Vec<(String, Device)>,
    sessions: HashMap<String, Session>,
}

impl State {
    fn device(&self, id: &str) -> Option<&Device> {
        self.devices.iter().find(|(k, _)| k == id).map(|(_, d)| d)
    }

    fn device_mut(&mut self, id: &str) -> Option<&mut Device> {
        self.devices
            .iter_mut()
            .find(|(k, _)| k == id)
            .map(|(_, d)| d)
    }
}

fn remove_device(st: &mut State, id: &str) -> bool {
    match st.devices.iter().position(|(k, _)| k == id) {
        Some(i) => {
            let (_, d) = st.devices.remove(i);
            if let Some(sid) = d.session_id {
                st.sessions.remove(&sid);
            }
            true
        }
        None => false,
    }
}

struct Server {
    version: String,
    port: u16,
    root: PathBuf,
    state: Mutex<State>,
}

impl Server {
    fn new(version: String, port: u16, root: PathBuf) -> Self {
        Self {
            version,
            port,
            root,
            state: Mutex::new(State::default()),
        }
    }

    fn host_allowed(&self, host: &str) -> bool {
        host == format!("127.0.0.1:{}", self.port) || host == format!("localhost:{}", self.port)
    }

    fn origin_allowed(&self, origin: &str) -> bool {
        origin == format!("http://127.0.0.1:{}", self.port)
            || origin == format!("http://localhost:{}", self.port)
    }
}

// ---------------------------------------------------------------------------
// 路由
// ---------------------------------------------------------------------------

enum Route<'a> {
    Static(usize),
    Health,
    Devices,
    Device(&'a str),
    Heartbeat(&'a str),
    DeviceSessions(&'a str),
    SessionExchange(&'a str),
    Session(&'a str),
    Unknown,
}

/// URL Standard 的点段：编码形式 "%2e" 同样算点（ASCII 大小写不敏感）。
fn is_single_dot_segment(seg: &str) -> bool {
    seg == "." || seg.eq_ignore_ascii_case("%2e")
}

fn is_double_dot_segment(seg: &str) -> bool {
    seg == ".."
        || seg.eq_ignore_ascii_case(".%2e")
        || seg.eq_ignore_ascii_case("%2e.")
        || seg.eq_ignore_ascii_case("%2e%2e")
}

/// 对已转义路径执行 WHATWG 点段移除，使 "/./app.js"、"/api/v1/./health" 与参考
/// 实现（用 new URL() 解析）一致。空段保留，故 "/api/v1//health" 仍是 404。
fn normalize_path(path: &str) -> String {
    // 快路径：绝大多数字符串不含点段，避免每次请求都 split/collect。
    if !path.contains('.') {
        return path.to_string();
    }
    let segments: Vec<&str> = path.split('/').collect();
    let mut out: Vec<&str> = Vec::with_capacity(segments.len());
    for (i, seg) in segments.iter().enumerate() {
        let is_last = i == segments.len() - 1;
        if is_single_dot_segment(seg) {
            if is_last {
                out.push("");
            }
        } else if is_double_dot_segment(seg) {
            // WHATWG "shorten path"：除非在根，去掉最后一段。
            if out.len() > 1 {
                out.pop();
            }
            if is_last {
                out.push("");
            }
        } else {
            out.push(seg);
        }
    }
    out.join("/")
}

fn route_of(path: &str) -> Route<'_> {
    for (i, (mount, _, _)) in STATIC_FILES.iter().enumerate() {
        if path == *mount {
            return Route::Static(i);
        }
    }
    if path == "/api/v1/health" {
        return Route::Health;
    }
    if path == "/api/v1/devices" {
        return Route::Devices;
    }
    let seg: Vec<&str> = path.split('/').collect();
    if seg.len() >= 5 && seg[1] == "api" && seg[2] == "v1" && !seg[4].is_empty() {
        match (seg[3], seg.len()) {
            ("devices", 5) => return Route::Device(seg[4]),
            ("devices", 6) if seg[5] == "heartbeat" => return Route::Heartbeat(seg[4]),
            ("devices", 6) if seg[5] == "sessions" => return Route::DeviceSessions(seg[4]),
            ("sessions", 5) => return Route::Session(seg[4]),
            ("sessions", 6) if seg[5] == "exchange" => return Route::SessionExchange(seg[4]),
            _ => {}
        }
    }
    Route::Unknown
}

fn allowed_for(route: &Route<'_>) -> &'static [&'static str] {
    match route {
        Route::Static(_) => &["GET"],
        // Allow 只能列真正可用的方法：Health 只有 GET 路由，广告 POST 会让 Allow
        // 与实际 404/405 自相矛盾（与 Node/Go 对齐）。
        Route::Health => &["GET"],
        Route::Devices => &["GET", "POST"],
        Route::Device(_) => &["DELETE"],
        Route::Heartbeat(_) | Route::DeviceSessions(_) | Route::SessionExchange(_) => &["POST"],
        Route::Session(_) => &["DELETE"],
        Route::Unknown => &[],
    }
}

// ---------------------------------------------------------------------------
// 请求头解析
// ---------------------------------------------------------------------------

struct RequestHead {
    method: String,
    path: String,
    version: String,
    headers: Vec<(String, String)>,
}

impl RequestHead {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    }

    fn wants_keepalive(&self) -> bool {
        let conn = self.header("connection").unwrap_or("");
        let has = |t: &str| conn.split(',').any(|x| x.trim().eq_ignore_ascii_case(t));
        if has("close") {
            return false;
        }
        if self.version == "HTTP/1.1" {
            true
        } else {
            has("keep-alive")
        }
    }

    /// Ok(None) 无体；Err 表示非法 Content-Length（连接关闭）。
    fn content_length(&self) -> Result<Option<u64>, ()> {
        match self.header("content-length") {
            None => Ok(None),
            Some(v) => v.trim().parse::<u64>().map(Some).map_err(|_| ()),
        }
    }
}

/// 读取一行（含 CRLF 剥离），限制累计头部大小；返回 0 表示干净 EOF。
fn read_line_capped<R: BufRead>(mut r: &mut R, total: &mut usize) -> io::Result<Option<String>> {
    let mut raw: Vec<u8> = Vec::with_capacity(128);
    let budget = MAX_HEADER_BYTES.saturating_sub(*total) + 1;
    let n = (&mut r).take(budget as u64).read_until(b'\n', &mut raw)?;
    if n == 0 {
        return Ok(None);
    }
    *total += n;
    if n > budget || raw.last() != Some(&b'\n') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "header line too large",
        ));
    }
    while raw.last() == Some(&b'\n') || raw.last() == Some(&b'\r') {
        raw.pop();
    }
    // 与 Node 对 request.url 的 latin1 处理不同：非法 UTF-8 字节替换为 U+FFFD，
    // 结果是路由不匹配 -> 404，不会崩溃。
    Ok(Some(String::from_utf8_lossy(&raw).into_owned()))
}

fn read_head<R: BufRead>(r: &mut R) -> io::Result<Option<RequestHead>> {
    let mut total = 0usize;
    let request_line;
    loop {
        match read_line_capped(r, &mut total)? {
            None => return Ok(None),                   // keep-alive 空闲关闭
            Some(line) if line.is_empty() => continue, // 忽略前导空行（RFC 9112）
            Some(line) => {
                request_line = line;
                break;
            }
        }
    }
    let parts: Vec<&str> = request_line.split(' ').collect();
    if parts.len() != 3 || parts.iter().any(|p| p.is_empty()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "malformed request line",
        ));
    }
    if parts[2] != "HTTP/1.1" && parts[2] != "HTTP/1.0" {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "unsupported HTTP version",
        ));
    }
    let target = parts[1];
    if !target.starts_with('/') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "unsupported request target",
        ));
    }
    let path = match target.find(['?', '#']) {
        Some(i) => &target[..i],
        None => target,
    };
    let mut headers = Vec::new();
    loop {
        match read_line_capped(r, &mut total)? {
            None => {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "headers truncated",
                ))
            }
            Some(line) if line.is_empty() => break,
            Some(line) => {
                let (name, value) = line
                    .split_once(':')
                    .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "bad header"))?;
                headers.push((name.trim().to_ascii_lowercase(), value.trim().to_string()));
            }
        }
    }
    Ok(Some(RequestHead {
        method: parts[0].to_string(),
        // 点段在解析时归一化，使路由与静态文件匹配看到与参考实现相同的路径。
        path: normalize_path(path),
        version: parts[2].to_string(),
        headers,
    }))
}

// ---------------------------------------------------------------------------
// 端点处理
// ---------------------------------------------------------------------------

fn read_json(req: &RequestHead, body: &[u8]) -> Res<Json> {
    let ct = req.header("content-type").unwrap_or("");
    let base = ct.split(';').next().unwrap_or("").trim();
    if !base.eq_ignore_ascii_case("application/json") {
        return Err(HttpError::new(
            415,
            "unsupported_media_type",
            "Content-Type must be application/json.",
        ));
    }
    if body.is_empty() {
        return Err(HttpError::new(
            400,
            "empty_body",
            "A JSON request body is required.",
        ));
    }
    json::parse(body)
        .map_err(|_| HttpError::new(400, "invalid_json", "Request body is not valid JSON."))
}

fn validate_device(v: &Json) -> Res<()> {
    if !matches!(v, Json::Obj(_)) {
        return Err(HttpError::new(
            400,
            "invalid_device",
            "Device must be a JSON object.",
        ));
    }
    match v.get("id").and_then(Json::as_str) {
        Some(id) if valid_device_id(id) => {}
        _ => {
            return Err(HttpError::new(
                400,
                "invalid_device_id",
                "Device ID has an invalid format.",
            ))
        }
    }
    match v.get("name").and_then(Json::as_str) {
        Some(n) if valid_name(n) => {}
        _ => {
            return Err(HttpError::new(
                400,
                "invalid_device_name",
                "Device name must contain 1 to 64 characters.",
            ))
        }
    }
    let caps = match v.get("capabilities") {
        Some(Json::Arr(a))
            if a.len() <= MAX_CAPABILITIES
                && a.iter()
                    .all(|x| matches!(x.as_str(), Some(s) if valid_capability(s))) =>
        {
            a
        }
        _ => {
            return Err(HttpError::new(
                400,
                "invalid_capabilities",
                "Capabilities must contain at most 16 valid names.",
            ))
        }
    };
    // 上限 16 个，O(n²) 查重即可。
    for i in 0..caps.len() {
        for j in (i + 1)..caps.len() {
            if caps[i].as_str() == caps[j].as_str() {
                return Err(HttpError::new(
                    400,
                    "duplicate_capability",
                    "Capabilities must be unique.",
                ));
            }
        }
    }
    Ok(())
}

fn public_device(id: &str, d: &Device) -> String {
    let caps: Vec<String> = d.capabilities.iter().map(|c| json::q(c)).collect();
    format!(
        "{{\"id\":{},\"name\":{},\"capabilities\":[{}],\"connected\":true,\"lastSeenAt\":{},\"sessionActive\":{}}}",
        json::q(id),
        json::q(&d.name),
        caps.join(","),
        json::q(&iso_string(d.last_seen_ms)),
        d.session_id.is_some()
    )
}

fn decode_id(raw: &str) -> Res<String> {
    percent_decode(raw)
        .map_err(|_| HttpError::new(400, "invalid_path", "Path encoding is invalid."))
}

fn serve_static(srv: &Server, idx: usize) -> Res<Response> {
    let (_, rel, ctype) = STATIC_FILES[idx];
    let bytes = std::fs::read(srv.root.join(rel))
        .map_err(|_| HttpError::new(500, "internal_error", "Gateway request failed."))?;
    Ok(Response {
        status: 200,
        content_type: ctype,
        headers: vec![("Cache-Control".to_string(), "no-store".to_string())],
        body: bytes,
    })
}

fn health(srv: &Server) -> Response {
    let st = srv.state.lock().unwrap_or_else(|e| e.into_inner());
    json_response(
        200,
        format!(
            "{{\"state\":\"prototype\",\"version\":{},\"devices\":{},\"sessions\":{}}}",
            json::q(&srv.version),
            st.devices.len(),
            st.sessions.len()
        ),
    )
}

fn list_devices(srv: &Server) -> Response {
    let st = srv.state.lock().unwrap_or_else(|e| e.into_inner());
    let items: Vec<String> = st
        .devices
        .iter()
        .map(|(id, d)| public_device(id, d))
        .collect();
    json_response(200, format!("{{\"devices\":[{}]}}", items.join(",")))
}

fn register_device(srv: &Server, req: &RequestHead, body: &[u8]) -> Res<Response> {
    let v = read_json(req, body)?;
    validate_device(&v)?;
    // validate_device 已保证以下取值成功。
    let id = v.get("id").and_then(Json::as_str).unwrap_or_default();
    let name = trim_js(v.get("name").and_then(Json::as_str).unwrap_or_default()).to_string();
    let capabilities: Vec<String> = match v.get("capabilities") {
        Some(Json::Arr(a)) => a
            .iter()
            .filter_map(|x| x.as_str().map(str::to_string))
            .collect(),
        _ => Vec::new(),
    };
    let now = now_ms();
    let mut st = srv.state.lock().unwrap_or_else(|e| e.into_inner());
    if st.device(id).is_some() {
        return Err(HttpError::new(
            409,
            "device_exists",
            "A device with this ID is already registered.",
        ));
    }
    if st.devices.len() >= MAX_DEVICES {
        return Err(HttpError::new(
            429,
            "device_limit",
            "The prototype supports at most 64 devices.",
        ));
    }
    let device = Device {
        name,
        capabilities,
        last_seen_ms: now,
        session_id: None,
    };
    let rendered = public_device(id, &device);
    st.devices.push((id.to_string(), device));
    drop(st);
    Ok(json_response(201, rendered))
}

fn heartbeat(srv: &Server, raw_id: &str) -> Res<Response> {
    let id = decode_id(raw_id)?;
    let mut st = srv.state.lock().unwrap_or_else(|e| e.into_inner());
    let d = st.device_mut(&id).ok_or(HttpError::new(
        404,
        "device_not_found",
        "Device is not registered.",
    ))?;
    d.last_seen_ms = now_ms();
    Ok(json_response(
        200,
        format!(
            "{{\"id\":{},\"lastSeenAt\":{}}}",
            json::q(&id),
            json::q(&iso_string(d.last_seen_ms))
        ),
    ))
}

fn delete_device(srv: &Server, raw_id: &str) -> Res<Response> {
    let id = decode_id(raw_id)?;
    let mut st = srv.state.lock().unwrap_or_else(|e| e.into_inner());
    let released = st
        .device(&id)
        .ok_or(HttpError::new(
            404,
            "device_not_found",
            "Device is not registered.",
        ))?
        .session_id
        .is_some();
    remove_device(&mut st, &id);
    Ok(json_response(
        200,
        format!("{{\"disconnected\":true,\"releasedSession\":{released}}}"),
    ))
}

fn create_session(srv: &Server, raw_id: &str) -> Res<Response> {
    let id = decode_id(raw_id)?;
    let mut st = srv.state.lock().unwrap_or_else(|e| e.into_inner());
    let d = st.device_mut(&id).ok_or(HttpError::new(
        404,
        "device_not_found",
        "Device is not registered.",
    ))?;
    if d.session_id.is_some() {
        return Err(HttpError::new(
            409,
            "session_busy",
            "Device already has an active session.",
        ));
    }
    let sid = random_uuid_v4();
    let now = now_ms();
    d.session_id = Some(sid.clone());
    st.sessions.insert(
        sid.clone(),
        Session {
            device_id: id.clone(),
        },
    );
    Ok(json_response(
        201,
        format!(
            "{{\"id\":{},\"deviceId\":{},\"createdAt\":{}}}",
            json::q(&sid),
            json::q(&id),
            json::q(&iso_string(now))
        ),
    ))
}

fn exchange(srv: &Server, raw_id: &str, req: &RequestHead, body: &[u8]) -> Res<Response> {
    let sid = decode_id(raw_id)?;
    {
        let st = srv.state.lock().unwrap_or_else(|e| e.into_inner());
        if !st.sessions.contains_key(&sid) {
            return Err(HttpError::new(
                404,
                "session_not_found",
                "Session is not active.",
            ));
        }
    }
    let v = read_json(req, body)?;
    let data = match &v {
        Json::Obj(_) => v.get("data").and_then(Json::as_str),
        _ => None,
    }
    .ok_or(HttpError::new(
        400,
        "invalid_data",
        "Data must be a string.",
    ))?;
    if data.len() > MAX_DATA_BYTES {
        return Err(HttpError::new(
            413,
            "data_too_large",
            "Simulated data exceeds 4096 bytes.",
        ));
    }
    Ok(json_response(
        200,
        format!(
            "{{\"data\":{},\"byteLength\":{}}}",
            json::q(data),
            data.len()
        ),
    ))
}

fn delete_session(srv: &Server, raw_id: &str) -> Res<Response> {
    let sid = decode_id(raw_id)?;
    let mut st = srv.state.lock().unwrap_or_else(|e| e.into_inner());
    let s = st.sessions.remove(&sid).ok_or(HttpError::new(
        404,
        "session_not_found",
        "Session is not active.",
    ))?;
    if let Some(d) = st.device_mut(&s.device_id) {
        if d.session_id.as_deref() == Some(sid.as_str()) {
            d.session_id = None;
        }
    }
    Ok(json_response(
        200,
        format!("{{\"released\":true,\"id\":{}}}", json::q(&sid)),
    ))
}

/// 请求体已在传输层完整消费（≤16 KiB）或已按超限路径处理；dispatch 不再触碰套接字，
/// 因此所有错误路径（含 exchange 404、session DELETE 404）天然不残留字节。
fn dispatch(srv: &Server, req: &RequestHead, body: &[u8]) -> Response {
    let host_ok = match req.header("host") {
        Some(h) => srv.host_allowed(h),
        None => false,
    };
    if !host_ok {
        return error_response(&HttpError::new(
            421,
            "invalid_host",
            "Use the loopback Gateway address.",
        ));
    }
    if let Some(origin) = req.header("origin") {
        if !srv.origin_allowed(origin) {
            return error_response(&HttpError::new(
                403,
                "origin_not_allowed",
                "Cross-origin requests are not allowed.",
            ));
        }
    }

    let route = route_of(&req.path);
    let method = req.method.as_str();
    let handled: Option<Res<Response>> = match (&route, method) {
        (Route::Static(i), "GET") => Some(serve_static(srv, *i)),
        (Route::Health, "GET") => Some(Ok(health(srv))),
        (Route::Devices, "GET") => Some(Ok(list_devices(srv))),
        (Route::Devices, "POST") => Some(register_device(srv, req, body)),
        (Route::Heartbeat(id), "POST") => Some(heartbeat(srv, id)),
        (Route::Device(id), "DELETE") => Some(delete_device(srv, id)),
        (Route::DeviceSessions(id), "POST") => Some(create_session(srv, id)),
        (Route::SessionExchange(id), "POST") => Some(exchange(srv, id, req, body)),
        (Route::Session(id), "DELETE") => Some(delete_session(srv, id)),
        // id 绑定为 &&str（match &route），由被调函数按 &str 形参自动解引用
        _ => None,
    };
    match handled {
        Some(Ok(resp)) => resp,
        Some(Err(e)) => error_response(&e),
        None => {
            let allowed = allowed_for(&route);
            if !allowed.is_empty() && !allowed.contains(&method) {
                let mut resp = error_response(&HttpError::new(
                    405,
                    "method_not_allowed",
                    "Method is not allowed for this endpoint.",
                ));
                resp.headers.push(("Allow".to_string(), allowed.join(", ")));
                return resp;
            }
            error_response(&HttpError::new(404, "not_found", "Endpoint was not found."))
        }
    }
}

// ---------------------------------------------------------------------------
// 连接处理
// ---------------------------------------------------------------------------

fn discard<R: Read>(r: &mut R, mut remaining: u64) -> io::Result<()> {
    let mut buf = [0u8; 8192];
    while remaining > 0 {
        let want = remaining.min(buf.len() as u64) as usize;
        let got = r.read(&mut buf[..want])?;
        if got == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        remaining -= got as u64;
    }
    Ok(())
}

fn handle_connection(stream: TcpStream, srv: Arc<Server>) {
    // Windows：accept() 返回的 socket 继承 listener 的非阻塞模式，必须显式恢复
    // 阻塞；否则 keep-alive 连接的第二个请求 read 立即返回 WouldBlock，连接被
    // 过早 FIN，undici 复用时收到 RST。（Unix 上 accept 已自动清除 O_NONBLOCK。）
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(IO_TIMEOUT));
    let mut writer = match stream.try_clone() {
        Ok(w) => w,
        Err(_) => return,
    };
    let mut reader = BufReader::new(stream);

    loop {
        if SHUTDOWN.load(Ordering::Relaxed) {
            break;
        }
        let head = match read_head(&mut reader) {
            Ok(Some(h)) => h,
            Ok(None) => break, // 干净 EOF：对端关闭 keep-alive
            Err(_) => break,   // 畸形请求行、非法 Content-Length 或超时：关闭连接
        };
        let mut keep_alive = head.wants_keepalive();
        let mut discard_after: u64 = 0;
        let resp = match head.content_length() {
            Err(()) => {
                keep_alive = false;
                json_response(400, error_body("bad_request", "Malformed Content-Length."))
            }
            Ok(Some(cl)) if cl > MAX_BODY_BYTES => {
                // 契约不变式 2：立即 413，且不缓冲整个请求体（内存有界，恒定 8 KiB）。
                // 与 Node 参考实现一致：响应后仍消费剩余字节并丢弃，使 keep-alive 连接
                // 可安全复用（一致性测试断言 413 后下一请求仍正常）。消费受 IO_TIMEOUT
                // 约束；慢速灌入的对抗客户端至多占用一个工作线程到超时，内存不受影响。
                discard_after = cl;
                error_response(&HttpError::new(
                    413,
                    "body_too_large",
                    "Request body exceeds 16 KiB.",
                ))
            }
            Ok(Some(cl)) => {
                let mut buf = vec![0u8; cl as usize];
                match reader.read_exact(&mut buf) {
                    Ok(()) => dispatch(&srv, &head, &buf),
                    Err(_) => break, // 客户端中止：直接关闭
                }
            }
            Ok(None) => {
                if head.header("transfer-encoding").is_some() {
                    keep_alive = false;
                    error_response(&HttpError::new(
                        501,
                        "not_implemented",
                        "Chunked transfer encoding is not supported.",
                    ))
                } else {
                    dispatch(&srv, &head, &[])
                }
            }
        };
        let bytes = render(&resp, keep_alive);
        if writer.write_all(&bytes).is_err() {
            break;
        }
        if discard_after > 0 && discard(&mut reader, discard_after).is_err() {
            break;
        }
        if !keep_alive {
            break;
        }
    }
}

fn sweeper(srv: Arc<Server>) {
    while !SHUTDOWN.load(Ordering::Relaxed) {
        std::thread::sleep(Duration::from_millis(SWEEP_TICK_MS));
        let cutoff = now_ms().saturating_sub(HEARTBEAT_TIMEOUT_MS);
        let mut st = srv.state.lock().unwrap_or_else(|e| e.into_inner());
        let expired: Vec<String> = st
            .devices
            .iter()
            .filter(|(_, d)| d.last_seen_ms < cutoff)
            .map(|(id, _)| id.clone())
            .collect();
        // remove_device 同时删除其会话（契约不变式 3：心跳超时须连带删会话）。
        for id in expired {
            remove_device(&mut st, &id);
        }
    }
}

fn serve(listener: TcpListener, srv: Arc<Server>) {
    let _ = listener.set_nonblocking(true);
    loop {
        match listener.accept() {
            Ok((stream, _peer)) => {
                let srv = Arc::clone(&srv);
                std::thread::spawn(move || handle_connection(stream, srv));
            }
            Err(ref e) if e.kind() == io::ErrorKind::WouldBlock => {
                if SHUTDOWN.load(Ordering::Relaxed) {
                    break;
                }
                // ponytail: 轮询代替 IOCP/epoll；睡眠必须短，否则新连接在内核 backlog
                // 里等一个轮询周期（曾导致 fetch 每请求 +50ms）。升级路径：事件驱动。
                std::thread::sleep(Duration::from_millis(1));
            }
            // Windows：客户端在 accept 前中止挂起连接时 accept 返回 WSAECONNRESET。
            // 这是可恢复错误，绝不能终止 accept 循环（曾导致服务器永久拒绝新连接）。
            Err(_) => continue,
        }
    }
    // 优雅关闭：停止接受新连接后，给在途请求一个有界宽限期（连接线程在
    // 请求之间检查 SHUTDOWN 标志后退出；扫荡线程同样退出）。
    std::thread::sleep(Duration::from_millis(500));
}

// ---------------------------------------------------------------------------
// 启动配置
// ---------------------------------------------------------------------------

fn find_repo_root() -> Option<PathBuf> {
    fn looks_like_root(p: &Path) -> bool {
        p.join("VERSION").is_file() && p.join("apps").join("console").join("index.html").is_file()
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        candidates.extend(cwd.ancestors().map(Path::to_path_buf));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.extend(dir.ancestors().map(Path::to_path_buf));
        }
    }
    candidates.into_iter().find(|p| looks_like_root(p))
}

fn resolve_port() -> u16 {
    match std::env::var("TETHERBENCH_PORT") {
        Err(std::env::VarError::NotPresent) => DEFAULT_PORT,
        Ok(raw) => match raw.trim().parse::<u32>() {
            Ok(p) if (1..=65_535).contains(&p) => p as u16,
            _ => {
                eprintln!("TETHERBENCH_PORT must be an integer between 1 and 65535.");
                std::process::exit(2);
            }
        },
        Err(std::env::VarError::NotUnicode(_)) => {
            eprintln!("TETHERBENCH_PORT must be an integer between 1 and 65535.");
            std::process::exit(2);
        }
    }
}

/// 终止信号 -> SHUTDOWN 标志（处理器内只做 relaxed store，异步信号安全）。
#[cfg(unix)]
fn install_shutdown_handler() {
    extern "C" fn on_signal(_sig: i32) {
        SHUTDOWN.store(true, Ordering::Relaxed);
    }
    // SAFETY: signal(3) 只注册一个仅写静态 AtomicBool 的处理器；libc 已由 std 链接。
    unsafe {
        extern "C" {
            fn signal(sig: i32, handler: extern "C" fn(i32)) -> i32;
        }
        signal(2, on_signal); // SIGINT
        signal(15, on_signal); // SIGTERM
    }
}

/// Windows：Ctrl+C / Ctrl+Break / 控制台关闭事件 -> SHUTDOWN 标志。
/// （taskkill /F 与 SIGKILL 一样不可捕获，Node 亦如此。）
#[cfg(windows)]
fn install_shutdown_handler() {
    const CTRL_C_EVENT: u32 = 0;
    const CTRL_BREAK_EVENT: u32 = 1;
    const CTRL_CLOSE_EVENT: u32 = 2;
    extern "system" fn on_ctrl(ctrl: u32) -> i32 {
        match ctrl {
            CTRL_C_EVENT | CTRL_BREAK_EVENT | CTRL_CLOSE_EVENT => {
                SHUTDOWN.store(true, Ordering::Relaxed);
                1 // 已处理
            }
            _ => 0,
        }
    }
    // SAFETY: SetConsoleCtrlHandler 注册仅写静态 AtomicBool 的处理器；
    // kernel32 在 Windows 目标上默认链接。
    unsafe {
        extern "system" {
            fn SetConsoleCtrlHandler(
                handler: Option<extern "system" fn(u32) -> i32>,
                add: i32,
            ) -> i32;
        }
        SetConsoleCtrlHandler(Some(on_ctrl), 1);
    }
}

fn main() {
    let port = resolve_port();
    let root = find_repo_root().unwrap_or_else(|| {
        eprintln!(
            "Cannot locate the repository root (VERSION + apps/console). Run inside the repo."
        );
        std::process::exit(2);
    });
    let version = match std::fs::read_to_string(root.join("VERSION")) {
        Ok(v) => v.trim().to_string(),
        Err(e) => {
            eprintln!("Cannot read VERSION: {e}");
            std::process::exit(2);
        }
    };
    install_shutdown_handler();
    let srv = Arc::new(Server::new(version, port, root));
    {
        let srv = Arc::clone(&srv);
        std::thread::spawn(move || sweeper(srv));
    }
    // 仅绑定回环地址，绝不 0.0.0.0。
    let listener = match TcpListener::bind(("127.0.0.1", port)) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("Cannot bind 127.0.0.1:{port}: {e}");
            std::process::exit(1);
        }
    };
    println!("TetherBench prototype (Rust): http://127.0.0.1:{port}");
    serve(listener, srv);
}

// ---------------------------------------------------------------------------
// 单元测试（纯逻辑；HTTP 端到端由 test/conformance.test.mjs 黑盒验证）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_string_matches_js() {
        assert_eq!(iso_string(1_700_000_000_123), "2023-11-14T22:13:20.123Z");
        assert_eq!(iso_string(1_709_164_800_000), "2024-02-29T00:00:00.000Z"); // 闰日
        assert_eq!(iso_string(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_string(1_735_689_599_999), "2024-12-31T23:59:59.999Z");
    }

    #[test]
    fn http_date_matches_node() {
        assert_eq!(http_date(0), "Thu, 01 Jan 1970 00:00:00 GMT");
        assert_eq!(http_date(1_700_000_000), "Tue, 14 Nov 2023 22:13:20 GMT");
    }

    #[test]
    fn percent_decode_matches_decode_uri_component() {
        assert_eq!(percent_decode("a%2Fb").unwrap(), "a/b");
        assert_eq!(percent_decode("%E4%B8%AD%E6%96%87").unwrap(), "中文");
        assert_eq!(percent_decode("plus+stays").unwrap(), "plus+stays");
        assert!(percent_decode("%E0%A4%A").is_err()); // 截断的 UTF-8 序列
        assert!(percent_decode("%zz").is_err());
        assert!(percent_decode("%E").is_err());
    }

    #[test]
    fn validators_match_contract_regexes() {
        assert!(valid_device_id("conformance-probe-01"));
        assert!(valid_device_id("a"));
        assert!(!valid_device_id(""));
        assert!(!valid_device_id("../escape"));
        assert!(!valid_device_id("-lead"));
        assert!(valid_device_id(&"a".repeat(64)));
        assert!(!valid_device_id(&"a".repeat(65)));
        assert!(valid_capability("cmsis-dap"));
        assert!(!valid_capability("BAD"));
        assert!(!valid_capability("1uart"));
        assert!(!valid_capability(""));
        assert!(valid_name("Conformance probe"));
        assert!(!valid_name("   "));
        assert!(valid_name(&"字".repeat(64))); // 每个汉字 1 个 UTF-16 单元
        assert!(!valid_name(&"字".repeat(65)));
    }

    #[test]
    fn routes_match_reference_regexes() {
        assert!(matches!(route_of("/"), Route::Static(0)));
        assert!(matches!(route_of("/app.js"), Route::Static(1)));
        assert!(matches!(route_of("/styles.css"), Route::Static(2)));
        assert!(matches!(route_of("/api/v1/health"), Route::Health));
        assert!(matches!(route_of("/api/v1/devices"), Route::Devices));
        assert!(matches!(route_of("/api/v1/devices/x"), Route::Device("x")));
        assert!(matches!(
            route_of("/api/v1/devices/x/heartbeat"),
            Route::Heartbeat("x")
        ));
        assert!(matches!(
            route_of("/api/v1/devices/x/sessions"),
            Route::DeviceSessions("x")
        ));
        assert!(matches!(
            route_of("/api/v1/sessions/s"),
            Route::Session("s")
        ));
        assert!(matches!(
            route_of("/api/v1/sessions/s/exchange"),
            Route::SessionExchange("s")
        ));
        assert!(matches!(route_of("/api/v1/devices/"), Route::Unknown)); // [^/]+ 至少 1 字符
        assert!(matches!(route_of("/api/v1/devices/a/b/c"), Route::Unknown));
        assert!(matches!(route_of("/api/v1/nope"), Route::Unknown));
        assert!(matches!(route_of("/VERSION"), Route::Unknown));
        // 段仍保持百分号编码，与 Node 在 pathname 上匹配一致。
        assert!(matches!(
            route_of("/api/v1/devices/%E0%A4%A/heartbeat"),
            Route::Heartbeat("%E0%A4%A")
        ));
    }

    #[test]
    fn session_ids_are_unique_and_shaped() {
        let ids: Vec<String> = (0..1000).map(|_| random_uuid_v4()).collect();
        for id in &ids {
            assert_eq!(id.len(), 36);
            assert_eq!(id.chars().nth(14), Some('4'));
        }
        let mut sorted = ids.clone();
        sorted.sort();
        sorted.dedup();
        assert_eq!(sorted.len(), 1000);
    }

    #[test]
    fn validate_device_rejects_vectors() {
        let cases: Vec<(&[u8], &str)> = vec![
            (
                br#"{"id":"../escape","name":"Bad","capabilities":[]}"#,
                "invalid_device_id",
            ),
            (
                br#"{"id":"","name":"Bad","capabilities":[]}"#,
                "invalid_device_id",
            ),
            (
                br#"{"id":"bad-cap","name":"Bad","capabilities":["BAD"]}"#,
                "invalid_capabilities",
            ),
            (
                br#"{"id":"dup-cap","name":"Bad","capabilities":["uart","uart"]}"#,
                "duplicate_capability",
            ),
            (
                br#"{"id":"empty-name","name":"   ","capabilities":[]}"#,
                "invalid_device_name",
            ),
            (br#"[1,2,3]"#, "invalid_device"),
            (br#"null"#, "invalid_device"),
        ];
        for (raw, code) in cases {
            let v = json::parse(raw).unwrap();
            let err = validate_device(&v).unwrap_err();
            assert_eq!(err.code, code, "payload {raw:?}");
        }
        let ok = json::parse(br#"{"id":"p1","name":"P","capabilities":["uart"]}"#).unwrap();
        assert!(validate_device(&ok).is_ok());
    }

    /// 端到端冒烟：真实套接字走一遍 健康检查 + 安全头 + 421 + keep-alive。
    #[test]
    fn smoke_over_real_socket() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let root = find_repo_root().expect("run tests from within the repository");
        let srv = Arc::new(Server::new("9.9.9-test".to_string(), port, root));
        let srv2 = Arc::clone(&srv);
        let t = std::thread::spawn(move || serve(listener, srv2));

        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        // 同一连接连发两个请求：keep-alive 必须可用；坏 Host 必须 421。
        let req = format!(
            "GET /api/v1/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n\
             GET /api/v1/health HTTP/1.1\r\nHost: 10.0.0.5:9999\r\nConnection: close\r\n\r\n"
        );
        s.write_all(req.as_bytes()).unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).unwrap();
        assert_eq!(out.matches("HTTP/1.1 200 OK").count(), 1);
        assert_eq!(out.matches("HTTP/1.1 421").count(), 1);
        assert!(out.contains("X-Content-Type-Options: nosniff"));
        assert!(out.contains("Referrer-Policy: no-referrer"));
        assert!(out.contains("default-src 'self'"));
        assert!(out.contains("\"state\":\"prototype\""));
        assert!(out.contains("\"version\":\"9.9.9-test\""));
        assert!(out.contains("invalid_host"));

        SHUTDOWN.store(true, Ordering::Relaxed);
        t.join().unwrap();
        SHUTDOWN.store(false, Ordering::Relaxed);
    }
}
