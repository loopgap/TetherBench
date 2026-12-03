import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import vm from 'node:vm';

// 控制台 XSS 回归：apps/console/wireless.ts 用 innerHTML 组合 HTML（在叶子处转义），
// 而 apps/console/app.ts 用 textContent/createElement（按构造安全）。仓库的
// security-scan 因此只放行 app.ts 那种写法；wireless.ts 需由本文件提供等量证据：
// 设备可控字符串（C5 设备名/ID/host、发现错误、活动日志）经过 render() 后必须是
// 转义形式，绝不产生可执行标记。
//
// 这不是"门禁的例外"，而是门禁的替代证据——门禁的意图是"无未转义注入"，
// innerHTML 只是它的代理指标。二者同时存在：本文件失败即 security-scan 的豁免失效。

// 恶意载荷覆盖三类注入点：元素注入、属性逃逸、事件处理器注入。
const PAYLOADS = {
  element: '<img src=x onerror=window.__PWNED=1>',
  attribute: '" onmouseover="window.__PWNED=1',
  entity: '<script>alert(1)</script>',
  quote: "it's \"quoted\" & <tagged>",
};

function read(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

/** 去掉 import/export 行，返回可求值的模块体。 */
function stripModuleSyntax(name: string): string {
  return read(`../build/console/${name}`)
    .split('\n')
    .filter((line) => !/^\s*(import|export)\s.*from\s+['"]/.test(line))
    .join('\n')
    .replace(/^export\s+/gm, '');
}

/**
 * 把三个已构建的控制台模块拼成一个可在 vm 里求值的脚本。
 * ponytail: 用文本级去 import/export 而不是 vm.SourceTextModule——后者需要
 * --experimental-vm-modules 加 link 回调，为一个测试引入整套模块机制不划算。
 *
 * chain-dashboard.js 与 wireless.js 各自定义了同名的 escape / facts，直接拼接会
 * 报 "Identifier 'escape' has already been declared"。故把两个依赖模块各包进 IIFE
 * （内部同名绑定变成局部的），只把 wireless 实际 import 的名字解构到顶层。
 * wireless 本身**不**包 IIFE——测试要直接给它的顶层 devices / discoveryError /
 * activity 赋值再调 render()。
 */
function bundleConsole(): string {
  const controlModel = stripModuleSyntax('control-model.js');
  const chainDashboard = stripModuleSyntax('chain-dashboard.js');
  const wireless = stripModuleSyntax('wireless.js');
  return [
    `const __controlModel = (function () {`,
    controlModel,
    `  return { VIEWS, PROTOCOLS, OTA_PHASES, parseRoute, hexText, pinSelection };`,
    `})();`,
    `const __chainDashboard = (function () {`,
    `  const { PROTOCOLS } = __controlModel;`,
    chainDashboard,
    `  return { deviceConnectionState, renderChainDashboard };`,
    `})();`,
    `const { VIEWS, PROTOCOLS, OTA_PHASES, parseRoute, hexText, pinSelection } = __controlModel;`,
    `const { deviceConnectionState, renderChainDashboard } = __chainDashboard;`,
    wireless,
  ].join('\n');
}

class Element {
  children: Element[] = [];
  innerHTML = '';
  textContent = '';
  hidden = false;
  disabled = false;
  dataset: Record<string, string> = {};
  attributes: Record<string, string> = {};
  classList = { add() {}, remove() {}, toggle() {} };
  setAttribute(name: string, value: string): void { this.attributes[name] = value; }
  getAttribute(name: string): string | null { return this.attributes[name] ?? null; }
  removeAttribute(name: string): void { delete this.attributes[name]; }
  replaceChildren(): void { this.children = []; }
  append(...items: Element[]): void { this.children.push(...items); }
  appendChild(item: Element): void { this.children.push(item); }
  insertBefore(item: Element): void { this.children.unshift(item); }
  removeChild(): void {}
  addEventListener(): void {}
  removeEventListener(): void {}
  querySelectorAll(): Element[] { return []; }
  querySelector(): Element | null { return null; }
  // navigate() 用 root.contains(document.activeElement) 决定是否抢焦点。
  contains(): boolean { return false; }
  closest(): Element | null { return null; }
  matches(): boolean { return false; }
  scrollIntoView(): void {}
  focus(): void {}
  click(): void {}
}

/** 用给定的 hash 路由加载控制台，并把恶意设备塞进 devices 后重渲染。 */
async function renderWithDevices(hash: string, devices: unknown[], extra = ''): Promise<string> {
  const elements = new Map<string, Element>();
  const element = (id: string): Element => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  const timers = new Map<number, () => unknown>();
  let nextTimer = 0;
  // activeElement 必须是真元素而非 null：navigate() 会读 focusState()，后者访问
  // document.activeElement.dataset.focus；给 null 会让模块顶层的 promise 链在
  // 测试结束后抛 TypeError，触发 unhandledRejection。
  const activeElement = new Element();
  const context = vm.createContext({
    document: {
      getElementById: element,
      createElement: () => new Element(),
      querySelectorAll: () => [],
      querySelector: () => null,
      activeElement,
      hidden: false,
      title: '',
      addEventListener() {},
    },
    location: { hash },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    // 测试只驱动 render()。fetch 必须返回**良性成功**响应：返回 404 会让模块顶层的
    // refresh() 链抛错并逃逸成 unhandledRejection（被 node:test 记到当前用例头上）。
    // 返回空设备列表让顶层链安静跑完，随后我们自己赋值 devices 并同步 render()。
    fetch: async () => ({
      ok: true, status: 200,
      json: async () => ({ devices: [], ports: [], truncated: false, discoveryError: null }),
      text: async () => '{"devices":[],"ports":[],"truncated":false}',
    }),
    AbortSignal,
    crypto: { randomUUID },
    // 定时器只登记不触发：模块顶层的 tick / refreshPeriodically 是 20 秒后的事，
    // 与"渲染是否转义"无关，测试内不应让它们跑起来。
    setTimeout(fn: () => unknown) { const id = ++nextTimer; timers.set(id, fn); return id; },
    clearTimeout(id: number) { timers.delete(id); },
    setInterval(fn: () => unknown) { const id = ++nextTimer; timers.set(id, fn); return id; },
    clearInterval(id: number) { timers.delete(id); },
    console: { log() {}, warn() {}, error() {} },
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    requestAnimationFrame: (fn: () => unknown) => setTimeout(fn, 0),
    navigator: { clipboard: { writeText: async () => {} } },
  });
  vm.runInContext(bundleConsole(), context, { filename: 'wireless-bundle.js' });
  // devices / discoveryError / activity 都是模块顶层 let 绑定，可直接从 vm 内赋值。
  vm.runInContext(`devices = ${JSON.stringify(devices)}; ${extra} render();`, context);
  const html = element('c5-root').innerHTML;
  // 模块顶层的 refresh()/navigate() 链是异步的：先把微任务冲干净再返回，否则它们
  // 会在测试结束后继续产生异步活动，被 node:test 判为 unhandledRejection。
  for (let round = 0; round < 12; round += 1) await new Promise((resolve) => setImmediate(resolve));
  return html;
}

/**
 * 注入检测：返回命中的问题描述，没问题则返回 null。
 * 与"合理性守卫"分离——守卫只在真实渲染输出上有意义（合成 HTML 里没有实体），
 * 混在一起会让下面的牙齿检查测不到判据本身。
 */
function findInjection(html: string): string | null {
  for (const [name, payload] of Object.entries(PAYLOADS)) {
    if (html.includes(payload)) return `raw ${name} payload survived into innerHTML — escaping is missing`;
  }
  // 属性逃逸的判据：注入 on 处理器必须先打进一个**裸**的双引号来终止原属性，故形状
  // 必为 `" on...=`。转义后的载荷以 `&quot;` 结尾（分号），不可能命中——这正是本
  // 判据区别于"看到 onmouseover 就报警"的地方：后者会把已转义的文本判成注入。
  if (/"\s+on(error|mouseover|click|load|focus)\s*=/i.test(html)) {
    return 'an inline event handler was injected by escaping out of an attribute';
  }
  // 标签逃逸的判据：控制台图标是内联 SVG，产物里**从不**合法出现 <script / <img，
  // 故它们以裸形式出现即注入成功（转义形式是 &lt;script，不会命中）。
  if (/<\s*(script|img|iframe|object|embed)/i.test(html)) {
    return 'a raw executable tag was injected into innerHTML';
  }
  return null;
}

/** 对真实渲染输出断言：既无注入，也确实验证了非空转义（否则断言会空转）。 */
function assertNoInjection(html: string, label: string): void {
  assert.ok(html.length > 0, `${label}: nothing was rendered — the assertion would pass vacuously`);
  const problem = findInjection(html);
  assert.equal(problem, null, `${label}: ${problem}\n  rendered head: ${html.slice(0, 240)}`);
  // 转义形式必须出现，证明确实渲染了这些值（否则可能根本没走到那条分支，断言空转）。
  assert.ok(/&(lt|gt|quot|#39|amp);/.test(html),
    `${label}: no HTML entity in output — the payloads were never rendered, so this proves nothing`);
}

const MALICIOUS_DEVICES = [
  { id: PAYLOADS.element, name: PAYLOADS.attribute, host: PAYLOADS.entity, role: 'ap',
    info: { id: PAYLOADS.quote }, error: PAYLOADS.element, sessionActive: false },
  { id: 'safe-probe', name: PAYLOADS.entity, host: PAYLOADS.attribute, role: 'sta',
    info: { id: PAYLOADS.element }, error: PAYLOADS.quote, sessionActive: true },
];

// 设备详情视图按 hash 路由，而路由（parseRoute）与网关（DEVICE_ID）都要求 id 匹配
// `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`——含注入字符的 id 根本无法路由到详情页。
// 故详情页的真实注入向量是「合法 id + 恶意 name/host/info/error」：name 进 <h2> 标题、
// host 进连接状态、info.id 进 INFO 面板，都是 escape() 的叶子。
const DETAIL_ID = 'evil-probe';
const DETAIL_DEVICE = { id: DETAIL_ID, name: PAYLOADS.attribute, host: PAYLOADS.entity,
  role: 'ap', info: { id: PAYLOADS.quote }, error: PAYLOADS.element, sessionActive: false };

test('wireless console escapes device-controlled strings in the device list', async () => {
  const html = await renderWithDevices('#/devices', MALICIOUS_DEVICES);
  assertNoInjection(html, 'device list view');
});

test('wireless console escapes device-controlled strings in the device detail view', async () => {
  const html = await renderWithDevices('#/devices/' + DETAIL_ID + '/overview', [DETAIL_DEVICE]);
  assertNoInjection(html, 'device detail view');
});

test('wireless console escapes discovery errors and activity log entries', async () => {
  const discovery = await renderWithDevices('#/devices', [], `discoveryError = ${JSON.stringify(PAYLOADS.attribute)};`);
  assertNoInjection(discovery, 'discovery error banner');

  const activity = await renderWithDevices('#/activity', [],
    `activity = [{ message: ${JSON.stringify(PAYLOADS.element)}, time: new Date().toISOString() }];`);
  assertNoInjection(activity, 'activity log');
});

// ADR 0010 原则 4：一个声称防注入却抓不住注入的测试，比没有测试更坏——它给虚假信心。
// 本用例直接喂给检测函数 findInjection 一段"确实含未转义载荷"的 HTML，断言它**必须**
// 报警。若哪天有人把判据改松到放行这段，本用例会红，从而证明上面几个绿色用例不是空转。
test('findInjection actually flags unescaped payloads (teeth check)', () => {
  // 三条判据各自隔离测试。属性逃逸那条用"裸引号+on 处理器"形状但不含完整 PAYLOADS
  // 串，否则会先被"原始载荷"判据命中，测不到事件处理器正则本身。
  assert.match(String(findInjection(`<h4>${PAYLOADS.element}</h4>`)), /raw element payload survived/,
    'a raw <img onerror> must be flagged');
  assert.match(String(findInjection('<div title="closed" onmouseover="alert(1)">n</div>')),
    /inline event handler was injected/, 'a bare-quote + on-handler must be flagged');
  // 用不在 PAYLOADS 里的可执行标签（<iframe>）隔离测试"裸标签"判据本身，
  // 否则会先被上面的原始载荷判据命中，测不到标签正则。
  assert.match(String(findInjection('<section><iframe src=x></iframe></section>')),
    /raw executable tag was injected/, 'a raw <iframe> must be flagged');

  // 反证：正确转义后的同一段 HTML 必须**不**报警（否则会误伤合规实现，把测试变成
  // 对"恰好某种转义风格"的过拟合）。转义形式含实体，findInjection 应返回 null。
  assert.equal(findInjection('<h4>&lt;img src=x onerror=window.__PWNED=1&gt;</h4>'), null,
    'correctly escaped output must not be flagged — that would be a false positive');
  assert.equal(findInjection('<div title="x&quot; onmouseover=&quot;alert(1)">n</div>'), null,
    'entity-escaped attribute breakout must not be flagged');
});

test('app.ts console uses no HTML sinks at all (safe by construction)', () => {
  // app.ts 渲染原型设备名（同样不可信），但完全不用 innerHTML。把这一点钉成回归：
  // 一旦有人给 app.ts 加 innerHTML，security-scan 与本测试都会红。
  const source = read('../apps/console/app.ts');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(source),
    'app.ts must keep using textContent/createElement; if innerHTML is introduced, '
    + 'add escaping coverage here and update .github/scripts/security-scan.sh');
});
