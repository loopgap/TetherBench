# Gateway 一致性规范

状态：原型级公共契约。所有 Gateway 实现（TypeScript 参考实现 `apps/gateway/server.ts`、Go 实验 `gateway-go/`、Rust 实验 `gateway-rs/`）必须逐项满足本文件，并由 `test/conformance.test.mjs` 以黑盒方式验证。本文件是**跨实现行为等价性**的真源；语言实现不得各自解释。

本规范不定义探针固件协议，见 [`adr/0002-device-protocol.md`](../docs/adr/0002-device-protocol.md)。

> **与其他 Gateway 契约的分工。** 本文件规定 API 行为等价性：端点、响应形状、校验
> 优先级、行为不变式，以及"哪些分歧属合规差异、允许实现各选一种"。
> [`gateway-http.md`](gateway-http.md) 规定公共 HTTP 边界和各 API 的输入处置。它与本文件
> 共同构成跨实现契约。本文件的资源限制表规定所有 Gateway 共用的连接、并发与读取期限，
> `gateway-http.md` 中明确标注为运行时选择的额外参数仅约束参考实现。
> [`mock-gateway-api.md`](mock-gateway-api.md) 是原型 API 的接口说明。
> 二者冲突时：入口边界以 `gateway-http.md` 为准，跨实现等价性以本文件为准。
>
> 凡本文件写明"两种处置均合规"之处（obs-fold、chunked 体、孤立代理项、
> `Expect: 100-continue`、405 之后的连接处置、重复且相同的 `Content-Length`），
> 差分测试只钉住各自的不变式，不要求移植实现模仿参考实现选的那一种。

## 传输与边界

- 仅监听 `127.0.0.1`，HTTP/1.1，必须支持 keep-alive 连接复用。`Connection` 按所有同名字段及逗号分隔选项解释（选项不区分大小写）。只要任一选项为 `close`，即使也出现 `keep-alive`，服务器也必须完整发送当前响应后关闭连接。即使下一条请求已随当前请求一起到达，也不得执行它、为它另发响应或用解析错误覆盖当前响应。
- 请求与响应均为 UTF-8。JSON 响应带 `Content-Type: application/json; charset=utf-8`。
- `Host` 必须是 `127.0.0.1:<port>` 或 `localhost:<port>`，否则 `421 invalid_host`。
- 存在 `Origin` 头时必须是 `http://127.0.0.1:<port>` 或 `http://localhost:<port>`，否则 `403 origin_not_allowed`。
- 多个同名 `Origin` 头按收到顺序以 `", "` 拼接后判定（拼接串必然不在允许集合，故 `403` fail-closed）。**只检查第一个 `Origin` 是缺陷**：把恶意值放在第二个头即可绕过整道 CSRF 防线。
- 重复 `Host` 头（无论值是否相同）一律 `400`，缺失 `Host` 的 HTTP/1.1 请求同样 `400`。依据 RFC 9112 §3.2 的 MUST；`400` 是传输层拒绝，可为纯文本，无需 JSON 信封。取"第一个 `Host`"放行是缺陷——它让 `Host: 127.0.0.1:<port>` 后跟 `Host: evil.invalid` 的请求通过 DNS-rebinding 防线。
- 所有进入 Gateway 应用处理器的响应（成功、API 错误和静态资源）必须带 `Cache-Control: no-store`、`Cross-Origin-Resource-Policy: same-origin`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`，以及以 `default-src 'self'` 起首的 CSP。HTTP 解析器在应用分派前生成的帧错误响应不受这些应用层响应头要求约束；其状态码、连接处置和错误字节要求仍由对应帧规则约束。

## 资源限制

| 名称 | 上限 | 超限行为 |
|---|---|---|
| 已接受 TCP 连接 | 128 条活动连接，含空闲 keep-alive 连接 | 容量满时立即关闭新接受的连接，不创建额外连接处理任务，也不发送 HTTP 响应 |
| 同时处理的 HTTP 请求 | 64 | 拒绝路由并返回 `429 request_limit`，关闭该连接；响应在未读请求体结束或 2 秒排空期限内送达，不得开始路由副作用 |
| 请求头接收时间 | 10 s 绝对期限 | 期限内未收齐请求头时关闭连接；持续滴入字节不得延长期限 |
| JSON 请求体接收时间 | 10 s 绝对期限 | 期限内未收齐请求体时关闭连接；持续滴入字节不得延长期限 |
| 错误路径请求体排空时间 | 2 s 绝对期限 | 到期后关闭连接；完整错误响应仍须按下方超限体规则送达 |
| JSON 请求体 | 16 KiB | `413 body_too_large`（见下方"超限体的处理"） |
| 设备总数 | 64 | `429 device_limit` |
| 单设备能力数 | 16 | `400 invalid_capabilities` |
| 设备 ID / 能力名长度 | 64 字符 | `400 invalid_device_id` / `400 invalid_capabilities` |
| 设备名长度 | 裁剪后 1–64 个 UTF-16 码元 | `400 invalid_device_name` |
| 交换数据 | 4096 UTF-8 字节 | `413 data_too_large` |
| 每设备活动会话 | 1 | `409 session_busy` |
| 心跳超时 | 默认 15 s，可由实现配置 | 删除设备并释放其会话 |

设备 ID 格式：`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`。能力名格式：`^[a-z][a-z0-9._-]{0,63}$`，同一设备内不得重复（`400 duplicate_capability`）。

**设备名长度按裁剪后计。** 先按 ECMAScript `String.prototype.trim` 的空白集裁剪首尾（注意它含 U+FEFF/BOM 与 U+00A0，但不含 U+0085/NEL），再对裁剪后的字符串校验 1–64 个 UTF-16 码元。存储的值就是裁剪后的值，因此校验值与存储值必须是同一个字符串。原始 68 字符但裁剪后 64 字符的名字**接受**；裁剪后 65 字符的**拒绝**。例如 `"\u0085ab\u0085"` 中的 U+0085 不会被裁剪，响应和后续设备列表都必须原样保留它。

**超限体的处理。** 16 KiB 上限适用于**所有**端点，包括无体端点（heartbeat、DELETE、sessions 创建）与 404/405 路径——体积判定先于空体校验与路由，故超限请求体一律 `413 body_too_large`，**不是** `400 unexpected_body`、`415` 或 `404`。实现**不得**为此销毁连接或返回零字节响应：客户端必须收到完整的 413 JSON 错误体，且该连接随后要么被排空复用、要么被干净关闭（`Connection: close`），不得留下错位字节。推荐做法是在路由前按 `Content-Length` 直接拒绝（无需读体，也就不为注定失败的请求缓冲内存）；chunked 或无 `Content-Length` 的请求按实现选择，但同样必须给出错误状态码而非断链。

**并发请求准入。** 解析完请求头后，服务器先尝试占用一个并发请求槽。若 64 个槽都已占用，该请求立即被判定为 `429 request_limit`，不再执行下列校验或路由，并关闭连接。响应可以在排空前送达，也可以在未读请求体结束后送达，但必须在 2 秒绝对排空期限内完整送达；期间不得开始路由副作用。因而请求达到并发上限时，`request_limit` 优先于该请求的 Host、Origin 等后续校验结果。已取得槽的请求按以下全序判定，**先命中者胜**：

1. 传输层解析（请求行、头部）——见"请求帧与畸形输入"。此层失败给纯文本 `400`/`431`，不是 JSON 信封。
2. TCP 对端必须是回环地址（`403 loopback_required`）。不以 `Host` 代替连接来源。
3. `Host` 边界：重复 `Host` 给纯文本 `400`（见"请求帧与畸形输入"）；`Host` 存在但不在允许集合给 `421 invalid_host`。
4. `Origin` / `Sec-Fetch-Site` 边界（`403 origin_not_allowed`）。存在的 `Origin` 必须与该请求的 `http://<Host>` 完全相同；`127.0.0.1` 与 `localhost` 不能互换，空值、`null` 和重复字段也必须拒绝。
5. `Expect` 校验：未知值、重复字段或逗号列表返回 HTTP `417`。单个有效 `100-continue` 在声明了非空请求体且请求可继续处理时，允许先回 `100 Continue` 再读取；实现也可直接以 417 拒绝。没有请求体的 `100-continue` 返回 417。应用层拒绝使用 `expectation_not_supported`；Go `net/http` 在传输层生成的 417 正文可不同。
6. `Content-Encoding` 不是 `identity` 即 `415 unsupported_content_encoding`。
7. 体积上限（`413 body_too_large`，按声明的 `Content-Length` 在路由前判定，适用于所有端点）。
8. **不带请求体的方法**（`GET`/`HEAD`/`DELETE`）收到体即 `400 unexpected_body`——此判定在路由之前，故 `DELETE /api/v1/devices` 带小体是 `400 unexpected_body`，不带体才是 `405 method_not_allowed`。
9. 路由（`404 not_found` / `405 method_not_allowed`）与静态文件服务。
10. **无体的 `POST` 端点**（heartbeat、sessions 创建、P4 ping/disconnect）收到体即 `400 unexpected_body`，且在该路由的资源查询之前——故向不存在的设备发带体心跳是 `400 unexpected_body`，空体心跳才是 `404 device_not_found`。
11. 媒体类型（`415 unsupported_media_type`，无需读体即可判定）。
12. 空体（`400 empty_body`）→ JSON 解析（`400 invalid_json`，含非法 UTF-8 字节，见"JSON 解析的边界语义"）→ 字段校验（对象性 → id → name → capabilities → 去重）。

`unexpected_body`（无体端点收到了体）与 `empty_body`（带体端点收到空体）是两个不同的错误码，不可互换。

**边界检查先于体积检查**：来自不允许的 `Origin`/`Host` 的请求，连它的请求体大小都不该被检视——这是纵深防御，也避免为注定被拒的跨源请求做任何体处理。因此"既超限又跨源"的请求返回 `403`（不是 `413`），"既超限又错 Host"返回 `421`。

体积上限仍是全局的、在路由与媒体类型检查之前：对一个既错误 `Content-Type` 又超限、且 `Host`/`Origin` 合规的请求体，`413` **优先于** `415`。

无 `Content-Length`（如 chunked）的请求无法在路由前判定超限，按实现选择，但超限体最终仍须以错误状态码收场，且不得断链（见"超限体的处理"）。

**读取交换请求期间释放会话。** 对合法的交换请求，如果请求体尚未到齐时，会话释放或所属设备删除已经完成，随后到齐的请求必须返回 `404 session_not_found`，不得继续回显成功或恢复旧会话。等待请求体期间不得持有阻止释放会话或删除设备的状态锁。请求体已到齐后的并发完成顺序不由本条规定；本条不改变畸形请求体的错误优先级。

## JSON 解析的边界语义


- **非法 UTF-8 字节（必须拒绝，`400 invalid_json`）。** 请求体含非法 UTF-8 字节时一律拒绝，**不得**有损解码（替换为 U+FFFD）后继续接受。理由是有损解码会**改写 JSON 文本的语义**：同一份原始字节在不同层可能被解读成不同字符串，两个不同的非法序列还可能塌缩成同一个 `name`，于是客户端发出的与服务端存储的不再是同一个值。这是信任边界上的输入校验，fail-closed 优先于宽容——参见 `gateway-http.md` §输入与资源限制的"严格 UTF-8"，以及 `test/gateway-security.test.ts` 的用例 `Gateway rejects invalid UTF-8 instead of changing JSON text during decoding`。故 `{"name":"<0xff>"}` 是 `400 invalid_json`，不是 `201`。

  > **本节曾写反，已更正。** 旧文本要求"有损解码后接受"（`201` 存 U+FFFD）。更正时的实际分歧是 Node `400`（`isUtf8()` 前置门禁）对 Go/Rust `201`（`json.Unmarshal` 对字符串内非法字节**静默有损接受**；Rust 曾按"2 对 1 向参考看齐"裁决被改坏成有损解码）。裁决反转的依据不是多数票，而是 fail-closed 原则 + 同仓 `gateway-http.md` 的"严格 UTF-8" + 参考实现自带的安全测试三方一致。Go 补 `utf8.Valid` 门禁、Rust 恢复 `String::from_utf8` 严格拒绝后，三实现统一为 `400`。教训记入 [ADR 0010](../docs/adr/0010-conformance-and-differential-testing.md)：**"向参考实现看齐"只在参考行为无争议时可用；参考实现后来补上门禁，旧裁决就成了把它改坏的依据。**
- **孤立代理项（lone surrogate，实现自定）。** 对 `\ud800x` 这类无法配对成合法标量的转义，有两种合规处置：（a）保留该码元并在序列化时转义回 `"\ud800"`（Node/V8 的宽松行为）；（b）替换为 U+FFFD（Go/Rust，符合 RFC 8259 对字符串必须是合法 Unicode 的要求）。两者均合规；差分测试对该用例只比对状态码（都 `201`），不比对回显的 `name` 字节。该规则适用于所有 JSON 字符串字段，包括 `exchange.data`；孤立代理项原样保留或替换为 U+FFFD 时，按 UTF-8 计算的每个孤立代理项字节长度均为 3。合法设备名不含孤立代理项，故设备注册的此差异不影响任何真实客户端。
- **U+2028 / U+2029 的 JSON 转义形式（实现自定）。** 这两个合法 Unicode 字符可在响应 JSON 中原样输出，也可写成 `\u2028` / `\u2029`；客户端解析后的字符串和 `exchange.byteLength` 必须一致。差分测试对此比较 JSON 值，不要求两种等价转义的原始响应字节相同。
- **嵌套深度（实现自定，但必须计"嵌套"而非"累计"）。** 递归下降解析器需限制嵌套深度以防栈溢出；上限值由实现自定（Rust 取 64，Node/V8 实测到 10 万层不拒）。关键约束：深度必须按**当前嵌套层数**计（进入容器 +1、离开 -1），**不得**按文档中容器的累计总数计——后者会让一个只有 2 层嵌套但含 64 个空数组的扁平 JSON 被误拒，而参考实现正常接受。合法设备 JSON 的嵌套 ≤4 层（对象 → capabilities 数组 → 字符串），永不触及任何合理上限。因上限值实现自定，**深度超限时返回的 `error.code` 也实现自定**：Rust（上限 64）在解析阶段拒绝，返回 `400 invalid_json`；Node/Go（无实际上限）解析成功、由字段校验拒绝，返回 `400 invalid_capabilities`。状态码同为 `400`，合法客户端（嵌套 ≤4 层）永不触及，故此差异不可观测于任何真实请求。

## 请求帧与畸形输入

请求体如何被分帧（framing）是安全边界，错误处理会导致请求走私。规则：

- **`Content-Length` 与 `Transfer-Encoding` 不得同时采信。** 两者并存时，实现**必须**二选一：要么按 RFC 9112 §6.3 以 `Transfer-Encoding` 为准并丢弃 `Content-Length`（Go `net/http` 行为），要么直接 `400` fail-closed（Node llhttp 行为）。**绝不能按 `Content-Length` 分帧而让 `Transfer-Encoding` 的字节留在流里**——那是请求走私向量，会让同连接上的下一个"请求"实为攻击者藏在体里的字节。两种合规选择下，帧的边界必须唯一确定。

这项选择也决定 CL+TE 与后续校验同时出现时的优先级：直接拒绝策略属于第 1 步传输帧解析，必须先于回环、Host、Origin、`Expect` 和 `Content-Encoding` 检查，返回 `400` 并关闭连接；未知 `Expect` 的 `417` 或不支持 `Content-Encoding` 的 `415` 不得覆盖这个结果。TE 优先策略先丢弃 `Content-Length`，再按上方顺序继续校验，因此组合未知 `Expect` 返回 `417`，组合不支持的 `Content-Encoding` 返回 `415`。Node/Rust 采用直接拒绝；Go `net/http` 采用 TE 优先。两种策略都必须保证请求体中的隐藏请求不会执行，且连接只按唯一确定的帧边界关闭或复用。
- **压缩声明被拒后的请求体。** `415 unsupported_content_encoding` 同样受未读请求体不变式约束：定长或 chunked 请求体内嵌的 HTTP 请求不得被执行。实现须在 2 秒绝对期限内排空原请求体后复用连接，或返回完整 415 后干净关闭；只有声明的请求体之后的下一条请求才可被路由。
- **`Content-Length` 语法**：去除首尾的 HTTP OWS（仅 SP 与 HTAB）后，字段值必须包含一个或多个 ASCII 十进制数字。空值、`+5`、以及首尾含 Unicode 空白的值一律返回 `400` 并关闭连接。重复字段中的每个值都须满足该语法。传输层可直接拒绝，因此错误响应正文可因解析栈不同而异；差分检查比较状态码和关闭行为。
- **重复且冲突的 `Content-Length`**（两个不同的值）一律 `400`（RFC 9112 §6.3）。重复但**相同**的 `Content-Length` 有两种合规处置：（a）去重后接受（Go/Rust 行为）；（b）一律 `400` 拒绝（Node llhttp 行为，它对任何重复 CL 都拒绝，不区分值是否相同）。两者均合规——参考实现恰好是拒绝方，故"可去重接受"不等于"必须接受"。差分测试对该用例仅比对状态码（都属 `400`/`4xx`，不强制一致）。
- **`Transfer-Encoding` 请求体**：`chunked` 体 Node 与 Go 解码并接受（成功注册返回 `201`），Rust 返回 `501 not_implemented`（干净的 JSON 错误体，非零字节）；其他 TE 值（如 `identity`）与 CL 并存时同样实现自定（实测 Node/Rust `400`、Go `501`）。三者**均合规**——chunked 请求体不是本产品任何一方客户端（CLI、模拟器、控制台均用 `fetch` 发定长 JSON）所需的能力。差分测试对 TE 用例仅比对"非零字节 + 确定的错误/成功状态"，不强制三者一致。
- **畸形请求行、超大请求行/头部、无冒号头**：必须返回 `400`（畸形）或 `431`（头部字段过大），**绝不能返回零字节或静默关闭连接**。零字节响应让客户端无法区分"服务拒绝"与"服务崩溃"，违反不变式 6。`400`/`431` 可为纯文本或空体，无需 JSON 信封，也无需安全响应头（连接随即关闭）。头部大小上限各实现可不同（Node llhttp ~16 KiB、Go ~1 MiB、Rust 32 KiB），但**必须有界**：一个 2 MiB 的请求行在三者上都必须被拒绝而非缓冲。
- **obs-fold 折行头**（以空格/制表符续行，RFC 9112 §5.2 已废弃）有两种合规处置：（a）`400` 拒绝（Node llhttp、Rust 的行为）；（b）接受并把折行替换为一个空格后继续处理（Go `net/http` 的行为，返回 `200`）。两者均合规，差分测试对该用例仅比对"非零字节"，不比对状态码。禁止的处置是静默丢弃折行字节——那会让后续请求的边界错位。
- **缺失 `Host`**（HTTP/1.1）：`400`（传输层，RFC 9112 §3.2 的 MUST），不是 `421`。`421` 仅用于"Host 存在但不在允许集合"。
- **字段名与冒号间的空白**：一律返回 `400`（传输层，RFC 9112 §5.1 的 MUST）。字段名按 HTTP token 字符解析；不得裁剪字段名后继续处理。例如 `Host : 127.0.0.1:<port>` 必须拒绝。
- **`Expect` 处理**：Node 参考实现对任何 Expect 返回 HTTP `417`。Go/Rust 可对单个、大小写不敏感的 `100-continue` 选择接受路径，必须先发送并 flush `100 Continue`，再读请求体；也可直接返回 417。未知值、多行字段或逗号列表一律 417，即使其中包含 `100-continue`。没有声明非空请求体的 `100-continue` 也返回 417。Go `net/http` 会在应用处理前拒绝未知 expectation，因此该路径的正文可与应用返回的错误不同；差分测试只比较 417 状态和连接关闭。对允许接受的路径，测试真实等待 100 后才发送请求体，并验证不会死锁且最终注册成功。

**HEAD 语义。** HEAD 的响应**不得带响应体**，但应带与等价 GET 相同的 `Content-Length`（Go/Rust 行为）或省略 `Content-Length`（Node 行为）。**发送 HEAD 响应体是缺陷**：守规矩的 keep-alive 客户端不会为 HEAD 读取响应体，多发的字节会被它当成下一个响应的开头，导致帧错乱——无需攻击者，一个正常客户端管道化 `HEAD` 后接 `GET` 即可触发。本产品所有端点都不路由 HEAD（`Allow` 只含 `GET`/`POST`/`DELETE`），故 HEAD 一律 `405`；关键约束是 `405` 响应体不得在 HEAD 下被发送。HEAD 之后连接的处置按不变式 1 有两种合规选择：排空后复用（管道化的 `GET` 得到干净的 `200`，序列 `[405, 200]`），或干净关闭（`Connection: close`，序列 `[405]`）——参考实现取后者，Rust 取前者，**差分测试不要求两端同处置**。验证时**不能只看状态序列**：体 JSON 里不含 `HTTP/1.x ddd`，故一个对 HEAD 发体的实现仍会产出 `[405, 200]` 骗过状态断言——必须断言第一个响应头结束之后紧跟下一个响应的状态行**或 EOF**（中间零游离字节），见 `test/differential.test.mjs` 的 HEAD 用例。

## 端点

| 方法与路径 | 请求体 | 成功响应 |
|---|---|---|
| `GET /api/v1/health` | 无 | `200` `{ "state": "prototype", "version", "devices", "sessions" }` |
| `GET /api/v1/devices` | 无 | `200` `{ "devices": [设备对象] }`，设备按成功注册顺序返回 |
| `POST /api/v1/devices` | 设备注册对象 | `201` 设备对象 |
| `POST /api/v1/devices/{id}/heartbeat` | 必须为空 | `200` 设备对象（与注册返回同形状，`lastSeenAt` 已刷新） |
| `DELETE /api/v1/devices/{id}` | 必须为空 | `200` `{ "disconnected": true, "releasedSession": bool }` |
| `POST /api/v1/devices/{id}/sessions` | 必须为空 | `201` `{ "id", "deviceId", "createdAt" }` |
| `POST /api/v1/sessions/{id}/exchange` | `{ "data": string }` | `200` `{ "data", "byteLength" }` |
| `GET /api/v1/sessions/{id}` | 无 | `200` `{ "id", "deviceId", "createdAt" }`；会话不存在或已释放 `404 session_not_found` |
| `DELETE /api/v1/sessions/{id}` | 必须为空 | `200` `{ "released": true, "id" }` |
| `GET /` | 无 | `200` `apps/console/index.html`（源文件） |
| `GET /styles.css` | 无 | `200` `apps/console/styles.css`（源文件） |
| `GET /app.js` `GET /wireless.js` `GET /control-model.js` `GET /chain-dashboard.js` | 无 | `200` `build/console/` 下同名文件（**构建产物**，由 `npm run build:web` 生成，不入库） |

静态文件返回各自的 `Content-Type`（HTML/CSS/JS）；其余响应头遵循上文的统一要求。六个挂载点是三个实现共有的最小集合；C5/P4 路由另由各端点契约定义。

设备对象：`{ "id", "name", "capabilities", "connected": true, "lastSeenAt", "sessionActive": bool }`。`name` 是裁剪后的值（见"设备名长度按裁剪后计"）。不得暴露内部会话 ID 字段。

`version` 必须等于仓库 `VERSION` 文件内容，不得来自其他来源。

**路径点段归一化。** 路由前必须按 URL Standard 做点段移除，**且编码形式 `%2e`（ASCII 大小写不敏感）等同字面 `.`**：`/api/v1/%2e/health` 与 `/api/v1/./health` 都等价于 `/api/v1/health`（`200`），`/api/v1/%2e%2e/…` 按双点段缩短路径。空段保留，故 `/api/v1//health` 仍是 `404`。参考实现用 `new URL()` 解析路径，天然满足此规则；手写路由的实现若用 `!contains('.')` 之类快路径跳过归一化，必须同时检查 `%2e`，否则编码点段会逃过归一化直接 `404`。

注意此行为**无法用 `fetch`/`new URL` 客户端验证**——它们会在发出请求前就把 `%2e` 归一化掉，服务端收不到编码形式。必须用裸套接字发送原始请求行（见 `test/differential.test.mjs` 的 `%2e` 用例）。

## 状态码

| 码 | 触发 |
|---|---|
| `400` | JSON 解析失败、字段校验失败、请求 URL 非法 |
| `403` | `Origin` 不在允许集合 |
| `404` | 路径不存在，或设备/会话不存在 |
| `405` | 路径结构匹配某端点但方法不支持；必须带 `Allow` 头，且 `Allow` 只能列该路径**真正可用**的方法（广告一个会返回 404 的方法是自相矛盾的）。对资源不存在的请求返回 `404` 或 `405` 均合规 |
| `409` | 设备 ID 已注册，或设备已有活动会话 |
| `413` | 请求体或交换数据超限 |
| `415` | 带体端点的 `Content-Type` 不是 `application/json` |
| `421` | `Host` 不在允许集合 |
| `429` | 设备数量已达 64 个（`device_limit`），或同时处理的 HTTP 请求已达 64 个（`request_limit`） |
| `500` | 实现内部错误；不得泄漏内部细节 |

错误响应统一为 `{ "error": { "code", "message" } }`。客户端以 `code` 作为机器判断依据，不应解析 `message`。`message` 仅供展示，不是稳定的机器接口；差分套件会对确定性共享语料中的 JSON 错误逐字节比较完整响应，防止已覆盖提示在三个实现间意外漂移。

**畸形百分号编码的例外。** 对非法转义序列（如 `%A` 只含一个十六进制位）有两种合规实现：
（a）在 HTTP 解析/传输层拒绝，返回 `400` 纯文本（Go `net/http` 的行为，畸形 request-target 不进入应用代码）；
（b）将原始路径交给路由，在百分号解码失败时返回 JSON `400 invalid_path`（Node `decodeURIComponent` 抛 `URIError` 的行为）。
两者均合规，要求是：状态码 `400`、进程不崩溃、连接不泄漏、后续请求正常。差分测试对该语料仅比对状态码，不比对错误体。

## 必须满足的行为不变式

1. **残留的请求体字节不得被同一连接的下一请求误读。** 无体端点（heartbeat、DELETE、sessions 创建）**要求空请求体**：带体一律在状态变更前 `400 unexpected_body`（见 `gateway-http.md`）。被拒后请求体往往尚未读完，此时有两种合规处置防止残留字节污染 keep-alive：（a）把剩余字节排空后复用连接（Node llhttp 对已 `readableEnded` 的请求自动如此）；（b）**干净地关闭连接**（`Connection: close`）——不排空、不复用，但绝不让对端把未读字节当成下一响应。codex 的 `server.ts` 取 (b)：`dispatch` 在 `!request.readableEnded` 时 `request.pause()` 并置 `Connection: close`。(b) 比排空更 fail-closed（不为注定失败的请求读任何无界字节），二者均合规。唯一禁止的处置是**既不排空也不关连接**就回响应——那会让下一请求读到上一个体的尾字节而帧错位。404/405 路径同理：先判后读体的端点（如 exchange 先查会话再 `readJson`）命中错误时体未读，须走 (a) 或 (b)。
2. **超限请求体返回完整的 413。** 16 KiB 上限适用于所有端点。客户端必须收到完整的 `413 body_too_large` JSON 错误体，随后将连接排空复用或通过 `Connection: close` 干净关闭。排空须遵守 2 s 绝对期限，后续新连接仍须正常处理请求。推荐在路由前按 `Content-Length` 拒绝，避免为超限请求缓冲内存。
3. **心跳超时删除设备时必须同时删除其会话。** `/api/v1/health` 的 `devices` 与 `sessions` 同时归零。
4. **会话与设备所有权双向一致。** 设备删除后其会话不可用；会话释放后设备可再次获取会话。
5. **单线程内串行化状态变更。** 并发注册同一设备 ID 只能有一个 `201`，另一个 `409`；并发获取同一设备会话只能有一个 `201`。
6. **畸形输入不得使进程崩溃或泄漏连接。** 非法 UTF-8、深层嵌套 JSON、超长路径、畸形百分号编码均返回错误状态码，服务继续可用。
7. **交换端点是无状态回显。** `byteLength` 为 UTF-8 字节数，不是字符数。
8. **优雅关闭。** 收到终止信号后停止接受新连接，等待在途请求完成（有界等待），并停止后台心跳扫荡定时器。
9. **进程退出码。** 配置非法（如端口越界）时退出码非零且不监听端口。

## 一致性测试

```powershell
npm run check                      # Node 参考实现
$env:TETHERBENCH_TARGET_URL='http://127.0.0.1:4174'; node --test test/conformance.test.mjs
```

`TETHERBENCH_TARGET_URL` 未设置时，测试自行在临时端口启动 Node 参考实现。设置为外部地址时，测试只发请求、不启动进程，用于验证 Rust/Go 实现。

`contracts/test-vectors/conformance.json` 是唯一输入向量来源。新增行为先加向量，再加断言。
