//! 最小 JSON 解析/序列化，仅覆盖网关所需的固定形状负载。
//! 解析深度受限（MAX_DEPTH），深层嵌套输入返回错误而非栈溢出。

#[allow(dead_code)] // Bool/Num/Null 需完整解析但网关负载不读取其值
pub enum Json {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<Json>),
    Obj(Vec<(String, Json)>),
}

impl Json {
    pub fn get(&self, key: &str) -> Option<&Json> {
        match self {
            Json::Obj(entries) => entries.iter().rev().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Json::Str(s) => Some(s),
            _ => None,
        }
    }
}

const MAX_DEPTH: u32 = 64;

pub fn parse(input: &[u8]) -> Result<Json, ()> {
    let mut p = P {
        b: input,
        i: 0,
        depth: 0,
    };
    p.ws();
    let v = p.value()?;
    p.ws();
    if p.i != p.b.len() {
        return Err(()); // JSON.parse 拒绝尾随内容
    }
    Ok(v)
}

struct P<'a> {
    b: &'a [u8],
    i: usize,
    depth: u32,
}

impl<'a> P<'a> {
    fn ws(&mut self) {
        while let Some(c) = self.b.get(self.i) {
            if matches!(c, b' ' | b'\t' | b'\n' | b'\r') {
                self.i += 1;
            } else {
                break;
            }
        }
    }

    fn eat(&mut self, lit: &[u8]) -> Result<(), ()> {
        if self.b[self.i..].starts_with(lit) {
            self.i += lit.len();
            Ok(())
        } else {
            Err(())
        }
    }

    fn value(&mut self) -> Result<Json, ()> {
        // 深度限制在这里判，容器分支各自把 body 委托给 object()/array()：
        // 那两个函数负责 depth+1 与 -1，递减点唯一，故 value() 的 8 条返回路径
        // 不可能漏掉递减。
        if self.depth >= MAX_DEPTH {
            return Err(());
        }
        match *self.b.get(self.i).ok_or(())? {
            b'{' => self.object(),
            b'[' => self.array(),
            b'"' => self.string().map(Json::Str),
            b't' => self.eat(b"true").map(|_| Json::Bool(true)),
            b'f' => self.eat(b"false").map(|_| Json::Bool(false)),
            b'n' => self.eat(b"null").map(|_| Json::Null),
            _ => self.number(),
        }
    }

    /// 解析对象。曾有的缺陷是 depth 只增不减，于是它成了"文档中容器的累计总数"
    /// 而非嵌套深度：一个只有 2 层嵌套、但含 64 个空数组的扁平 JSON 被误拒，
    /// 而 V8 的 JSON.parse 对同样输入正常返回（实测 V8 到 100000 层都不拒）。
    /// 这里用进入 +1 / 返回前 -1 的对称结构，让 depth 名副其实。
    fn object(&mut self) -> Result<Json, ()> {
        self.i += 1;
        self.depth += 1;
        let result = self.object_body();
        self.depth -= 1;
        result
    }

    fn object_body(&mut self) -> Result<Json, ()> {
        let mut obj: Vec<(String, Json)> = Vec::new();
        self.ws();
        if self.b.get(self.i) == Some(&b'}') {
            self.i += 1;
            return Ok(Json::Obj(obj));
        }
        loop {
            self.ws();
            let k = self.string()?;
            self.ws();
            if self.b.get(self.i) != Some(&b':') {
                return Err(());
            }
            self.i += 1;
            self.ws();
            let v = self.value()?;
            // 与 JSON.parse 一致：重复键后者覆盖前者。
            if let Some(pos) = obj.iter().position(|(ek, _)| *ek == k) {
                obj[pos].1 = v;
            } else {
                obj.push((k, v));
            }
            self.ws();
            match self.b.get(self.i) {
                Some(b',') => self.i += 1,
                Some(b'}') => {
                    self.i += 1;
                    return Ok(Json::Obj(obj));
                }
                _ => return Err(()),
            }
        }
    }

    /// 解析数组，与 object() 同构：depth 在进入时 +1、返回前 -1。
    fn array(&mut self) -> Result<Json, ()> {
        self.i += 1;
        self.depth += 1;
        let result = self.array_body();
        self.depth -= 1;
        result
    }

    fn array_body(&mut self) -> Result<Json, ()> {
        let mut arr = Vec::new();
        self.ws();
        if self.b.get(self.i) == Some(&b']') {
            self.i += 1;
            return Ok(Json::Arr(arr));
        }
        loop {
            self.ws();
            arr.push(self.value()?);
            self.ws();
            match self.b.get(self.i) {
                Some(b',') => self.i += 1,
                Some(b']') => {
                    self.i += 1;
                    return Ok(Json::Arr(arr));
                }
                _ => return Err(()),
            }
        }
    }

    fn hex4(&mut self) -> Result<u32, ()> {
        if self.i + 4 > self.b.len() {
            return Err(());
        }
        let mut v = 0u32;
        for k in 0..4 {
            let d = match self.b[self.i + k] {
                c @ b'0'..=b'9' => (c - b'0') as u32,
                c @ b'a'..=b'f' => (c - b'a' + 10) as u32,
                c @ b'A'..=b'F' => (c - b'A' + 10) as u32,
                _ => return Err(()),
            };
            v = v * 16 + d;
        }
        self.i += 4;
        Ok(v)
    }

    fn push_cp(&mut self, out: &mut Vec<u8>, cp: u32) -> Result<(), ()> {
        match char::from_u32(cp) {
            Some(c) if !(0xD800..=0xDFFF).contains(&cp) => {
                let mut buf = [0u8; 4];
                out.extend_from_slice(c.encode_utf8(&mut buf).as_bytes());
                Ok(())
            }
            // 孤立代理项：与 Buffer.toString('utf8') 行为一致，替换为 U+FFFD。
            _ => {
                out.extend_from_slice("\u{FFFD}".as_bytes());
                Ok(())
            }
        }
    }

    fn string(&mut self) -> Result<String, ()> {
        if self.b.get(self.i) != Some(&b'"') {
            return Err(());
        }
        self.i += 1;
        let mut out = Vec::new();
        loop {
            let c = *self.b.get(self.i).ok_or(())?;
            self.i += 1;
            match c {
                // 严格 UTF-8（契约 §JSON 解析的边界语义，2026-12-04 裁决反转）：字符串
                // 内的非法 UTF-8 字节整体拒绝（400 invalid_json），不再有损替换。旧注释
                // 说"Node/Go 有损接受，2 对 1 修 Rust"——裁决依据过期：Node 的 isUtf8
                // 前置门禁落地后三实现里 Node 是拒绝方，本轮把 Go 也补上校验，三方统一
                // fail-closed。有损解码会改写 JSON 文本语义（同一份原始字节可能被解读
                // 成不同字符串），信任边界上的输入校验拒绝优先于宽容。
                // 孤立代理项（\uD800 转义）仍替换为 U+FFFD——那是**合法 UTF-8** 的
                // 合规差异（见 ADR 0010），与本条的字节级非法不同层。
                b'"' => return Ok(String::from_utf8(out).map_err(|_| ())?),
                b'\\' => {
                    let e = *self.b.get(self.i).ok_or(())?;
                    self.i += 1;
                    match e {
                        b'"' => out.push(b'"'),
                        b'\\' => out.push(b'\\'),
                        b'/' => out.push(b'/'),
                        b'b' => out.push(0x08),
                        b'f' => out.push(0x0C),
                        b'n' => out.push(b'\n'),
                        b'r' => out.push(b'\r'),
                        b't' => out.push(b'\t'),
                        b'u' => {
                            let cp = self.hex4()?;
                            if (0xD800..0xDC00).contains(&cp)
                                && self.b.get(self.i) == Some(&b'\\')
                                && self.b.get(self.i + 1) == Some(&b'u')
                            {
                                self.i += 2;
                                let lo = self.hex4()?;
                                if (0xDC00..0xE000).contains(&lo) {
                                    let full = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
                                    self.push_cp(&mut out, full)?;
                                } else {
                                    self.push_cp(&mut out, cp)?;
                                    self.push_cp(&mut out, lo)?;
                                }
                            } else {
                                self.push_cp(&mut out, cp)?;
                            }
                        }
                        _ => return Err(()),
                    }
                }
                0x00..=0x1F => return Err(()), // JSON.parse 拒绝未转义控制字符
                _ => out.push(c),
            }
        }
    }

    fn number(&mut self) -> Result<Json, ()> {
        let start = self.i;
        if self.b.get(self.i) == Some(&b'-') {
            self.i += 1;
        }
        let int_start = self.i;
        while matches!(self.b.get(self.i), Some(c) if c.is_ascii_digit()) {
            self.i += 1;
        }
        if self.i == int_start {
            return Err(());
        }
        if self.i - int_start > 1 && self.b[int_start] == b'0' {
            return Err(()); // JSON 禁止前导零
        }
        if self.b.get(self.i) == Some(&b'.') {
            self.i += 1;
            let f = self.i;
            while matches!(self.b.get(self.i), Some(c) if c.is_ascii_digit()) {
                self.i += 1;
            }
            if self.i == f {
                return Err(());
            }
        }
        if matches!(self.b.get(self.i), Some(b'e') | Some(b'E')) {
            self.i += 1;
            if matches!(self.b.get(self.i), Some(b'+') | Some(b'-')) {
                self.i += 1;
            }
            let e = self.i;
            while matches!(self.b.get(self.i), Some(c) if c.is_ascii_digit()) {
                self.i += 1;
            }
            if self.i == e {
                return Err(());
            }
        }
        let s = std::str::from_utf8(&self.b[start..self.i]).map_err(|_| ())?;
        s.parse::<f64>().map(Json::Num).map_err(|_| ())
    }
}

/// 将字符串序列化为带引号的 JSON 字符串（非 ASCII 原样输出，与 JSON.stringify 一致）。
pub fn q(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_device_shape() {
        let v = parse(br#"{"id":"p-1","name":"Probe","capabilities":["uart","swd"]}"#).unwrap();
        assert_eq!(v.get("id").unwrap().as_str(), Some("p-1"));
        match v.get("capabilities").unwrap() {
            Json::Arr(a) => assert_eq!(a.len(), 2),
            _ => panic!("expected array"),
        }
    }

    #[test]
    fn rejects_bad_input() {
        assert!(parse(br#"{"id": "#).is_err()); // 截断
        assert!(parse(br#"{"a":1} trailing"#).is_err()); // 尾随
        assert!(parse(&[0xff, 0xfe, 0x00, 0x01]).is_err()); // 非法 UTF-8
        assert!(parse(br#"{"a":01}"#).is_err()); // 前导零
        assert!(parse(br#"{"a":"\q"}"#).is_err()); // 非法转义
        let deep = format!("{}{}", "[".repeat(2000), "]".repeat(2000));
        assert!(parse(deep.as_bytes()).is_err()); // 深度受限，不栈溢出
    }

    #[test]
    fn escapes_and_unicode() {
        let raw = r#"{"data":"串口 😀 \"\\\n"}"#;
        let v = parse(raw.as_bytes()).unwrap();
        let s = v.get("data").unwrap().as_str().unwrap();
        assert!(s.starts_with("串口 "));
        assert!(s.contains('\u{1F600}'));
        assert_eq!(q("a\"b\n\u{1}字"), "\"a\\\"b\\n\\u0001字\"");
    }

    #[test]
    fn duplicate_key_last_wins() {
        let v = parse(br#"{"a":1,"a":2}"#).unwrap();
        match v.get("a").unwrap() {
            Json::Num(n) => assert_eq!(*n, 2.0),
            _ => panic!(),
        }
    }
}
