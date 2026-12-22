//! TetherBench 本地 Gateway 的 Rust 实验实现（ADR 0001 运行时选型等价性实验）。
//! 行为真源：contracts/gateway-conformance.md；对照参考实现 apps/gateway/server.ts。
//! 仅依赖 std：手写最小 HTTP/1.1 + JSON（json.rs）。仅监听 127.0.0.1。

use std::cell::Cell;
use std::collections::HashMap;
use std::hash::BuildHasher;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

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
const MAX_CONNECTIONS: usize = 128;
const MAX_ACTIVE_REQUESTS: usize = 64;
const HEADER_TIMEOUT: Duration = Duration::from_secs(10);
const BODY_TIMEOUT: Duration = Duration::from_secs(10);
const IO_TIMEOUT: Duration = Duration::from_secs(30);
/// 错误响应写完后排空余下请求字节的时限。刻意远短于 IO_TIMEOUT：431/400 已经送达，
/// 排空只为避免 close 触发 RST，没必要为一个不再发数据的客户端占用线程 30 秒。
const DRAIN_TIMEOUT: Duration = Duration::from_secs(2);
/// 请求体排空期限已耗尽后，发送 Connection: close 响应时再短暂消费已到达的字节，
/// 降低关闭时因残留接收数据触发 RST 的机会，同时不把整个连接再延长 2 秒。
const CLOSE_DRAIN_GRACE: Duration = Duration::from_millis(100);
const DEFAULT_PORT: u16 = 4174;
const CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
const JSON_CT: &str = "application/json; charset=utf-8";

/// (挂载路径, 相对仓库根的文件, Content-Type)。文件始终从磁盘读取（no-store）。
/// 顺序与参考实现 apps/gateway/server.ts 的 STATIC_FILES 逐条对齐。
///
/// 控制台已迁移到 TypeScript：HTML 与 CSS 仍是源码（apps/console/），而 .js 是
/// `npm run build:web` 的构建产物（build/console/）。从产物目录读取源码里已不存在的
/// app.js 只会得到 500。产物目录不入库，运行时读取。
const STATIC_FILES: [(&str, &str, &str); 6] = [
    ("/", "apps/console/index.html", "text/html; charset=utf-8"),
    (
        "/app.js",
        "build/console/app.js",
        "text/javascript; charset=utf-8",
    ),
    (
        "/wireless.js",
        "build/console/wireless.js",
        "text/javascript; charset=utf-8",
    ),
    (
        "/control-model.js",
        "build/console/control-model.js",
        "text/javascript; charset=utf-8",
    ),
    (
        "/chain-dashboard.js",
        "build/console/chain-dashboard.js",
        "text/javascript; charset=utf-8",
    ),
    (
        "/styles.css",
        "apps/console/styles.css",
        "text/css; charset=utf-8",
    ),
];

static SHUTDOWN: AtomicBool = AtomicBool::new(false);
/// 活跃连接数。优雅关闭（不变式 8）要"等待在途请求完成"，就必须知道还有多少在途；
/// 定长 sleep 只是猜测，既可能过早切断在途请求，也可能白等。
static ACTIVE_CONNECTIONS: AtomicUsize = AtomicUsize::new(0);
static ACTIVE_REQUESTS: AtomicUsize = AtomicUsize::new(0);
/// 关闭宽限期上限：在途请求必须在此期间内收尾，否则强制退出。
const SHUTDOWN_GRACE: Duration = Duration::from_secs(5);
/// 唤醒 accept 的轮询间隔。accept 本身是阻塞的（空闲 0% CPU），这里只是唤醒线程
/// 的休眠粒度，与旧实现"每 1ms 轮询一次 accept"是两回事。
const WAKE_POLL: Duration = Duration::from_millis(100);

fn reserve_slot(counter: &AtomicUsize, limit: usize) -> bool {
    let mut current = counter.load(Ordering::Relaxed);
    loop {
        if current >= limit {
            return false;
        }
        match counter.compare_exchange_weak(
            current,
            current + 1,
            Ordering::AcqRel,
            Ordering::Relaxed,
        ) {
            Ok(_) => return true,
            Err(actual) => current = actual,
        }
    }
}

struct SlotGuard<'a>(&'a AtomicUsize);

impl Drop for SlotGuard<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

fn acquire_slot(counter: &AtomicUsize, limit: usize) -> Option<SlotGuard<'_>> {
    reserve_slot(counter, limit).then(|| SlotGuard(counter))
}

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
        417 => "Expectation Failed",
        429 => "Too Many Requests",
        431 => "Request Header Fields Too Large",
        500 => "Internal Server Error",
        501 => "Not Implemented",
        _ => "Unknown",
    }
}

/// head_only 为真时只发头、不发体（Content-Length 仍照发，与 Go 一致；Node 省略该头，
/// 契约允许两者）。HEAD 发体是帧错乱缺陷：客户端不会为 HEAD 读体。
fn render(resp: &Response, keep_alive: bool, head_only: bool) -> Vec<u8> {
    let mut out = Vec::with_capacity(320 + resp.body.len());
    let _ = write!(out, "HTTP/1.1 {} {}\r\n", resp.status, reason(resp.status));
    let _ = write!(out, "Date: {}\r\n", http_date(now_ms() / 1000));
    out.extend_from_slice(b"X-Content-Type-Options: nosniff\r\n");
    out.extend_from_slice(b"Referrer-Policy: no-referrer\r\n");
    let _ = write!(out, "Content-Security-Policy: {}\r\n", CSP);
    out.extend_from_slice(b"Cache-Control: no-store\r\n");
    out.extend_from_slice(b"Cross-Origin-Resource-Policy: same-origin\r\n");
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
    if !head_only {
        out.extend_from_slice(&resp.body);
    }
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
    /// GET /api/v1/sessions/{id} must echo the creation instant (mock-gateway-api.md
    /// §会话生命周期), so the session owns it rather than recomputing on read.
    created_at_ms: u64,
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
    // 必须同时看编码形式 "%2e"（ASCII 大小写不敏感）：只看字面 '.' 会让
    // "/api/v1/%2e%2e/devices" 逃过归一化，与参考实现（new URL() 会把 %2e
    // 当点段处理）分歧。
    if !path.contains('.') && !path.to_ascii_lowercase().contains("%2e") {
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
        Route::Session(_) => &["GET", "DELETE"],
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
    /// 解析时即校验，故此处无需再报错（非法值在 read_head 阶段已按 400 拒绝）。
    content_length: Option<u64>,
    has_transfer_encoding: bool,
}

impl RequestHead {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    }

    /// 同名头按收到顺序以 ", " 拼接。只取首个是安全缺陷：把恶意值放在第二个头
    /// 即可绕过整道 Origin 白名单（CSRF 防线）。拼接串必然不在允许集合，故 fail-closed。
    fn joined_header(&self, name: &str) -> Option<String> {
        let values: Vec<&str> = self
            .headers
            .iter()
            .filter(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
            .collect();
        if values.is_empty() {
            None
        } else {
            Some(values.join(", "))
        }
    }

    fn wants_keepalive(&self) -> bool {
        let has = |token: &str| {
            self.headers
                .iter()
                .filter(|(name, _)| name == "connection")
                .any(|(_, value)| {
                    value
                        .split(',')
                        .any(|option| option.trim().eq_ignore_ascii_case(token))
                })
        };
        if has("close") {
            return false;
        }
        if self.version == "HTTP/1.1" {
            true
        } else {
            has("keep-alive")
        }
    }
}

/// read_head 的失败分类，决定关闭连接前发什么。
/// 三者都不能返回零字节：客户端无法区分"服务拒绝"与"服务崩溃"（不变式 6）。
#[derive(Debug)]
enum HeadError {
    /// 头部字段累计超过 MAX_HEADER_BYTES → 431
    TooLarge,
    /// 畸形请求行/头部、重复或缺失 Host、非法或冲突的 Content-Length → 400
    Malformed,
    /// I/O 错误（读超时、对端重置）→ 静默关闭，此时已无法送达响应
    Io,
}

/// 传输层纯文本错误：无 JSON 信封、无安全响应头，连接随即关闭。
/// 与 Node llhttp / Go net/http 的传输层拒绝形态一致（契约允许纯文本 400/431）。
fn plain_error(status: u16) -> Vec<u8> {
    format!(
        "HTTP/1.1 {} {}\r\nConnection: close\r\n\r\n",
        status,
        reason(status)
    )
    .into_bytes()
}

/// 一行（CRLF 已剥离）的读取结果。区分"超限"与"畸形"，二者对应不同状态码。
enum Line {
    /// 干净 EOF（keep-alive 空闲关闭）
    Eof,
    Text(String),
}

/// 读取一行，限制累计头部大小。
/// 返回 Err(HeadError) 时调用方必须在关连接前发出对应状态码——绝不返回零字节。
fn read_line_capped<R: BufRead>(
    mut r: &mut R,
    total: &mut usize,
) -> Result<Option<Line>, HeadError> {
    let mut raw: Vec<u8> = Vec::with_capacity(128);
    let budget = MAX_HEADER_BYTES.saturating_sub(*total) + 1;
    let n = match (&mut r).take(budget as u64).read_until(b'\n', &mut raw) {
        Ok(n) => n,
        Err(_) => return Err(HeadError::Io),
    };
    if n == 0 {
        return Ok(Some(Line::Eof));
    }
    *total += n;
    // 超出预算且没读到换行：头部字段过大 → 431（Node llhttp、Go 同）。
    if n > budget || raw.last() != Some(&b'\n') {
        return Err(HeadError::TooLarge);
    }
    while raw.last() == Some(&b'\n') || raw.last() == Some(&b'\r') {
        raw.pop();
    }
    // 与 Node 对 request.url 的 latin1 处理不同：非法 UTF-8 字节替换为 U+FFFD，
    // 结果是路由不匹配 -> 404，不会崩溃。
    Ok(Some(Line::Text(String::from_utf8_lossy(&raw).into_owned())))
}

fn valid_header_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&byte))
}

fn trim_http_ows(value: &str) -> &str {
    value.trim_matches(|character| character == ' ' || character == '\t')
}

fn parse_content_length(value: &str) -> Result<u64, HeadError> {
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(HeadError::Malformed);
    }
    value.parse::<u64>().map_err(|_| HeadError::Malformed)
}

/// 读取并校验请求头。所有传输层失败都在此归类，由 handle_connection 决定回什么，
/// 使"畸形输入 → 零字节"这一类缺陷无法再出现（不变式 6）。
fn read_head<R: BufRead>(r: &mut R) -> Result<Option<RequestHead>, HeadError> {
    let mut total = 0usize;
    let request_line;
    loop {
        match read_line_capped(r, &mut total)? {
            Some(Line::Eof) => return Ok(None), // keep-alive 空闲关闭
            Some(Line::Text(line)) if line.is_empty() => continue, // 忽略前导空行（RFC 9112）
            Some(Line::Text(line)) => {
                request_line = line;
                break;
            }
            None => return Ok(None),
        }
    }
    let parts: Vec<&str> = request_line.split(' ').collect();
    if parts.len() != 3 || parts.iter().any(|p| p.is_empty()) {
        return Err(HeadError::Malformed);
    }
    if parts[2] != "HTTP/1.1" && parts[2] != "HTTP/1.0" {
        return Err(HeadError::Malformed);
    }
    let target = parts[1];
    if !target.starts_with('/') {
        return Err(HeadError::Malformed);
    }
    let path = match target.find(['?', '#']) {
        Some(i) => &target[..i],
        None => target,
    };
    let mut headers = Vec::new();
    loop {
        match read_line_capped(r, &mut total)? {
            None => return Ok(None),
            Some(Line::Eof) => return Err(HeadError::Malformed), // 头部被截断
            Some(Line::Text(line)) if line.is_empty() => break,
            Some(Line::Text(line)) => {
                // obs-fold（以空格/制表符续行）：RFC 9112 已废弃，且各实现处置不一
                // （Node 400、Go 接受）。此处拒绝并 400，绝不静默丢字节导致帧错位。
                if line.starts_with(' ') || line.starts_with('\t') {
                    return Err(HeadError::Malformed);
                }
                let (name, value) = match line.split_once(':') {
                    Some(pair) => pair,
                    None => return Err(HeadError::Malformed), // 无冒号头 → 400，非零字节
                };
                if !valid_header_name(name) {
                    return Err(HeadError::Malformed);
                }
                headers.push((name.to_ascii_lowercase(), trim_http_ows(value).to_string()));
            }
        }
    }

    // Host 校验（RFC 9112 §3.2 的 MUST）：HTTP/1.1 必须恰好一个 Host。
    // 缺失或重复一律 400——取"第一个 Host"放行会让 Host 白名单（DNS-rebinding
    // 防线）被第二个头绕过。421 仅保留给"Host 存在但不在允许集合"。
    let host_count = headers.iter().filter(|(k, _)| k == "host").count();
    if parts[2] == "HTTP/1.1" && host_count != 1 {
        return Err(HeadError::Malformed);
    }
    if parts[2] == "HTTP/1.0" && host_count > 1 {
        return Err(HeadError::Malformed);
    }

    // Content-Length 校验（RFC 9112 §6.3）：重复且值不同 → 400；重复且相同 → 去重。
    // 这一步必须在分帧之前完成，否则冲突的 CL 就是请求走私向量。
    let cl_values: Vec<&str> = headers
        .iter()
        .filter(|(k, _)| k == "content-length")
        .map(|(_, v)| v.as_str())
        .collect();
    let content_length = match cl_values.len() {
        0 => None,
        _ => {
            let first = parse_content_length(cl_values[0])?;
            if cl_values.iter().skip(1).any(|value| *value != cl_values[0]) {
                return Err(HeadError::Malformed);
            }
            Some(first)
        }
    };
    let has_transfer_encoding = headers.iter().any(|(k, _)| k == "transfer-encoding");

    Ok(Some(RequestHead {
        method: parts[0].to_string(),
        // 点段在解析时归一化，使路由与静态文件匹配看到与参考实现相同的路径。
        path: normalize_path(path),
        version: parts[2].to_string(),
        headers,
        content_length,
        has_transfer_encoding,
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
        headers: Vec::new(),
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
    Ok(json_response(200, public_device(&id, d)))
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
            created_at_ms: now,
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

/// GET /api/v1/sessions/{id}（契约 mock-gateway-api.md §会话生命周期）：控制台
/// app.ts 每次加载都调它恢复上次会话，且只容忍 404（其余状态直接抛出）。缺这条
/// 路由会让控制台在本实现上恢复会话即崩，而既有一致性套件从不调用它，故这个缺口
/// 能穿过所有门禁——现已补上用例（见 test/conformance.test.mjs）。
fn get_session(srv: &Server, raw_id: &str) -> Res<Response> {
    let sid = decode_id(raw_id)?;
    let st = srv.state.lock().unwrap_or_else(|e| e.into_inner());
    let s = st.sessions.get(&sid).ok_or(HttpError::new(
        404,
        "session_not_found",
        "Session is not active.",
    ))?;
    Ok(json_response(
        200,
        format!(
            "{{\"id\":{},\"deviceId\":{},\"createdAt\":{}}}",
            json::q(&sid),
            json::q(&s.device_id),
            json::q(&iso_string(s.created_at_ms))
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
/// Host/Origin 边界检查。必须在体积检查与读体**之前**执行：来自不允许的
/// Origin/Host 的请求，连它的请求体大小都不该被检视（纵深防御，且不为注定
/// 被拒的跨源请求做任何体处理）。返回 Some 表示应直接以该响应结束。
fn boundary_check(srv: &Server, req: &RequestHead) -> Option<Response> {
    // read_head 已保证 HTTP/1.1 恰好一个 Host；HTTP/1.0 可无 Host。
    // 缺失或不在允许集合 → 421（400 已在传输层处理）。
    let host = match req.header("host") {
        Some(h) if srv.host_allowed(h) => h,
        _ => {
            return Some(error_response(&HttpError::new(
                421,
                "invalid_host",
                "Use the loopback Gateway address.",
            )))
        }
    };
    // 拼接所有同名 Origin 再判定：只查第一个会让恶意值藏在第二个头里绕过防线。
    if let Some(origin) = req.joined_header("origin") {
        if origin != format!("http://{host}") {
            return Some(error_response(&HttpError::new(
                403,
                "origin_not_allowed",
                "Cross-origin requests are not allowed.",
            )));
        }
    }
    // Sec-Fetch-Site 检查：浏览器发跨站/同站请求时可能不带 Origin，
    // 只查 Origin 会让这类请求长驱直入（实测 DELETE 能一路走到资源查询）。
    // same-origin 与 none 放行，与参考实现 server.ts 逐条对齐。
    if matches!(
        req.header("sec-fetch-site"),
        Some("cross-site") | Some("same-site")
    ) {
        return Some(error_response(&HttpError::new(
            403,
            "origin_not_allowed",
            "Cross-origin requests are not allowed.",
        )));
    }
    None
}

fn expectation_check(req: &RequestHead) -> Option<Response> {
    let values: Vec<&str> = req
        .headers
        .iter()
        .filter(|(name, _)| name == "expect")
        .map(|(_, value)| value.as_str())
        .collect();
    if values.is_empty() {
        return None;
    }

    let single_continue_with_body = values.len() == 1
        && !values[0].contains(',')
        && values[0].eq_ignore_ascii_case("100-continue")
        && req.content_length.is_some_and(|length| length > 0);
    if single_continue_with_body {
        None
    } else {
        Some(error_response(&HttpError::new(
            417,
            "expectation_not_supported",
            "Expect requests are not supported.",
        )))
    }
}

fn content_encoding_check(req: &RequestHead) -> Option<Response> {
    // Content-Encoding 检查：压缩体不解析，只接受单个 identity。
    // header() 只返回首个值，会把 `identity, identity` 误判为合法；参考实现读到的是
    // 逗号折叠串并对整串做大小写敏感的精确比对，故这里同样拼接整串比较。
    if let Some(encoding) = req.joined_header("content-encoding") {
        if encoding != "identity" {
            return Some(error_response(&HttpError::new(
                415,
                "unsupported_content_encoding",
                "Compressed request bodies are not supported.",
            )));
        }
    }
    None
}

/// 契约"无请求体"端点（contracts/gateway-http.md §输入与资源限制、不变式 1）：
/// GET/HEAD/DELETE 一律无体；POST 中只有心跳与设备会话创建无体。与参考实现
/// apps/gateway/server.ts 的 emptyBody 调用点一一对应——它对 DELETE 是统一在路由前
/// 拒绝的，故这里同样按方法判定，而不是逐条路由各写一遍。
fn bodyless(req: &RequestHead) -> bool {
    match req.method.as_str() {
        "GET" | "HEAD" | "DELETE" => true,
        "POST" => matches!(
            route_of(&req.path),
            Route::Heartbeat(_) | Route::DeviceSessions(_)
        ),
        _ => false,
    }
}

fn dispatch(srv: &Server, req: &RequestHead, body: &[u8]) -> Response {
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
        (Route::Session(id), "GET") => Some(get_session(srv, id)),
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

struct DeadlineStream<'a> {
    stream: &'a TcpStream,
    deadline: Cell<Instant>,
}

impl<'a> DeadlineStream<'a> {
    fn new(stream: &'a TcpStream) -> Self {
        Self {
            stream,
            deadline: Cell::new(Instant::now() + IO_TIMEOUT),
        }
    }

    fn set_deadline(&self, deadline: Instant) {
        self.deadline.set(deadline);
    }
}

impl Read for DeadlineStream<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let remaining = self
            .deadline
            .get()
            .saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(io::ErrorKind::TimedOut.into());
        }
        self.stream.set_read_timeout(Some(remaining))?;
        (&*self.stream).read(buf).map_err(|error| {
            // Unix reports an expired SO_RCVTIMEO as WouldBlock while Windows
            // reports TimedOut; DeadlineStream exposes one deadline contract.
            if error.kind() == io::ErrorKind::WouldBlock {
                io::ErrorKind::TimedOut.into()
            } else {
                error
            }
        })
    }
}

/// 发出错误响应后半关闭写端，而不是直接 close。
///
/// 客户端在超大头部/请求行时可能还在灌数据：若服务端 close 时接收缓冲仍有未读字节，
/// Windows/Linux 都会发 RST，而 RST 会丢弃发送缓冲里已写入的那个 431/400 —— 客户端
/// 因此收到零字节，违反不变式 6。shutdown(Write) 只发 FIN：既停止写入，也让内核把
/// 已排队的响应送达对端。随后仍需读空残留字节（有界），避免对端写入触发 RST。
fn shutdown_write(
    reader: &mut BufReader<DeadlineStream<'_>>,
    writer: &mut TcpStream,
    deadline: Instant,
) {
    let _ = writer.shutdown(std::net::Shutdown::Write);
    // 必须排到 EOF，不能设字节上限。RST 的触发条件是 close 时接收缓冲**有任何**未读
    // 字节——部分排空（如只读 256 KiB）对一个 2 MiB 灌入毫无帮助：剩余字节仍在缓冲里，
    // close 照样触发 RST，照样丢弃发送缓冲中已写入的 431，客户端照样收到零字节。
    // 这正是曾观察到的偶发失败根因（约 3/8 复现，取决于客户端写入与服务端排空的时序）。
    //
    // 内存有界：固定的 8 KiB 缓冲，边读边丢不累积。
    //
    // 时间必须单独收紧，不能沿用 IO_TIMEOUT（30s）。此时 431 已经写完并 flush，
    // 排空只是为了让 close 不触发 RST；一个收到 431 后既不继续发也不关闭的客户端
    // 得不到任何好处，却能把这个工作线程钉住 30s。DRAIN_TIMEOUT 取 2s：对真正在
    // 冲刷余下字节的客户端绰绰有余（本机回环，2 MiB 毫秒级即达），同时把线程占用
    // 上界从 30s 压到 2s。
    //
    // DeadlineStream 在每次底层 read 前设置剩余时限，因此慢速滴灌不能续期。
    reader.get_ref().set_deadline(deadline);
    let mut sink = [0u8; 8192];
    loop {
        match reader.read(&mut sink) {
            Ok(0) | Err(_) => break, // EOF 或排空超时/错误：停止排空
            Ok(_) if Instant::now() >= deadline => break,
            Ok(_) => {}
        }
    }
}

/// 排空已声明但不再需要的请求体（413 / 边界拒绝后），使 keep-alive 连接可复用。
///
/// 必须有**总时限**。DeadlineStream 会把该期限传给每次底层 read，避免慢速滴灌客户端
/// 在每次 read 超时前送出一个字节而续期，而
/// `Content-Length` 解析无上界（`parse::<u64>`），于是声明 `Content-Length: 1GB`
/// 再配合滴灌能把这个工作线程钉到永远——这是资源耗尽 DoS，违反 AGENTS.md
/// 对 timeout 与资源占用须有界的要求。deadline 到点仍未排空即返回 Err，
/// 调用方关闭连接；错误响应可以已送达，也可以在标记 `Connection: close` 后发送。
/// 诚实客户端在回环上排空一个略超 16 KiB 的体是毫秒级，DRAIN_TIMEOUT 绰绰有余。
fn discard(
    reader: &mut BufReader<DeadlineStream<'_>>,
    mut remaining: u64,
    deadline: Instant,
) -> io::Result<()> {
    let mut buf = [0u8; 8192];
    reader.get_ref().set_deadline(deadline);
    while remaining > 0 {
        if Instant::now() >= deadline {
            return Err(io::ErrorKind::TimedOut.into());
        }
        let want = remaining.min(buf.len() as u64) as usize;
        let got = reader.read(&mut buf[..want])?;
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
    let mut reader = BufReader::new(DeadlineStream::new(&stream));

    loop {
        if SHUTDOWN.load(Ordering::Relaxed) {
            break;
        }
        reader
            .get_ref()
            .set_deadline(Instant::now() + HEADER_TIMEOUT);
        let head = match read_head(&mut reader) {
            Ok(Some(h)) => h,
            Ok(None) => break, // 干净 EOF：对端关闭 keep-alive
            // 传输层失败必须回状态码，绝不能零字节关连接（不变式 6）。
            // Io（超时/重置）时已无法送达响应，只能关闭。
            Err(HeadError::TooLarge) => {
                let _ = writer.write_all(&plain_error(431));
                shutdown_write(&mut reader, &mut writer, Instant::now() + DRAIN_TIMEOUT);
                break;
            }
            Err(HeadError::Malformed) => {
                let _ = writer.write_all(&plain_error(400));
                shutdown_write(&mut reader, &mut writer, Instant::now() + DRAIN_TIMEOUT);
                break;
            }
            Err(HeadError::Io) => break,
        };

        let Some(_request_guard) = acquire_slot(&ACTIVE_REQUESTS, MAX_ACTIVE_REQUESTS) else {
            let response = error_response(&HttpError::new(
                429,
                "request_limit",
                "Gateway supports at most 64 active HTTP requests.",
            ));
            if writer
                .write_all(&render(&response, false, head.method == "HEAD"))
                .is_err()
            {
                break;
            }
            let deadline = Instant::now() + DRAIN_TIMEOUT;
            if let Some(length) = head.content_length.filter(|_| !head.has_transfer_encoding) {
                let _ = discard(&mut reader, length, deadline);
            }
            shutdown_write(&mut reader, &mut writer, deadline);
            break;
        };

        let mut keep_alive = head.wants_keepalive();
        let mut discard_after: u64 = 0;
        let mut discard_before_response = false;
        let head_only = head.method == "HEAD";

        // 直接拒绝策略把 CL+TE 当作传输帧错误，优先于 Expect 与 Content-Encoding。
        // 关闭连接，避免未读的 Transfer-Encoding 字节被重新解释为下一条请求。
        if head.content_length.is_some() && head.has_transfer_encoding {
            let bytes = render(
                &json_response(
                    400,
                    error_body(
                        "bad_request",
                        "Content-Length and Transfer-Encoding must not both be present.",
                    ),
                ),
                false,
                head_only,
            );
            if writer.write_all(&bytes).is_err() {
                break;
            }
            shutdown_write(&mut reader, &mut writer, Instant::now() + DRAIN_TIMEOUT);
            break;
        }

        // 1) Host/Origin 边界检查先于一切体处理。
        //    边界失败后仍须排空已声明的请求体，否则残留字节污染下一个响应。
        if let Some(resp) = boundary_check(&srv, &head) {
            if head.content_length.is_none() && !head.has_transfer_encoding {
                // 无体，keep-alive 可继续
            } else if head.has_transfer_encoding {
                // chunked 体无法预知长度：边界失败即关连接，不冒帧错位风险
                keep_alive = false;
            } else {
                discard_after = head.content_length.unwrap_or(0);
            }
            let bytes = render(&resp, keep_alive, head_only);
            if writer.write_all(&bytes).is_err() {
                break;
            }
            if discard_after > 0 {
                let deadline = Instant::now() + DRAIN_TIMEOUT;
                if discard(&mut reader, discard_after, deadline).is_err() {
                    shutdown_write(&mut reader, &mut writer, deadline);
                    break;
                }
            }
            if !keep_alive {
                shutdown_write(&mut reader, &mut writer, Instant::now() + DRAIN_TIMEOUT);
                break;
            }
            continue;
        }

        // 2) CL 与 TE 并存 → 400 fail-closed。绝不能按 CL 分帧而把 TE 的字节留在流里，
        //    那是请求走私向量（契约"请求帧与畸形输入"）。
        let resp = if let Some(response) = expectation_check(&head) {
            keep_alive = false;
            response
        } else if let Some(response) = content_encoding_check(&head) {
            keep_alive = false;
            response
        } else if let Some(cl) = head.content_length.filter(|cl| *cl > MAX_BODY_BYTES) {
            // 契约"超限体的处理"：16 KiB 上限适用于**所有**端点，包括忽略请求体的那些
            // （heartbeat、DELETE、sessions 创建）与 404/405。体积检查先于空体校验与路由，
            // 因而超限体一律 413。
            // 契约不变式 2：不缓冲整个请求体。先在 DRAIN_TIMEOUT 内排空，确定连接
            // 能否复用后再发 413；慢速滴灌客户端无法续期这段等待，到期便带 close
            // 头返回错误。内存恒为 8 KiB 缓冲。
            discard_after = cl;
            discard_before_response = true;
            error_response(&HttpError::new(
                413,
                "body_too_large",
                "Request body exceeds 16 KiB.",
            ))
        } else if bodyless(&head)
            && (head.content_length.unwrap_or(0) != 0 || head.has_transfer_encoding)
        {
            // 无体端点收到**未超限**的带体请求 → 400 unexpected_body，且在任何状态变更
            // 之前（超限体已在上面的 413 分支拦下）。响应后仍排空已声明的体，keep-alive
            // 才可复用（排空受 DRAIN_TIMEOUT 约束，慢速滴灌钉不住线程）。
            if head.has_transfer_encoding {
                // chunked 体边界不可预知：关连接，不冒帧错位风险。
                keep_alive = false;
            } else {
                discard_after = head.content_length.unwrap_or(0);
            }
            error_response(&HttpError::new(
                400,
                "unexpected_body",
                "This operation has no request body.",
            ))
        } else if let Some(cl) = head.content_length {
            // Expect: 100-continue：守规矩的客户端发出请求头后会**阻塞等待**
            // 100 Continue 才开始发体。不回这个中间响应，此类客户端会一直挂到
            // 超时——契约虽未强制，但忽略它等于对一类合法客户端不可用。
            // 100 不带安全响应头（它不是最终响应），且必须在读体之前 flush。
            if head
                .header("expect")
                .is_some_and(|v| v.eq_ignore_ascii_case("100-continue"))
            {
                if writer.write_all(b"HTTP/1.1 100 Continue\r\n\r\n").is_err() {
                    break;
                }
                let _ = writer.flush();
            }
            reader.get_ref().set_deadline(Instant::now() + BODY_TIMEOUT);
            let mut buf = vec![0u8; cl as usize];
            match reader.read_exact(&mut buf) {
                Ok(()) => dispatch(&srv, &head, &buf),
                Err(_) => break, // 客户端中止：直接关闭
            }
        } else if head.has_transfer_encoding {
            // 契约允许 chunked 请求体返回 501（本产品无任何客户端使用 chunked）。
            // 必须关连接：不解析 chunked 就无法确定体边界，keep-alive 复用会帧错位。
            keep_alive = false;
            error_response(&HttpError::new(
                501,
                "not_implemented",
                "Chunked transfer encoding is not supported.",
            ))
        } else {
            dispatch(&srv, &head, &[])
        };

        // 413 的 Connection 头取决于排空是否成功，因此先在 2 秒绝对期限内排空，
        // 再生成响应。成功后可安全复用连接；超时或截断时必须在写响应前标记关闭，
        // 否则客户端会收到 Connection: keep-alive，随后却遇到服务端关闭或 RST。
        let mut body_drain_failed = false;
        if discard_before_response {
            let deadline = Instant::now() + DRAIN_TIMEOUT;
            if discard(&mut reader, discard_after, deadline).is_err() {
                keep_alive = false;
                body_drain_failed = true;
            }
            discard_after = 0;
        }

        let bytes = render(&resp, keep_alive, head_only);
        if writer.write_all(&bytes).is_err() {
            break;
        }
        if body_drain_failed {
            // 初始排空期限已过，不能把它继续传给 shutdown_write：它会立即返回，
            // 无法消费期限边界刚到达的字节。响应已明确要求关闭，给收尾读取一个短、
            // 新的上界，让已排队的数据有机会被读完而不再增加完整的 2 秒等待。
            shutdown_write(&mut reader, &mut writer, Instant::now() + CLOSE_DRAIN_GRACE);
            break;
        }
        if discard_after > 0 {
            let deadline = Instant::now() + DRAIN_TIMEOUT;
            if discard(&mut reader, discard_after, deadline).is_err() {
                shutdown_write(&mut reader, &mut writer, deadline);
                break;
            }
        }
        if !keep_alive {
            shutdown_write(&mut reader, &mut writer, Instant::now() + DRAIN_TIMEOUT);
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
    // 阻塞 accept：空闲时线程在内核里休眠，CPU 占用 0%（与 Go/Node 一致）。
    // 旧实现用非阻塞 + 每 1ms 轮询，空闲 CPU 1–2.5%（ADR 0001 的 † 脚注），那是
    // 轮询缺陷而非语言成本。阻塞 accept 的唯一代价是关闭时需被唤醒——由下面的
    // 唤醒线程自连接完成，故不必退回轮询。
    let wake_port = listener.local_addr().map(|a| a.port()).unwrap_or(0);

    // 唤醒线程：轮询 SHUTDOWN，一旦置位就自连接，把阻塞在 accept 的主线程唤醒。
    // 100ms 粒度只做一次原子读，空闲 CPU 可忽略；关闭延迟 ≤100ms。
    //
    // connect 必须重试：主线程只在 accept 返回后才检查 SHUTDOWN，所以这一次自连接
    // 是它唯一的唤醒源。若单次 connect 失败（回环资源瞬时耗尽等）就放弃，主线程会
    // 永久阻塞在 accept，连 SHUTDOWN_GRACE 的有界等待都到不了。回环 connect 连续
    // 失败 5 次在实践中不可能，故这个上界足够。
    std::thread::spawn(move || {
        while !SHUTDOWN.load(Ordering::Relaxed) {
            std::thread::sleep(WAKE_POLL);
        }
        for _ in 0..5 {
            if TcpStream::connect(("127.0.0.1", wake_port)).is_ok() {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    });

    loop {
        match listener.accept() {
            Ok((stream, _peer)) => {
                // SHUTDOWN 置位后 accept 返回的这个连接就是唤醒用的自连接：丢弃即可，
                // 不派生工作线程。契约要求"停止接受新连接"，故此后到达的真实连接也
                // 一并拒绝（已接受的在途连接由下方 drain 收尾）。
                if SHUTDOWN.load(Ordering::Relaxed) {
                    break;
                }
                let Some(connection_guard) = acquire_slot(&ACTIVE_CONNECTIONS, MAX_CONNECTIONS)
                else {
                    drop(stream);
                    continue;
                };
                let srv = Arc::clone(&srv);
                let spawned = std::thread::Builder::new()
                    .name("tetherbench-http".to_string())
                    .spawn(move || {
                        // 兜底：任一 panic 都不得把截断/零字节响应留给客户端（不变式 6）。
                        // catch_unwind 让 panic 只终结这一个连接线程，accept 循环与其余
                        // 连接不受影响。计数必须在所有返回路径（含 panic 展开）上递减，
                        // 故用 Drop guard 而非手动减。
                        let _guard = connection_guard;
                        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                            handle_connection(stream, srv)
                        }));
                        if result.is_err() {
                            eprintln!("connection thread panicked; connection closed");
                        }
                    });
                if let Err(error) = spawned {
                    eprintln!("cannot spawn connection thread: {error}");
                }
            }
            // Windows：客户端在 accept 前中止挂起连接时返回 WSAECONNRESET，可恢复；
            // 其余 I/O 错误同样不终止 accept 循环，除非已进入关闭。
            Err(_) => {
                if SHUTDOWN.load(Ordering::Relaxed) {
                    break;
                }
                continue;
            }
        }
    }

    // 关闭监听 socket：此后新连接在 TCP 层被拒（ECONNREFUSED），与 Go 的
    // Shutdown / Node 的 close 行为一致。若不关闭而是继续 accept 后丢弃，客户端会
    // 看到"连接建立却零字节关闭"，比拒连更难诊断。
    drop(listener);

    // 优雅关闭（不变式 8）：等待在途连接收尾，有界。连接线程在请求之间检查 SHUTDOWN
    // 标志后退出；这里轮询 ACTIVE_CONNECTIONS 而非定长 sleep——sleep 既可能过早切断
    // 在途请求，也可能白等满时长。上限 SHUTDOWN_GRACE 防止慢速客户端拖住退出。
    let deadline = std::time::Instant::now() + SHUTDOWN_GRACE;
    while ACTIVE_CONNECTIONS.load(Ordering::SeqCst) > 0 && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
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

    /// 串行化所有启动 serve() 的测试：它们读写全局 SHUTDOWN / ACTIVE_CONNECTIONS，
    /// 并行时一个测试的 store(true) 会让另一个刚起的 accept 循环立刻退出。
    /// 中毒锁用 into_inner 恢复，避免前一个测试 panic 后连锁失败。
    static SERVE_TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn connection_close_token_in_any_field_disables_keepalive() {
        let head = RequestHead {
            method: "GET".into(),
            path: "/api/v1/health".into(),
            version: "HTTP/1.1".into(),
            headers: vec![
                ("connection".into(), "keep-alive".into()),
                ("connection".into(), "upgrade, CLOSE".into()),
            ],
            content_length: None,
            has_transfer_encoding: false,
        };

        assert!(!head.wants_keepalive());
    }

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
        assert!(matches!(route_of("/wireless.js"), Route::Static(2)));
        assert!(matches!(route_of("/control-model.js"), Route::Static(3)));
        assert!(matches!(route_of("/chain-dashboard.js"), Route::Static(4)));
        assert!(matches!(route_of("/styles.css"), Route::Static(5)));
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
    fn http_header_names_require_rfc_token_characters() {
        for name in [
            "",
            "Host ",
            " Host",
            "Host\t",
            "Bad Name",
            "Bad@Name",
            "Bad:Name",
            "Bad\u{7f}Name",
            "坏",
        ] {
            assert!(
                !valid_header_name(name),
                "header name {name:?} must be rejected"
            );
        }

        for name in ["Host", "content-length", "X-Trace_1", "!#$%&'*+-.^_`|~"] {
            assert!(
                valid_header_name(name),
                "header name {name:?} must be accepted"
            );
        }
    }

    #[test]
    fn rejects_whitespace_before_header_colon_over_real_socket() {
        // This direct connection handler checks SHUTDOWN while other socket tests toggle it.
        let _serial = SERVE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let root = find_repo_root().expect("run tests from within the repository");
        let srv = Arc::new(Server::new("9.9.9-test".to_string(), port, root));
        let client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (server_stream, _) = listener.accept().unwrap();
        let worker = std::thread::spawn(move || handle_connection(server_stream, srv));

        let mut client = client;
        client
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        client
            .write_all(
                format!(
                    "GET /api/v1/health HTTP/1.1\r\nHost : 127.0.0.1:{port}\r\n\
                     Connection: close\r\n\r\n"
                )
                .as_bytes(),
            )
            .unwrap();
        client.shutdown(std::net::Shutdown::Write).unwrap();

        let mut response = Vec::new();
        if let Err(error) = client.read_to_end(&mut response) {
            // Linux may report a reset after the peer has already delivered the
            // response bytes; the assertion below still rejects a zero-byte reply.
            assert_eq!(error.kind(), io::ErrorKind::ConnectionReset);
        }
        worker.join().unwrap();

        let response = String::from_utf8(response).unwrap();
        assert!(response.starts_with("HTTP/1.1 400 Bad Request"));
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
    fn slot_reservation_is_atomic_and_releases_capacity() {
        use std::sync::Barrier;

        let counter = Arc::new(AtomicUsize::new(0));
        let winners = Arc::new(AtomicUsize::new(0));
        let start = Arc::new(Barrier::new(65));
        let checked = Arc::new(Barrier::new(65));
        let release = Arc::new(Barrier::new(65));
        let mut threads = Vec::new();

        for _ in 0..64 {
            let counter = Arc::clone(&counter);
            let winners = Arc::clone(&winners);
            let start = Arc::clone(&start);
            let checked = Arc::clone(&checked);
            let release = Arc::clone(&release);
            threads.push(std::thread::spawn(move || {
                start.wait();
                let guard = acquire_slot(&counter, 8);
                if guard.is_some() {
                    winners.fetch_add(1, Ordering::Relaxed);
                }
                checked.wait();
                release.wait();
                drop(guard);
            }));
        }

        start.wait();
        checked.wait();
        let winners_at_capacity = winners.load(Ordering::Relaxed);
        let active_at_capacity = counter.load(Ordering::Acquire);
        release.wait();
        for thread in threads {
            thread.join().unwrap();
        }
        assert_eq!(winners_at_capacity, 8);
        assert_eq!(active_at_capacity, 8);
        assert_eq!(counter.load(Ordering::Acquire), 0);
    }

    #[test]
    fn read_deadline_cannot_be_extended_by_slow_drip() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let client = std::thread::spawn(move || {
            let mut stream = TcpStream::connect(address).unwrap();
            for byte in *b"abc" {
                std::thread::sleep(Duration::from_millis(40));
                if stream.write_all(&[byte]).is_err() {
                    break;
                }
            }
        });
        let (server, _) = listener.accept().unwrap();
        let started = Instant::now();
        {
            let mut reader = DeadlineStream::new(&server);
            reader.set_deadline(started + Duration::from_millis(110));
            let mut body = [0u8; 4];
            let error = reader.read_exact(&mut body).unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::TimedOut);
            assert!(started.elapsed() < Duration::from_millis(250));
        }
        drop(server);
        client.join().unwrap();
    }

    #[test]
    fn oversized_body_drain_timeout_sends_close_response() {
        let _serial = SERVE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let root = find_repo_root().expect("run tests from within the repository");
        let srv = Arc::new(Server::new("9.9.9-test".to_string(), port, root));
        let (client, server_stream) = {
            let address = listener.local_addr().unwrap();
            let client = TcpStream::connect(address).unwrap();
            let (server_stream, _) = listener.accept().unwrap();
            (client, server_stream)
        };
        let worker = std::thread::spawn(move || handle_connection(server_stream, srv));

        let mut client = client;
        client
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        client
            .write_all(
                format!(
                    "POST /api/v1/devices HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\
                     Content-Type: application/json\r\nContent-Length: {}\r\n\r\nx",
                    MAX_BODY_BYTES + 1
                )
                .as_bytes(),
            )
            .unwrap();

        let mut response = Vec::new();
        client.read_to_end(&mut response).unwrap();
        worker.join().unwrap();

        let response = String::from_utf8(response).unwrap();
        let (headers, body) = response.split_once("\r\n\r\n").unwrap();
        assert!(headers.starts_with("HTTP/1.1 413 Payload Too Large"));
        assert!(headers.lines().any(|line| line == "Connection: close"));
        assert!(body.contains("\"code\":\"body_too_large\""));
    }

    #[test]
    fn oversized_body_drain_keeps_connection_reusable() {
        let _serial = SERVE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let root = find_repo_root().expect("run tests from within the repository");
        let srv = Arc::new(Server::new("9.9.9-test".to_string(), port, root));
        let address = listener.local_addr().unwrap();
        let mut client = TcpStream::connect(address).unwrap();
        let (server_stream, _) = listener.accept().unwrap();
        let worker = std::thread::spawn(move || handle_connection(server_stream, srv));

        client
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut request = format!(
            "POST /api/v1/devices HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\
             Content-Type: application/json\r\nContent-Length: {}\r\n\r\n",
            MAX_BODY_BYTES + 1
        )
        .into_bytes();
        request.resize(request.len() + MAX_BODY_BYTES as usize + 1, b'x');
        request.extend_from_slice(
            format!(
                "GET /api/v1/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
            )
            .as_bytes(),
        );
        client.write_all(&request).unwrap();

        let mut response = Vec::new();
        client.read_to_end(&mut response).unwrap();
        worker.join().unwrap();

        let response = String::from_utf8(response).unwrap();
        let first_status = response.find("HTTP/1.1 413 Payload Too Large").unwrap();
        let second_status = response.find("HTTP/1.1 200 OK").unwrap();
        assert!(first_status < second_status);
        assert!(response[..second_status].contains("Connection: keep-alive"));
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
        // serve() 读写全局 SHUTDOWN；两个套接字测试并行会互相污染（一个的 serve 在
        // 另一个 store(true) 后立即退出，连接还没建立）。用这把锁把涉及 serve 的测试
        // 串行化——cargo test 默认多线程，`--test-threads=1` 只是掩盖了竞态而非消除它。
        let _serial = SERVE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let root = find_repo_root().expect("run tests from within the repository");
        let srv = Arc::new(Server::new("9.9.9-test".to_string(), port, root));
        let srv2 = Arc::clone(&srv);
        let t = std::thread::spawn(move || serve(listener, srv2));

        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        // 同一连接连发三个请求：普通响应、静态资源与错误响应都必须带全局头。
        let req = format!(
            "GET /api/v1/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n\
             GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n\
             GET /api/v1/health HTTP/1.1\r\nHost: 10.0.0.5:9999\r\nConnection: close\r\n\r\n"
        );
        s.write_all(req.as_bytes()).unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).unwrap();
        assert_eq!(out.matches("HTTP/1.1 200 OK").count(), 2);
        assert_eq!(out.matches("HTTP/1.1 421").count(), 1);
        let response_headers: Vec<_> = out
            .split("HTTP/1.1 ")
            .skip(1)
            .map(|response| response.split("\r\n\r\n").next().unwrap())
            .collect();
        assert_eq!(response_headers.len(), 3);
        for headers in response_headers {
            assert_eq!(headers.matches("Cache-Control: no-store\r\n").count(), 1);
            assert_eq!(
                headers
                    .matches("Cross-Origin-Resource-Policy: same-origin\r\n")
                    .count(),
                1
            );
        }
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

    /// 优雅关闭（不变式 8）的两条边界：
    /// 1. 阻塞 accept 必须能被唤醒线程叫醒——否则 serve() 永不返回，join 挂死。
    /// 2. 有 lingering keep-alive 连接时，等待必须**有界**（≤ SHUTDOWN_GRACE + 余量），
    ///    不能因为一个不关闭的客户端而无限拖住进程退出。
    ///
    /// 旧实现用固定 500ms sleep 冒充"等待在途请求"，既可能过早切断请求，
    /// 也从不真正等待；这里断言的是修好之后的行为。
    #[test]
    fn graceful_shutdown_is_woken_and_bounded() {
        // 与 smoke_over_real_socket 共用全局 SHUTDOWN，必须串行（见彼处注释）。
        let _serial = SERVE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let root = find_repo_root().expect("run tests from within the repository");
        let srv = Arc::new(Server::new("9.9.9-test".to_string(), port, root));
        let srv2 = Arc::clone(&srv);
        let t = std::thread::spawn(move || serve(listener, srv2));

        // 开一个 keep-alive 连接并完成一次请求，然后**不关闭**它：模拟一个
        // lingering 客户端。连接线程会阻塞在 read_head 直到 IO_TIMEOUT，
        // 远超 SHUTDOWN_GRACE，故 serve 必须靠 grace 上限退出而非等它。
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        s.write_all(
            format!("GET /api/v1/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n").as_bytes(),
        )
        .unwrap();
        let mut buf = [0u8; 512];
        let n = s.read(&mut buf).unwrap();
        assert!(n > 0, "must answer the in-flight request before shutdown");
        assert_eq!(
            ACTIVE_CONNECTIONS.load(Ordering::SeqCst),
            1,
            "connection must be counted"
        );

        SHUTDOWN.store(true, Ordering::Relaxed);
        let start = std::time::Instant::now();
        t.join().unwrap();
        let elapsed = start.elapsed();
        SHUTDOWN.store(false, Ordering::Relaxed);

        // 唤醒轮询 100ms + grace 5s + 余量；若唤醒线程失效则 join 永不返回（测试超时）。
        assert!(
            elapsed < SHUTDOWN_GRACE + Duration::from_millis(1500),
            "shutdown took {elapsed:?}, expected bounded by {SHUTDOWN_GRACE:?} + slack"
        );
        // 监听 socket 已关闭：新连接必须被 TCP 层拒绝，而非"连上却零字节"。
        assert!(
            TcpStream::connect(("127.0.0.1", port)).is_err(),
            "listener must be closed after graceful shutdown"
        );
    }
}
