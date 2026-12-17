import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';
import * as model from '../apps/console/control-model.ts';
import * as dashboard from '../apps/console/chain-dashboard.ts';

const source = (await readFile(new URL('../build/console/wireless.js', import.meta.url), 'utf8')).replace(/^import[^\n]+\n/gm, '');
const html = await readFile(new URL('../apps/console/index.html', import.meta.url), 'utf8');
const templates = new Map([...html.matchAll(/<template id="([^"]+)">([\s\S]*?)<\/template>/g)].map(([, id, content]) => [id!, content!]));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function targetOta(phase: number, jobId = '7') {
  return { jobId, phase, bootResult: [0, 0, 0, 1, 2, 0, 3, 0][phase], received: 100, checkpoint: 100,
    total: 100, rollbackIndex: '1', activeVersion: phase === 4 ? 'confirmed' : 'candidate' };
}

function targetInfo(boardId: string, status: ReturnType<typeof targetOta>) {
  return { protocolMajor: 1, protocolMinor: 0, capabilities: 255, maxImageLength: 4096, maxChunk: 983, boardId,
    activeVersion: status.activeVersion, bootloaderVersion: 'boot-1', uniqueId: '0102030405060708090a0b0c', rollbackIndex: '0', status };
}

async function page(savedSessions: string | null = null, options: { fetch?: (url: string, init?: RequestInit) => Promise<unknown>; XMLHttpRequest?: new () => unknown } = {}) {
  const elements = new Map<string, any>(), state: { reduced: boolean; animations: any[]; cancelledAnimations: number } = { reduced: false, animations: [], cancelledAnimations: 0 };
  const storage = new Map<string, string>(savedSessions ? [['tetherbench.c5.sessions', savedSessions]] : []);
  const document: any = { activeElement: null, title: '', hidden: false, listeners: new Map(),
    getElementById(id: string) {
      if (!elements.has(id)) {
        const element = new Element(templates.has(id) ? 'TEMPLATE' : 'DIV', { id });
        element.innerHTML = templates.get(id) ?? '';
        elements.set(id, element);
      }
      return elements.get(id);
    },
    querySelectorAll() { return navigation; },
    querySelector() { return new Element('A'); },
    addEventListener(event: string, listener: () => unknown) { document.listeners.set(event, listener); },
  };
  class Element {
    [key: string]: any;
    listeners = new Map<string, (event: any) => unknown>();
    constructor(tagName: string, attributes: Record<string, string> = {}) { this.tagName = tagName; this.attributes = attributes; this.name = attributes.name; this.type = attributes.type; this.value = ''; this.files = []; this.dataset = {}; this.classList = { toggle() {} }; }
    getAttribute(name: string): string | null { return this.attributes[name] ?? null; }
    setAttribute(name: string, value: string): void { this.attributes[name] = value; }
    removeAttribute(name: string): void { delete this.attributes[name]; }
    addEventListener(event: string, callback: (event: any) => unknown): void { this.listeners.set(event, callback); }
    closest(): this { return this; }
    matches(selector: string): boolean { return selector === ':disabled' && this.disabled; }
    focus() { document.activeElement = this; }
    scrollIntoView(options: ScrollIntoViewOptions) { this.scrollOptions = options; }
    setSelectionRange(start: number, end: number): void { this.selectionStart = start; this.selectionEnd = end; }
  }
  const navigation: any[] = ['devices', 'sessions', 'activity', 'settings', 'simulation'].map((name: string) => Object.assign(new Element('A'), { hash: '#/' + name }));
  const root = document.getElementById('c5-root');
  root.fields = [];
  root.contains = (field: any) => root.fields.includes(field);
  root.querySelectorAll = (selector: string) => selector.startsWith('details') ? [] : selector.startsWith('input[name]') ? root.fields.filter((field: any) => field.name) : root.fields;
  const animate = (target: string) => (frames: any[], options: any) => { const animation = { target, frames, options, cancel() { state.cancelledAnimations++; } }; state.animations.push(animation); return animation; };
  root.animate = animate('c5-root');
  document.getElementById('wireless-view').animate = animate('wireless-view');
  document.getElementById('prototype-view').animate = animate('prototype-view');
  let html = '';
  Object.defineProperty(root, 'innerHTML', { get: () => html, set(value: string) {
    html = value;
    // Replacing a subtree creates fresh controls and discards their transient state.
    root.fields = root.fields.filter((field: any) => field.name).map((field: any) => new Element(field.tagName, field.attributes));
    for (const match of value.matchAll(/<select\b[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
      const select = root.fields.find((field: any) => field.name === match[1]) ?? new Element('SELECT', { name: match[1] });
      select.value = /<option value="([^"]*)" selected/.exec(match[2])?.[1] ?? /<option value="([^"]*)"/.exec(match[2])?.[1] ?? '';
      if (!root.fields.includes(select)) root.fields.push(select);
    }
    const title = new Element('H2', { id: 'c5-page-title', tabindex: '-1' });
    root.fields.push(title); elements.set('c5-page-title', title); document.activeElement = null;
    if (value.includes('id="device-view-content"')) {
      const content = new Element('SECTION', { id: 'device-view-content', tabindex: '-1' });
      content.animate = animate('device-view-content');
      elements.set('device-view-content', content); root.fields.push(content);
    } else elements.delete('device-view-content');
  } });
  const context: any = vm.createContext({ ...model, ...dashboard, Element, Error, document, location: { hash: '#/devices' },
    sessionStorage: { getItem(key: string) { return storage.get(key) ?? null; }, setItem(key: string, value: string) { storage.set(key, value); }, removeItem(key: string) { storage.delete(key); } },
    fetch: options.fetch ?? (async (url: string) => {
      if (savedSessions && url === '/api/v1/c5') {
        const id = Object.keys(JSON.parse(savedSessions))[0];
        return { ok: true, json: async () => ({ devices: [{ id, name: id, host: null, connected: false, info: null, sessionActive: true, lastSeenAt: null, error: null, ota: null, adapter: null }], discoveryError: null }) };
      }
      if (savedSessions && url.includes('/session/')) throw new TypeError('temporary network failure');
      if (url === '/api/v1/p4') return { ok: true, json: async () => ({ ports: [], truncated: false }) };
      if (url === '/api/v1/p4/status') return { ok: true, json: async () => ({ portOpen: false, port: null, linkState: 'unchecked', ap: null }) };
      return { ok: true, json: async () => ({ devices: [] }) };
    }),
    AbortSignal, Blob, setTimeout() {}, addEventListener() {}, scrollTo() {}, matchMedia: () => ({ matches: state.reduced }),
  });
  if (options.XMLHttpRequest) context.XMLHttpRequest = options.XMLHttpRequest;
  vm.runInContext(source, context);
  await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
  return { context, root, document, state, navigation, Element, storage, run: (code: string) => vm.runInContext(code, context) };
}

test('wireless console retains drafts, selected files and text focus after a failed operation', async () => {
  const view = await page();
  const text = new view.Element('TEXTAREA', { name: 'dap-data' });
  text.value = '00 f0'; text.setSelectionRange(1, 4);
  const file = new view.Element('INPUT', { name: 'image', type: 'file' });
  const files = [{ name: 'test.bin', size: 1024 }]; file.files = files;
  view.root.fields = [text, file]; text.focus();
  await view.run('mutate(async () => { throw new Error("Connection interrupted"); })');
  const restored = view.root.fields.find((field: any) => field.name === 'dap-data');
  assert.equal(restored.value, '00 f0');
  assert.strictEqual(view.root.fields.find((field: any) => field.name === 'image').files, files);
  assert.strictEqual(view.document.activeElement, restored);
  assert.deepEqual([restored.selectionStart, restored.selectionEnd], [1, 4]);
  assert.equal(view.root.getAttribute('aria-busy'), 'false');
  assert.equal(view.document.getElementById('c5-notice').textContent, 'Connection interrupted');
});

test('navigation updates its title and focus, and respects reduced motion', async () => {
  const view = await page();
  view.state.reduced = true; const before = view.state.animations.length;
  view.context.location.hash = '#/settings';
  await view.run('navigate()');
  assert.equal(view.document.title, '配置与能力 · TetherBench');
  assert.strictEqual(view.document.activeElement, view.document.getElementById('c5-page-title'));
  assert.equal(view.navigation[3].getAttribute('aria-current'), 'page');
  assert.equal(view.navigation[0].getAttribute('aria-current'), null);
  assert.equal(view.state.animations.length, before);
  assert.equal(view.state.cancelledAnimations, 1);
  view.state.reduced = false; view.context.location.hash = '#/activity';
  await view.run('navigate()');
  assert.equal(view.state.animations.length, before + 1);
  assert.equal(view.state.animations[0].options.duration, 210);
  assert.equal(view.state.animations[0].target, 'wireless-view');
  assert.equal(view.state.animations[0].frames[0].transform, 'translateY(6px)');
  view.context.location.hash = '#/sessions';
  await view.run('navigate()');
  assert.equal(view.state.cancelledAnimations, 2);
  view.context.location.hash = '#/simulation';
  await view.run('navigate()');
  assert.equal(view.state.animations.at(-1).target, 'prototype-view');
  assert.equal(view.state.cancelledAnimations, 3);
});

test('switching tabs on the same device animates just the destination content and moves focus there', async () => {
  const view = await page();
  view.run('devices = [{ id: "probe", name: "C5", connected: false }]; location.hash = "#/devices/probe/overview"');
  await view.run('navigate()');
  view.context.location.hash = '#/devices/probe/wifi';
  await view.run('navigate()');
  assert.equal(view.state.animations.at(-1).target, 'device-view-content');
  assert.equal(view.state.animations.at(-1).frames[0].transform, 'translateX(6px)');
  assert.equal(view.document.activeElement, view.document.getElementById('device-view-content'));
  assert.match(view.root.innerHTML, /class="panel-grid wireless-panels"/);
  view.context.location.hash = '#/devices/probe/pins';
  await view.run('navigate()');
  assert.equal(view.state.animations.at(-1).frames[0].transform, 'translateX(-6px)');
  assert.match(view.root.innerHTML, /aria-label="引脚配置"/);
  const pins = view.root.innerHTML.match(/class="panel-grid pins-grid">([\s\S]+)<\/div><\/section>/)?.[1];
  assert.deepEqual([...String(pins).matchAll(/data-form="pins" data-protocol="(\d)"/g)].map((match) => match[1]), ['1', '2', '3', '4']);
});

test('the P4 shortcut focuses the bridge without a request and follows reduced motion', async () => {
  const view = await page();
  view.context.fetch = async () => { throw new Error('The shortcut must not request device state'); };
  const shortcut = new view.Element('BUTTON'); shortcut.dataset.action = 'p4-jump';
  const panel = view.document.getElementById('p4-panel');
  await view.root.listeners.get('click')({ target: shortcut });
  assert.strictEqual(view.document.activeElement, panel);
  assert.equal(panel.scrollOptions.behavior, 'smooth');
  view.state.reduced = true;
  await view.root.listeners.get('click')({ target: shortcut });
  assert.equal(panel.scrollOptions.behavior, 'instant');
  assert.equal(view.context.location.hash, '#/devices');
});

test('a passive status request does not swallow an explicit discovery', async () => {
  const view = await page();
  const pending = deferred<unknown>();
  const requests: string[] = [];
  const response = { ok: true, json: async () => ({ devices: [] }) };
  view.context.fetch = async (url: string) => {
    requests.push(url);
    return url === '/api/v1/c5' ? pending.promise : response;
  };
  const passive = view.run('refresh()');
  const discovery = view.run('refresh({ discover: true, paint: false })');
  assert.deepEqual(requests, ['/api/v1/c5']);
  pending.resolve(response);
  await Promise.all([passive, discovery]);
  assert.deepEqual(requests, ['/api/v1/c5', '/api/v1/p4/status', '/api/v1/c5/discover', '/api/v1/p4/status']);
});

test('console shell removes repeated environment copy and uses a distinct connection mark', async () => {
  const html = await readFile(new URL('../apps/console/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /设备凭据保留在本机|总线事务由 C5 执行|Local first\. Built for your bench\./);
  assert.match(html, /<html lang="zh-CN">/);
  assert.match(html, /id="c5-notice" role="status" aria-live="polite" aria-atomic="true"/);
  assert.match(html, /原型最多回显 4096 字节 UTF-8 数据/);
  assert.match(html, /Gateway 仅监听回环地址/);
  assert.doesNotMatch(html, /Embedded workspace|Add browser test probe|Simulation only|This unauthenticated prototype/);
  assert.doesNotMatch(source, /凭据留在本机|证书和凭据保留在本机|设备凭据保留在本机|总线事务由 C5 执行/);
  assert.match(html, /<symbol id="icon-brand"/);
  assert.match(html, /<use href="#icon-brand"><\/use>/);
});

test('console stylesheet keeps accessible targets and uses a flat single accent color', async () => {
  const css = await readFile(new URL('../apps/console/styles.css', import.meta.url), 'utf8');
  assert.match(css, /:focus-visible\s*\{[^}]*outline/);
  assert.match(css, /\[tabindex="-1"\]:focus:not\(:focus-visible\)\s*\{\s*outline:\s*none/);
  assert.doesNotMatch(css, /#device-view-content:focus\s*\{\s*outline:\s*none/);
  assert.match(css, /\.workspace-tabs a\s*\{[^}]*min-height:\s*44px/);
  assert.match(css, /\.sidebar a\s*\{[^}]*min-height:\s*54px/);
  assert.match(css, /@media \(prefers-reduced-motion:\s*reduce\)/);
  assert.match(css, /--accent:\s*#[0-9a-f]{6}\s*;/i);
  assert.match(css, /\.button-primary\s*\{[^}]*background:\s*var\(--accent\)/);
  assert.doesNotMatch(css, /--accent-gradient\s*:/i);
  assert.doesNotMatch(css, /--green\s*:/i);
});

test('device inventory escapes device text and does not turn an offline profile into an online device', async () => {
  const view = await page();
  view.context.profiles = [{ id: 'c5-test', name: '<script>test</script>', host: null, connected: false, error: '<b>no link</b>' }];
  view.run('devices = profiles; render()');
  assert.match(view.root.innerHTML, /&lt;script&gt;test&lt;\/script&gt;/);
  assert.match(view.root.innerHTML, /&lt;b&gt;no link&lt;\/b&gt;/);
  assert.doesNotMatch(view.root.innerHTML, /<script>/);
  const cards = [...view.root.innerHTML.matchAll(/<article\b[\s\S]*?<\/article>/g)];
  assert.equal(cards.length, 2);
  for (const [card] of cards) assert.doesNotMatch(card, /badge online/);
  assert.match(view.root.innerHTML, /已配对 · 等待上线/);
  assert.equal(view.document.getElementById('nav-device-count').textContent, '1');
});

test('the unified dashboard reports a failed refresh without presenting cached P4 or device data as online', async () => {
  const view = await page();
  const hardwareFetch = view.context.fetch;
  assert.match(view.root.innerHTML, /连接与验收看板/);
  assert.match(view.root.innerHTML, /最近请求成功/);
  assert.equal(view.document.getElementById('service-label').textContent, 'Gateway 已就绪');
  view.context.fetch = async () => { throw new Error('Gateway stopped'); };
  await view.run('refreshPeriodically()');
  assert.match(view.root.innerHTML, /最近请求失败/);
  assert.doesNotMatch(view.root.innerHTML, /badge online/);
  assert.equal(view.document.getElementById('service-label').textContent, 'Gateway 未连接');
  assert.match(view.root.innerHTML, /data-action="discover"(?![^>]*disabled)/);
  assert.match(view.document.getElementById('c5-notice').textContent, /无法连接本机 Gateway/);
  view.context.fetch = hardwareFetch;
  await view.run('refreshPeriodically()');
  assert.equal(view.document.getElementById('c5-notice').textContent, '');
  assert.equal(view.document.getElementById('service-label').textContent, 'Gateway 已就绪');
  assert.match(view.run('activity[0].message'), /无法连接本机 Gateway/);
});

function simulatorResponse(url: string) {
  if (url === '/api/v1/health') return Response.json({ state: 'prototype', version: 'test' });
  return Response.json({ error: { code: 'not_found', message: 'Endpoint was not found.' } }, { status: 404 });
}

async function revisitTab(view: Awaited<ReturnType<typeof page>>) {
  view.document.hidden = true;
  view.document.listeners.get('visibilitychange')();
  view.document.hidden = false;
  view.document.listeners.get('visibilitychange')();
  await new Promise((resolve) => setImmediate(resolve));
}

for (const online of [true, false]) {
  test(`a delayed simulator health ${online ? "success" : "failure"} cannot replace a newer Gateway`, async () => {
    const health = deferred<Response>(), started = deferred<void>();
    const view = await page();
    view.context.fetch = async (url: string) => {
      if (url === "/api/v1/health") { started.resolve(); return health.promise; }
      return Response.json({ error: { code: "not_found" } }, { status: 404 });
    };
    const refresh = view.run("refresh()");
    await started.promise;
    view.run("gatewayEpoch++; devices = [{ id: 'replacement', name: 'Replacement', connected: true, info: null, sessionActive: false }]");
    health.resolve(online ? simulatorResponse("/api/v1/health") : Response.json({}, { status: 503 }));
    await refresh;
    assert.equal(view.run("simulationOnly"), false);
    assert.equal(view.run("devices[0].id"), "replacement");
    assert.equal(view.document.getElementById("service-label").textContent, "Gateway 已就绪");
  });
}

for (const helper of ["refreshP4", "refreshP4Ports"]) {
  for (const ok of [true, false]) {
    test(`a delayed ${helper} ${ok ? "success" : "failure"} cannot overwrite the replacement Gateway`, async () => {
      const previous = deferred<Response>(), replacement = deferred<Response>();
      const view = await page();
      let requests = 0;
      view.context.fetch = async () => ++requests === 1 ? previous.promise : replacement.promise;
      view.run("p4 = { portOpen: false, port: null, linkState: 'unchecked', ap: null }; p4Error = null; p4Ports = { ports: [{ path: 'BASE' }], truncated: false }; p4PortsError = null");
      const old = view.run(helper + "()");
      view.run("gatewayEpoch++");
      const current = view.run(helper + "()");
      previous.resolve(Response.json(ok ? { portOpen: true, port: { path: "OLD" }, ports: [{ path: "OLD" }] }
        : { error: { message: "old Gateway failed" } }, { status: ok ? 200 : 503 }));
      await old;
      if (helper === "refreshP4Ports") assert.ok(view.run("p4PortsLoading"), "the replacement request still owns its loading state");
      else assert.equal(view.run("p4.portOpen"), false);
      assert.equal(view.run(helper === "refreshP4" ? "p4Error" : "p4PortsError"), null);
      if (helper === "refreshP4Ports") assert.equal(view.run("p4Ports.ports[0].path"), "BASE");
      replacement.resolve(Response.json({ portOpen: true, port: { path: "NEW" }, ports: [{ path: "NEW" }], truncated: false }));
      await current;
      assert.equal(view.run(helper === "refreshP4" ? "p4.port.path" : "p4Ports.ports[0].path"), "NEW");
      assert.equal(view.run(helper === "refreshP4" ? "p4Error" : "p4PortsError"), null);
      if (helper === "refreshP4Ports") assert.equal(view.run("Boolean(p4PortsLoading)"), false);
    });
  }
}

test('a delayed simulator health check cannot restore a Gateway after a newer offline result', async () => {
  const health = deferred<Response>(), started = deferred<void>();
  const view = await page(null, { fetch: async (url) => simulatorResponse(url) });
  view.context.fetch = async () => { started.resolve(); return health.promise; };
  const refresh = view.run("refreshPeriodically()");
  await started.promise;
  view.run("setGatewayOnline(false)");
  health.resolve(simulatorResponse("/api/v1/health"));
  await refresh;
  assert.equal(view.document.getElementById("service-label").textContent, "Gateway 未连接");
});

test('a healthy simulation-only Gateway offers the simulator and skips hardware requests', async () => {
  const requests: string[] = [];
  const saved = JSON.stringify({ sta: { id: 'session', deviceId: 'sta', deadline: 4102444800000 } });
  const view = await page(saved, { fetch: async (url) => {
    requests.push(url);
    return simulatorResponse(url);
  } });
  assert.equal(view.document.getElementById('service-label').textContent, 'Gateway 仅模拟');
  assert.match(view.root.innerHTML, /href="#\/simulation"/);
  assert.doesNotMatch(view.root.innerHTML, /发现设备|无法连接|p4-connect/);
  await view.run('tick()');
  await view.run('refreshPeriodically()');
  assert.deepEqual(requests, ['/api/v1/c5', '/api/v1/health', '/api/v1/health']);
  assert.equal(view.storage.get('tetherbench.c5.sessions'), saved);
  view.context.fetch = async (url: string) => url === '/api/v1/health' ? simulatorResponse(url) : Response.json({ devices: [] });
  await revisitTab(view);
  assert.equal(view.document.getElementById('service-label').textContent, 'Gateway 已就绪');
  assert.match(view.root.innerHTML, /发现设备/);
});

for (const hash of ['#/settings', '#/devices/absent/debug']) {
  test(`a Gateway switch updates ${hash} while it stays open`, async () => {
    const view = await page();
    view.context.location.hash = hash;
    await view.run('navigate()');
    const original = view.root.innerHTML;
    const hardwareFetch = view.context.fetch;
    view.context.fetch = async (url: string) => simulatorResponse(url);
    await view.run('refreshPeriodically()');
    assert.match(view.root.innerHTML, /href="#\/simulation"/);
    view.context.fetch = hardwareFetch;
    await revisitTab(view);
    assert.equal(view.root.innerHTML, original);
  });
}

test('an offline simulator keeps hardware actions and session renewal paused through recovery', async () => {
  const requests: string[] = [];
  let offline = false;
  const saved = JSON.stringify({ sta: { id: 'session', deviceId: 'sta', deadline: 4102444800000 } });
  const view = await page(saved, { fetch: async (url) => {
    requests.push(url);
    if (offline) throw new Error('Gateway stopped');
    return simulatorResponse(url);
  } });
  offline = true;
  await view.run('refreshPeriodically()');
  await view.run('refreshPeriodically()');
  assert.equal(view.document.getElementById('service-label').textContent, 'Gateway 未连接');
  await view.run('tick()');
  await view.run('navigate()');
  assert.doesNotMatch(view.root.innerHTML, /发现设备|p4-connect/);
  offline = false;
  await view.run('refreshPeriodically()');
  assert.equal(view.document.getElementById('service-label').textContent, 'Gateway 仅模拟');
  assert.match(view.root.innerHTML, /href="#\/simulation"/);
  assert.equal(view.storage.get('tetherbench.c5.sessions'), saved);
  assert.ok(requests.every((url) => url === '/api/v1/c5' || url === '/api/v1/health'), requests.join(', '));
});

async function ownedOtaPage(replacementOccupied = true) {
  const session = { id: 'owner', deviceId: 'sta', deadline: 4102444800000 };
  const verified = { jobId: '731', phase: 2, received: 400, checkpoint: 400, total: 400, pendingBoot: false };
  const gateway = { mode: 'original' };
  const sessionChecks: string[] = [];
  const fetchGateway = async (url: string, init?: RequestInit) => {
    const { mode } = gateway;
    if (mode === 'offline') throw new Error('Gateway stopped');
    if (mode === 'simulation' || url === '/api/v1/health') return simulatorResponse(url);
    if (url === '/api/v1/c5/sta/session/owner') sessionChecks.push(mode + ' ' + (init?.method ?? 'GET'));
    const info = { id: mode === 'original' ? 'c5-001122334455' : 'c5-66778899aabb' };
    const ota = mode === 'original' ? verified : null;
    const sessionActive = mode === 'original' || replacementOccupied;
    if (url === '/api/v1/c5' || url === '/api/v1/c5/discover') {
      return Response.json({ devices: [{ id: 'sta', name: 'Probe', host: '192.168.4.2', connected: true, sessionActive, info, ota }] });
    }
    if (url === '/api/v1/c5/sta') return Response.json({ info, ota, pins: [] });
    if (url === '/api/v1/c5/sta/session/owner') return mode === 'original' ? Response.json(session)
      : Response.json({ error: { code: 'session_expired', sessionReason: 'owner_mismatch' } }, { status: 409 });
    return Response.json({ ports: [], portOpen: false, linkState: 'unchecked', ap: null });
  };
  const view = await page(JSON.stringify({ sta: session }), { fetch: fetchGateway });
  view.context.location.hash = '#/devices/sta/ota';
  await view.run('navigate()');
  assert.match(view.root.innerHTML, /<dt>任务<\/dt><dd>731<\/dd>/);
  assert.match(view.root.innerHTML, /本页持有会话/);
  assert.match(view.root.innerHTML, /data-action="ota\/activate"(?![^>]*disabled)/);
  return { view, gateway, fetchGateway, sessionChecks };
}

for (const mode of ['simulation', 'offline']) {
  test(`returning from ${mode} discards the previous probe OTA and rejected ownership for a reused profile`, async () => {
    const { view, gateway } = await ownedOtaPage();
    gateway.mode = mode;
    await view.run('refreshPeriodically()');
    if (mode === 'simulation') assert.match(view.root.innerHTML, /href="#\/simulation"/);
    else assert.equal(view.document.getElementById('service-label').textContent, 'Gateway 未连接');
    gateway.mode = 'replacement';
    await revisitTab(view);
    assert.doesNotMatch(view.root.innerHTML, /本页持有会话|<dd>731<\/dd>/);
    assert.match(view.root.innerHTML, /其他客户端持有会话/);
    assert.match(view.root.innerHTML, /data-action="ota\/activate"[^>]*disabled/);
  });
}

test('a passive refresh marks a recovered Gateway online after its device identity changes', async () => {
  const { view, gateway, sessionChecks } = await ownedOtaPage();
  gateway.mode = 'offline';
  await view.run('refreshPeriodically()');
  assert.equal(view.document.getElementById('service-label').textContent, 'Gateway 未连接');

  gateway.mode = 'replacement';
  await view.run('refreshPeriodically()');
  assert.equal(view.document.getElementById('service-label').textContent, 'Gateway 已就绪');
  assert.deepEqual(sessionChecks, ['original GET', 'replacement GET']);
  assert.doesNotMatch(view.root.innerHTML, /本页持有会话|<dd>731<\/dd>/);
  assert.match(view.root.innerHTML, /其他客户端持有会话/);
});

for (const occupied of [false, true]) {
  test(`discovery after Gateway restart drops a ${occupied ? 'reassigned' : 'missing'} session`, async () => {
    const { view, gateway } = await ownedOtaPage(occupied);
    view.context.location.hash = '#/devices';
    await view.run('navigate()');
    gateway.mode = 'offline';
    await view.run('refreshPeriodically()');
    gateway.mode = 'replacement';
    const discover = new view.Element('BUTTON');
    discover.dataset.action = 'discover';
    await view.root.listeners.get('click')({ target: discover });
    assert.equal(view.document.getElementById('service-label').textContent, 'Gateway 已就绪');
    assert.doesNotMatch(view.root.innerHTML, /本页持有控制权/);
    assert.match(view.root.innerHTML, occupied ? /会话已被占用/ : /可获取控制权/);
    assert.equal(JSON.parse(view.storage.get('tetherbench.c5.sessions')!).sta, undefined);
  });
}

test('a rejected background renewal immediately disables OTA activation', async () => {
  const { view } = await ownedOtaPage();
  view.context.fetch = async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/v1/c5/sta/session/owner/renew');
    assert.equal(init.method, 'POST');
    return Response.json({ error: { code: 'session_expired', sessionReason: 'expired' } }, { status: 409 });
  };
  await view.run('tick()');
  assert.doesNotMatch(view.root.innerHTML, /本页持有会话/);
  assert.match(view.root.innerHTML, /data-action="ota\/activate"[^>]*disabled/);
});

test('a target OTA response from the previous Gateway cannot restore its session cache', async () => {
  const { view, gateway, fetchGateway, sessionChecks } = await ownedOtaPage();
  const pending = deferred<Response>(), started = deferred<void>();
  view.context.fetch = (url: string, init: RequestInit) => {
    if (url === '/api/v1/c5/sta/target-ota/status') { started.resolve(); return pending.promise; }
    return fetchGateway(url, init);
  };
  const status = new view.Element('BUTTON'); status.dataset.action = 'target-ota/status';
  const reading = view.root.listeners.get('click')({ target: status });
  await started.promise;
  gateway.mode = 'simulation';
  await view.run('refreshPeriodically()');
  gateway.mode = 'replacement';
  await revisitTab(view);
  pending.resolve(Response.json(targetOta(2)));
  await reading;
  assert.equal(view.run('targetUpdates.has("sta:2")'), false);
  assert.equal(view.run('sessions.sta'), undefined);
  assert.deepEqual(sessionChecks, ['original GET', 'replacement GET'], 'release the new Gateway ownership check after the pending device operation finishes');
  assert.doesNotMatch(view.root.innerHTML, /本页持有会话|<dd>731<\/dd>/);
  assert.match(view.root.innerHTML, /其他客户端持有会话/);
});

test('a hardware identity change revalidates ownership after an in-flight operation', async () => {
  const { view, gateway, fetchGateway, sessionChecks } = await ownedOtaPage();
  const pending = deferred<Response>(), started = deferred<void>();
  view.context.fetch = (url: string, init: RequestInit) => {
    if (url === '/api/v1/c5/sta/target-ota/status') { started.resolve(); return pending.promise; }
    return fetchGateway(url, init);
  };
  const status = new view.Element('BUTTON'); status.dataset.action = 'target-ota/status';
  const reading = view.root.listeners.get('click')({ target: status });
  await started.promise;
  gateway.mode = 'replacement';
  await view.run('refreshPeriodically()');
  pending.resolve(Response.json(targetOta(2)));
  await reading;
  assert.deepEqual(sessionChecks, ['original GET', 'replacement GET']);
  assert.equal(view.run('sessions.sta'), undefined);
  assert.equal(view.run('targetUpdates.has("sta:2")'), false);
  assert.match(view.root.innerHTML, /其他客户端持有会话/);
  assert.match(view.root.innerHTML, /data-action="target-ota\/activate"[^>]*disabled/);
});

test('P4 discovery compares routed status with the pre-refresh hardware identity', async () => {
  const { view, sessionChecks } = await ownedOtaPage();
  const oldInfo = { id: 'c5-001122334455' }, newInfo = { id: 'c5-66778899aabb' };
  const requests: string[] = [];
  const device = (info: typeof oldInfo) => ({ id: 'sta', name: 'Probe', host: 'p4-peer', connected: true,
    info, sessionActive: true, lastSeenAt: null, error: null, ota: null, adapter: null });
  view.run(`transports.sta = 'p4-peer'; targetUpdates.set('sta:2', ${JSON.stringify(targetOta(2))}); targetInfos.set('sta:2', ${JSON.stringify(targetInfo('old-board', targetOta(2)))})`);
  view.context.location.hash = '#/devices';
  await view.run('navigate()');
  view.context.fetch = async (url: string, init: RequestInit) => {
    requests.push(url);
    if (url === '/api/v1/c5/discover') return Response.json({ devices: [device(oldInfo)], discoveryError: null });
    if (url === '/api/v1/p4/status') return Response.json({ portOpen: true, port: null, linkState: 'ready', ap: { role: 'AP C5' } });
    if (url === '/api/v1/c5/sta/refresh') return Response.json({ info: newInfo, ota: null, pins: [] });
    if (url === '/api/v1/c5') return Response.json({ devices: [device(newInfo)], discoveryError: null });
    if (url === '/api/v1/c5/sta/session/owner') {
      sessionChecks.push('replacement GET');
      return Response.json({ error: { code: 'session_expired', sessionReason: 'owner_mismatch' } }, { status: 409 });
    }
    throw new Error('Unexpected request: ' + url + ' ' + (init.method ?? 'GET'));
  };

  const discover = new view.Element('BUTTON'); discover.dataset.action = 'discover';
  await view.root.listeners.get('click')({ target: discover });

  assert.deepEqual(requests.filter((url) => !url.includes('/session/')).slice(0, 4),
    ['/api/v1/c5/discover', '/api/v1/p4/status', '/api/v1/c5/sta/refresh', '/api/v1/c5']);
  assert.deepEqual(sessionChecks, ['original GET', 'replacement GET']);
  assert.equal(view.run('sessions.sta'), undefined);
  assert.equal(view.run('targetUpdates.has("sta:2") || targetInfos.has("sta:2")'), false);
});

test('ownership is rechecked after a Gateway change invalidates an in-flight renewal', async () => {
  const { view, gateway } = await ownedOtaPage();
  const renewal = deferred<Response>(), renewalStarted = deferred<void>();
  let ownershipChecks = 0;
  const fetchGateway = view.context.fetch;
  view.context.fetch = async (url: string, init: RequestInit) => {
    if (url === '/api/v1/c5/sta/session/owner/renew') { renewalStarted.resolve(); return renewal.promise; }
    if (url === '/api/v1/c5/sta/session/owner' && init.method !== 'POST') {
      ownershipChecks++;
      return Response.json({ error: { code: 'session_expired', sessionReason: 'owner_mismatch' } }, { status: 409 });
    }
    return fetchGateway(url, init);
  };

  const renewing = view.run('tick()');
  await renewalStarted.promise;
  gateway.mode = 'replacement';
  await view.run('refreshPeriodically()');
  assert.equal(view.run('sessions.sta.id'), 'owner');

  renewal.resolve(Response.json({ id: 'owner', deviceId: 'sta', deadline: 4102444800000 }));
  await renewing;

  assert.equal(ownershipChecks, 1);
  assert.equal(view.run('sessions.sta'), undefined);
  assert.match(view.root.innerHTML, /data-action="ota\/activate"[^>]*disabled/);
});

test('a missing C5 route without a healthy simulator does not claim the Gateway is online', async () => {
  const view = await page(null, { fetch: async () => Response.json({ error: { code: 'not_found' } }, { status: 404 }) });
  assert.equal(view.document.getElementById('service-label').textContent, 'Gateway 未连接');
  assert.doesNotMatch(view.root.innerHTML, /仅模拟/);
});

test('device tabs share the first detail read and keep the focused section when it completes', async () => {
  const pending = deferred<unknown>();
  const info = { id: 'c5-probe' };
  const profiles = [{ id: 'probe', name: 'Probe', connected: true, host: '192.168.4.2', info }];
  let statusReads = 0;
  const view = await page(null, { fetch: async (url) => {
    if (url === '/api/v1/c5/probe') { statusReads++; return pending.promise; }
    return { ok: true, json: async () => ({ devices: profiles }) };
  } });

  view.context.location.hash = '#/devices/probe/overview';
  const first = view.run('navigate()');
  view.context.location.hash = '#/devices/probe/pins';
  const second = view.run('navigate()');
  const section = view.document.getElementById('device-view-content');
  pending.resolve({ ok: true, json: async () => ({ info, ota: null, pins: [] }) });
  await Promise.all([first, second]);
  assert.equal(statusReads, 1);
  assert.equal(view.document.activeElement, section);
  assert.match(section.innerHTML, /协议引脚/);

  for (const tab of ['debug', 'wifi', 'overview']) {
    view.context.location.hash = '#/devices/probe/' + tab;
    await view.run('navigate()');
  }
  assert.equal(statusReads, 1);
  view.run('statusFreshUntil.set("probe", 0)');
  view.context.location.hash = '#/devices/probe/pins';
  await view.run('navigate()');
  assert.equal(statusReads, 2);
});

test('reconnecting a probe reads its selected route and leaves other offline probes alone', async () => {
  const info = { id: 'c5-sta', wifi: { ap: false } };
  const profiles = ['sta', 'other'].map((id) => ({ id, name: id, connected: false, host: 'p4-peer', info }));
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const bridge = { portOpen: true, linkState: 'ready', ap: { role: 'AP C5' } };
  const view = await page(null, { fetch: async (url, init) => {
    requests.push({ url, init });
    if (url === '/api/v1/c5/sta/refresh') {
      profiles[0].connected = true;
      return { ok: true, json: async () => ({ info, ota: null, pins: [] }) };
    }
    return { ok: true, json: async () => url === '/api/v1/c5' ? { devices: profiles } : bridge };
  } });
  view.run('transports = { sta: "p4-peer", other: "p4-peer" }; location.hash = "#/devices/sta/debug"; route = parseRoute(location.hash); render()');
  const reconnect = new view.Element('BUTTON');
  reconnect.dataset.action = 'reconnect';
  reconnect.textContent = '重新连接';
  requests.length = 0;
  await view.root.listeners.get('click')({ target: reconnect });
  assert.deepEqual(requests.map(({ url }) => url), ['/api/v1/p4/status', '/api/v1/c5/sta/refresh', '/api/v1/c5', '/api/v1/p4/status']);
  assert.equal(requests[1].init?.method, 'POST');
  assert.equal((requests[1].init?.headers as Record<string, string>)['X-TetherBench-Transport'], 'p4-peer');
  assert.match(view.root.innerHTML, /探针身份与状态已读回/);
  view.run('route = parseRoute("#/devices/other/debug"); render()');
  assert.doesNotMatch(view.root.innerHTML, /探针身份与状态已读回/);
  view.run('route = parseRoute("#/activity"); render()');
  assert.match(view.root.innerHTML, /sta · 重新连接 · 探针身份与状态已读回/);
});

for (const failure of ['disconnect', 'p4-status', 'gateway', 'route'] as const) {
  test(`cached routed devices cannot stay actionable after ${failure}`, async () => {
    const requests: string[] = [];
    const info = { id: 'c5-000000000001', allowedPins: 0x1fffffff,
      wifi: { ap: false, ip: '192.168.4.2', channel: 36, rssi: -40, he20: true } };
    const devices = [{ id: 'sta', name: 'Routed STA', host: 'p4-peer', connected: true, info, sessionActive: false, error: null },
      { id: 'wifi', name: 'Direct Wi-Fi', host: '192.168.4.3', connected: true,
        info: { ...info, id: 'c5-000000000002' }, sessionActive: false, error: null }];
    let disconnected = false;
    const bridge = { portOpen: true, port: null, linkState: 'ready', ap: { role: 'AP C5', channel: 36, rssiDbm: -40 } };
    const view = await page(null, { fetch: async (url) => {
      requests.push(url);
      if (url === '/api/v1/c5') return { ok: true, json: async () => ({ devices }) };
      if (url === '/api/v1/p4') return { ok: true, json: async () => ({ ports: [], truncated: false }) };
      if (url === '/api/v1/p4/status') return { ok: true, json: async () => disconnected
        ? { ...bridge, portOpen: false, linkState: 'unchecked', ap: null } : bridge };
      if (url === '/api/v1/p4/disconnect') { disconnected = true; return { ok: true, json: async () => ({ disconnected: true }) }; }
      throw new Error('Unexpected request: ' + url);
    } });
    view.run('transports.sta = "p4-peer"; render()');
    if (failure === 'disconnect') {
      const disconnect = new view.Element('BUTTON'); disconnect.dataset.action = 'p4-disconnect';
      await view.root.listeners.get('click')({ target: disconnect });
      assert.equal(requests.filter((url) => url.endsWith('/disconnect')).length, 1);
    } else view.run(failure === 'p4-status' ? 'p4Error = "port status unavailable"; render()'
      : failure === 'gateway' ? 'gatewayOnline = false; render()' : 'transports.sta = "p4-local"; render()');
    assert.match(view.root.innerHTML, new RegExp('当前在线</span><strong>' + (failure === 'gateway' ? 0 : 1) + '<small>台'));
    const inventory = [...view.root.innerHTML.matchAll(/<article class="probe-card">[\s\S]*?<\/article>/g)].map(([html]) => html);
    const routed = inventory.find((html) => html.includes('Routed STA'))!;
    assert.doesNotMatch(routed, /badge online|已连接 · 可获取控制权/);
    assert.equal(inventory.filter((html) => /badge online/.test(html)).length, failure === 'gateway' ? 0 : 1);
    view.run('route = parseRoute("#/sessions"); render()');
    const acquire = view.root.innerHTML.match(/<button[^>]*data-action="acquire"[^>]*data-id="sta"[^>]*>/)?.[0];
    assert.ok(acquire); assert.match(acquire, / disabled/);
    view.run('sessions.sta = { id: "owner", deviceId: "sta", deadline: Date.now() + 60000 }; details.set("sta", { info: devices[0].info, pins: [] })');
    const requestsBeforeRender = requests.length;
    for (const tab of Object.keys(model.VIEWS)) {
      view.run('route = parseRoute("#/devices/sta/' + tab + '"); render()');
      assert.doesNotMatch(view.root.innerHTML, /<fieldset(?! disabled)/, tab);
      for (const action of ['reboot', 'status', 'adapter-start', 'adapter-stop', 'wifi/scan']) {
        const button = view.root.innerHTML.match(new RegExp('<button[^>]*data-action="' + action + '"[^>]*>'))?.[0];
        if (button) assert.match(button, / disabled/, tab + ': ' + action);
      }
    }
    const release = view.root.innerHTML.match(/<button[^>]*data-action="release"[^>]*data-id="sta"[^>]*>/)?.[0];
    assert.ok(release); assert.doesNotMatch(release, / disabled/);
    view.run('location.hash = "#/devices/sta/overview"');
    await view.run('navigate()');
    assert.equal(requests.length, requestsBeforeRender);
    assert.equal(view.run('sessions.sta.id'), 'owner');
    assert.equal(view.run('transports.sta'), failure === 'route' ? 'p4-local' : 'p4-peer');
    assert.equal(view.run('details.has("sta")'), true);
    assert.equal(view.run('devices[0].connected'), true);
    view.run('gatewayOnline = true; p4Error = null; transports.sta = "p4-peer"; p4 = ' + JSON.stringify(bridge) + '; route = parseRoute("#/devices"); render()');
    assert.match(view.root.innerHTML, /当前在线<\/span><strong>2<small>台/);
    view.run('route = parseRoute("#/devices/sta/pins"); render()');
    assert.doesNotMatch(view.root.innerHTML, /<fieldset disabled/);
    assert.match(view.root.innerHTML, /本页持有会话/);
    assert.equal(requests.length, requestsBeforeRender);
  });
}

test('P4 PING OFFLINE refreshes the stale ready state and identifies the failing link', async () => {
  let offline = false;
  const requests: string[] = [];
  const view = await page(null, { fetch: async (url) => {
    requests.push(url);
    if (url.endsWith('/p4/ping')) {
      offline = true;
      return { ok: false, status: 503, json: async () => ({ error: { code: 'p4_link_offline', message: 'OFFLINE' } }) };
    }
    const value = url.endsWith('/status') ? { portOpen: true, linkState: offline ? 'offline' : 'ready', ap: null }
      : url.endsWith('/p4') ? { ports: [] } : { devices: [] };
    return { ok: true, json: async () => value };
  } });
  requests.length = 0;
  const button = new view.Element('BUTTON'); button.dataset.action = 'p4-ping';
  await view.root.listeners.get('click')({ target: button });
  assert.deepEqual(requests, ['/api/v1/p4/ping', '/api/v1/p4/status']);
  assert.equal(view.run('p4.linkState'), 'offline');
  assert.equal(view.run('p4.portOpen'), true);
  assert.match(view.run('activity[0].message'), /P4 到 AP C5 的链路离线.*tetherbench_probe_c5.*角色为 AP.*p4_link_offline/);
});

test('P4 management shows explicit ports without claiming a USB speed, and device routes are selectable', async () => {
  const requests: string[] = [];
  const ports = [
    { path: 'COM9', role: 'usb-serial-jtag', purpose: 'P4 programming and board diagnostics', selectable: false, usbSpeed: 'not-reported' },
    { path: 'COM10', role: 'p4-app-cdc-candidate', purpose: 'P4 bridge candidate', selectable: true, usbSpeed: 'not-reported' },
  ];
  let connected = false, failEnumeration = false;
  const view = await page(null, { fetch: async (url) => {
    requests.push(url);
    if (url === '/api/v1/p4' && failEnumeration) return { ok: false, status: 500, json: async () => ({ error: { message: 'Enumeration failed' } }) };
    const data = url === '/api/v1/p4' ? { ports, truncated: false }
      : url === '/api/v1/p4/status' ? { portOpen: connected, port: connected ? ports[1] : null, linkState: connected ? 'ready' : 'unchecked', ap: null }
      : { devices: [] };
    return { ok: true, json: async () => data };
  } });
  assert.match(view.root.innerHTML, /P4 数据桥/);
  assert.match(view.root.innerHTML, /USB 速度<\/dt><dd>—<\/dd>/);
  assert.match(view.root.innerHTML, /value="COM9"[^>]*disabled/);
  assert.match(view.root.innerHTML, /value="COM10"/);
  assert.match(view.root.innerHTML, /value="">手动选择端口/);
  const connectButton = () => view.root.innerHTML.match(/<button[^>]*data-action="p4-connect"[^>]*>/)?.[0] ?? '';
  assert.match(connectButton(), / disabled/);
  const select = view.root.fields.find((field: any) => field.name === 'p4-port');
  select.value = 'COM10'; select.focus();
  await view.root.listeners.get('change')({ target: select });
  assert.match(view.root.innerHTML, /value="COM10" selected/);
  assert.match(connectButton(), /p4-connect/);
  assert.doesNotMatch(connectButton(), / disabled/);
  assert.equal(view.document.activeElement.name, 'p4-port');

  assert.equal(requests.filter((url) => url === '/api/v1/p4').length, 1);
  requests.length = 0;
  connected = true;
  await view.run('refreshPeriodically()');
  assert.deepEqual(requests, ['/api/v1/c5', '/api/v1/p4/status']);
  assert.match(view.root.innerHTML, /USB 速度未报告/);
  assert.match(view.root.innerHTML, /AP 链路已验证/);

  failEnumeration = true;
  const refreshPorts = new view.Element('BUTTON'); refreshPorts.dataset.action = 'p4-refresh';
  await view.root.listeners.get('click')({ target: refreshPorts });
  assert.match(view.root.innerHTML, /读取串口失败。Enumeration failed/);
  assert.match(view.root.innerHTML, /AP 链路已验证/);
  assert.doesNotMatch(view.root.innerHTML, /value="COM10"/);
  failEnumeration = false;
  await view.root.listeners.get('click')({ target: refreshPorts });
  assert.match(view.root.innerHTML, /value="COM10"/);
  assert.doesNotMatch(view.root.innerHTML, /读取串口失败/);

  view.run('devices = [{ id: "probe-1", name: "STA C5", host: null, connected: true, info: null, sessionActive: false, lastSeenAt: null, error: null, ota: null, adapter: null }]; transports["probe-1"] = "p4-peer"; route = parseRoute("#/devices/probe-1/debug"); render()');
  assert.match(view.root.innerHTML, /P4 业务 USB → AP C5 → 从机 C5/);
  assert.match(view.root.innerHTML, /value="p4-peer" selected/);
});

test('console includes the selected P4 transport in C5 RPC requests', async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const view = await page(null, { fetch: async (url: string, init?: RequestInit) => {
    requests.push({ url, init });
    return { ok: true, json: async () => url === '/api/v1/c5' ? { devices: [] }
      : { data: '00f0', byteLength: 2, transactionMs: 1 } };
  } });
  requests.length = 0;
  view.run('transports["probe-1"] = "p4-peer"');
  await view.run('command("probe-1", "dap", { data: "00f0" })');
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.url, '/api/v1/c5/probe-1/dap');
  assert.equal(JSON.parse(String(requests[0]?.init?.body)).transport, 'p4-peer');
});

test('the pins form keeps its selected P4 route in the request body after reconnect', async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const device = { id: 'sta', name: 'STA', connected: true, info: { allowedPins: (1 << 8) | (1 << 9) } };
  const view = await page(null, { fetch: async (url, init) => {
    requests.push({ url, init });
    return { ok: true, json: async () => url === '/api/v1/c5' ? { devices: [device] } : {} };
  } });
  const values: Record<string, string> = { 'pin-1-0': '8', 'pin-1-1': '9', 'pin-1-2': '', 'hz-1': '1000000' };
  view.context.FormData = class { get(name: string) { return values[name] ?? ''; } };
  view.run('sessions.sta = { id: "owner", deviceId: "sta", deadline: 4102444800000 }; transports.sta = "p4-peer"; route = parseRoute("#/devices/sta/pins")');
  const form = new view.Element('FORM'); form.dataset.form = 'pins'; form.dataset.protocol = '1';
  requests.length = 0;
  await view.root.listeners.get('submit')({ target: form, preventDefault() {} });
  const writes = requests.filter(({ init }) => init?.method === 'PUT');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].url, '/api/v1/c5/sta/pins');
  assert.equal((writes[0].init?.headers as Record<string, string>)['X-TetherBench-Transport'], 'p4-peer');
  assert.deepEqual(JSON.parse(String(writes[0].init?.body)), {
    sessionId: 'owner', transport: 'p4-peer', protocol: 1, pins: [8, 9], hz: 1000000,
  });
});

test('I2C address limits match the label and invalid values are rejected only for I2C', async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const device = { id: 'probe', name: 'Probe', host: '192.168.4.2', connected: true,
    info: { id: 'c5-probe', wifi: { ap: false, ip: '192.168.4.2', channel: 36, rssi: -40 } },
    sessionActive: false, lastSeenAt: null, error: null, ota: null, adapter: null };
  const view = await page(null, { fetch: async (url, init) => {
    requests.push({ url, init });
    if (url === '/api/v1/c5') return { ok: true, json: async () => ({ devices: [device], discoveryError: null }) };
    if (url.endsWith('/bus')) return { ok: true, json: async () => ({ data: '', byteLength: 0, transactionMs: 1 }) };
    if (url === '/api/v1/p4/status') return { ok: true, json: async () => ({ portOpen: false, port: null, linkState: 'unchecked', ap: null }) };
    return { ok: true, json: async () => ({}) };
  } });
  view.run('gatewayOnline = true; devices = [' + JSON.stringify(device) + ']; sessions.probe = { id: "owner", deviceId: "probe", deadline: 4102444800000 }; route = parseRoute("#/devices/probe/terminal"); render()');
  assert.match(view.root.innerHTML, /name="address" min="8" max="119" step="1"/);
  assert.match(view.root.innerHTML, /name="address" min="8" max="119" step="1" value="80" disabled/);
  const addressField = new view.Element('INPUT', { name: 'address', type: 'number' });
  addressField.value = '7'; view.root.fields.push(addressField);

  async function selectProtocol(value: string) {
    const protocol = view.root.fields.find((field: any) => field.name === 'protocol');
    protocol.value = value;
    await view.root.listeners.get('change')({ target: protocol });
  }
  await selectProtocol('4');
  assert.doesNotMatch(view.root.innerHTML, /name="address" min="8" max="119" step="1" value="80" disabled/);
  assert.equal(view.root.fields.find((field: any) => field.name === 'address').value, '7');

  const values: Record<string, string> = { protocol: '4', address: '7', data: '01 02', receive: '0', timeoutMs: '50' };
  view.context.FormData = class {
    get(name: string) {
      if (name === 'address' && view.root.fields.find((field: any) => field.name === 'protocol')?.value !== '4') return null;
      return values[name] ?? null;
    }
  };
  const form = new view.Element('FORM'); form.dataset.form = 'bus';
  const submit = () => view.root.listeners.get('submit')({ target: form, preventDefault() {} });

  for (const address of ['7', '8.5', '120']) {
    values.address = address;
    view.root.fields.find((field: any) => field.name === 'address').value = address;
    requests.length = 0;
    await submit();
    assert.equal(requests.some(({ url }) => url.endsWith('/bus')), false,
      `I2C address ${address} must be rejected before a device request`);
    assert.match(view.root.innerHTML, /I2C 地址必须是 8–119 之间的整数/);
  }

  values.address = '8';
  view.root.fields.find((field: any) => field.name === 'address').value = '8';
  requests.length = 0;
  await submit();
  const i2c = requests.find(({ url }) => url.endsWith('/bus'));
  assert.equal(JSON.parse(String(i2c?.init?.body)).address, 8);

  values.address = '120';
  view.root.fields.find((field: any) => field.name === 'address').value = '120';
  for (const protocol of ['2', '3']) {
    await selectProtocol(protocol);
    assert.match(view.root.innerHTML, /name="address" min="8" max="119" step="1" value="80" disabled/);
    assert.equal(view.root.fields.find((field: any) => field.name === 'address').value, '120');
    values.protocol = protocol;
    requests.length = 0;
    await submit();
    const transaction = requests.find(({ url }) => url.endsWith('/bus'));
    assert.equal(JSON.parse(String(transaction?.init?.body)).address, 0);
  }
  await selectProtocol('4');
  assert.doesNotMatch(view.root.innerHTML, /name="address" min="8" max="119" step="1" value="80" disabled/);
  assert.equal(view.root.fields.find((field: any) => field.name === 'address').value, '120');
});

test('pin changes reject a known GPIO conflict and read actual configuration after a failed write', async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const device = { id: 'probe', name: 'C5', connected: true, info: { allowedPins: (1 << 8) | (1 << 9) } };
  const view = await page(null, { fetch: async (url, init) => {
    requests.push({ url, init });
    if (init?.method === 'PUT') return { ok: false, status: 502, json: async () => ({ error: { code: 'probe_7', message: 'Driver initialization failed' } }) };
    return { ok: true, json: async () => url === '/api/v1/c5' ? { devices: [device] } : { info: device.info, ota: null, pins: [] } };
  } });
  const values: Record<string, string> = { 'pin-1-0': '8', 'pin-1-1': '9', 'pin-1-2': '', 'hz-1': '1000000' };
  view.context.FormData = class { get(name: string) { return values[name] ?? ''; } };
  view.run('sessions.probe = { id: "owner", deadline: 4102444800000 }; route = parseRoute("#/devices/probe/pins"); details.set("probe", { pins: [{ protocol: 2, count: 2, pins: [8, 9], hz: 115200 }] }); statusFreshUntil.set("probe", Date.now() + 20000)');
  view.run('render()');
  assert.match(view.root.innerHTML, /115200 baud/);
  const form = new view.Element('FORM'); form.dataset.form = 'pins'; form.dataset.protocol = '1';
  requests.length = 0;
  await view.root.listeners.get('submit')({ target: form, preventDefault() {} });
  assert.equal(requests.length, 0);
  assert.match(view.root.innerHTML, /GPIO 8.*UART.*释放/);

  view.run('details.set("probe", { pins: [{ protocol: 1, count: 2, pins: [8, 9], hz: 1000000 }] })');
  requests.length = 0;
  await view.root.listeners.get('submit')({ target: form, preventDefault() {} });
  assert.deepEqual(requests.map(({ init }) => init?.method), ['PUT', 'GET']);
  assert.equal(view.run('details.get("probe").pins.length'), 0);
  assert.match(view.root.innerHTML, /Driver initialization failed/);
  assert.match(view.root.innerHTML, /设备已读回：未配置/);
});

test('the pins view stops claiming a fresh read-back once its status expires', async () => {
  const info = { id: 'probe', allowedPins: (1 << 8) | (1 << 9) };
  const device = { id: 'probe', name: 'C5', host: '192.168.4.3', connected: true, info, sessionActive: false, lastSeenAt: null, error: null, ota: null, adapter: null };
  const view = await page(null, { fetch: async (url: string) => ({ ok: true,
    json: async () => url === '/api/v1/c5' ? { devices: [device], discoveryError: null } : { portOpen: false, port: null, linkState: 'unchecked', ap: null } }) });
  view.run(`devices = ${JSON.stringify([device])}; route = parseRoute("#/devices/probe/pins")`);
  view.run(`details.set("probe", ${JSON.stringify({ info, ota: null, pins: [{ protocol: 2, count: 2, pins: [8, 9], hz: 115200 }] })}); statusFreshUntil.set("probe", Date.now() + 20000); render()`);
  assert.match(view.root.innerHTML, /设备已读回：GPIO 8 \/ GPIO 9/);

  // Expiry alone must repaint; without freshness in the control-state signature the
  // label would keep claiming a live read-back and the conflict guard would silently stop.
  view.run('statusFreshUntil.set("probe", 0)');
  await view.run('refreshVisible()');
  assert.match(view.root.innerHTML, /最近读回（待刷新）：GPIO 8 \/ GPIO 9/);
  assert.doesNotMatch(view.root.innerHTML, /设备已读回：/);
});

test('releasing pins reads actual configuration after an unknown write result without replay', async () => {
  const view = await page();
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  view.run('devices = [{ id: "probe", name: "C5", connected: true }]; sessions.probe = { id: "owner", deadline: 4102444800000 }; route = parseRoute("#/devices/probe/pins")');
  view.context.fetch = async (url: string, init?: RequestInit) => {
    requests.push({ url, init });
    if (init?.method === 'PUT') throw new TypeError('Connection lost');
    return { ok: true, json: async () => ({ info: {}, ota: null, pins: [] }) };
  };
  const release = new view.Element('BUTTON'); release.dataset.action = 'disable'; release.dataset.protocol = '1';
  await view.root.listeners.get('click')({ target: release });
  assert.deepEqual(requests.map(({ init }) => init?.method), ['PUT', 'GET']);
  assert.match(view.root.innerHTML, /操作结果可能未知/);
});

test('status, refresh and session requests retain the selected P4 route in their headers', async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const view = await page(null, { fetch: async (url, init) => { requests.push({ url, init }); return { ok: true, json: async () => ({ devices: [] }) }; } });
  requests.length = 0;
  view.run('transports["probe-1"] = "p4-peer"');
  for (const [suffix, method] of [['', 'GET'], ['/refresh', 'POST'], ['/session', 'POST'], ['/session/saved', 'GET'], ['/session/saved/renew', 'POST'], ['/session/saved', 'DELETE']]) {
    await view.run('api(path("probe-1", ' + JSON.stringify(suffix) + '), ' + JSON.stringify(method) + ')');
  }
  assert.equal(requests.length, 6);
  for (const request of requests) {
    assert.equal((request.init?.headers as Record<string, string>)['X-TetherBench-Transport'], 'p4-peer');
    assert.equal(request.init?.body, undefined);
  }
});

test('status and refresh carry only the selected device owner capability when changing routes', async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const view = await page(null, { fetch: async (url, init) => {
    requests.push({ url, init }); return { ok: true, json: async () => ({ devices: [] }) };
  } });
  view.run('sessions["probe-1"] = { id: "owner-1", deviceId: "probe-1", deadline: 4102444800000 }; sessions["probe-2"] = { id: "owner-2", deviceId: "probe-2", deadline: 4102444800000 }; transports["probe-1"] = "p4-peer"');
  requests.length = 0;
  await view.run('Promise.all([api("/api/v1/c5/probe-1", "GET"), api("/api/v1/c5/probe-1/refresh", "POST"), api("/api/v1/c5/unowned", "GET"), api("/api/v1/p4", "GET")])');
  assert.equal(requests.length, 4);
  for (const request of requests.slice(0, 2)) {
    assert.equal((request.init?.headers as Record<string, string>)['X-TetherBench-Session'], 'owner-1');
    assert.equal((request.init?.headers as Record<string, string>)['X-TetherBench-Transport'], 'p4-peer');
  }
  for (const request of requests.slice(2)) assert.equal((request.init?.headers as Record<string, string>)['X-TetherBench-Session'], undefined);
});

test('wireless scan view decodes the versioned 16-byte sample with age', async () => {
  const view = await page(), response = Buffer.alloc(20); response.writeUInt32LE(1); Buffer.from([1, 2, 3, 4, 5, 6]).copy(response, 4);
  response[10] = 40; response.writeInt8(-58, 11); response[12] = 1; response[13] = 3; response[14] = 5; response.writeUInt32LE(750, 16);
  assert.deepEqual(JSON.parse(JSON.stringify(view.run('decodeScan("' + response.toString('hex') + '")'))),
    [{ bssid: '01:02:03:04:05:06', channel: 40, rssi: -58, wifi6: true, sightings: 5, ageMs: 750 }]);
  assert.throws(() => view.run('decodeScan("gg000000")'), /扫描响应十六进制无效/);
  assert.throws(() => view.run('decodeScan("0000000")'), /扫描响应十六进制无效/);
  assert.throws(() => view.run('decodeScan(undefined)'), /扫描响应十六进制无效/);
  assert.throws(() => view.run('decodeScan("0100000001020304050628c601030500000000")'), /扫描响应长度无效/);
});

test('wireless status reads HE20 from the negotiated capability, not the PHY diagnostic value', async () => {
  const view = await page();
  view.run('devices = [{ id: "probe-1", name: "C5", host: null, connected: true, info: { id: "probe-1", version: "test", idf: "6.1.1", allowedPins: 0, freeHeap: 0, minHeap: 0, pendingBoot: false, wifi: { ap: false, ip: "192.168.4.2", channel: 6, rssi: -40, phy: 6, he20: true }, bandStage: 0 }, sessionActive: false, lastSeenAt: null, error: null, ota: null, adapter: null }]; route = parseRoute("#/devices/probe-1/wifi"); render()');
  assert.match(view.root.innerHTML, /PHY（诊断）<\/dt><dd>6<\/dd>/);
  assert.match(view.root.innerHTML, /Wi-Fi 6 HE20<\/dt><dd>已协商<\/dd>/);
  assert.match(view.root.innerHTML, /data-action="wifi\/scan"/);

  view.run('devices[0].info.wifi.ap = true; render()');
  assert.match(view.root.innerHTML, /请选择 STA 设备/);
  assert.doesNotMatch(view.root.innerHTML, /data-action="wifi\/scan"/);

  view.run('devices[0].info.wifi = { ap: false, ip: "192.168.4.2", channel: 6, rssi: -40, phy: 5, he20: false }; render()');
  assert.match(view.root.innerHTML, /PHY（诊断）<\/dt><dd>5<\/dd>/);
  assert.match(view.root.innerHTML, /Wi-Fi 6 HE20<\/dt><dd>未协商<\/dd>/);

  view.run('devices[0].info.wifi = { ap: false, ip: "192.168.4.2", channel: 6, rssi: -40, phy: 6 }; render()');
  assert.match(view.root.innerHTML, /Wi-Fi 6 HE20<\/dt><dd>未报告<\/dd>/);
  assert.doesNotMatch(view.root.innerHTML, /Wi-Fi 6 HE20<\/dt><dd>已协商<\/dd>/);

  view.run('devices[0].info.wifi = { ap: true, ip: "192.168.4.1", channel: 6, rssi: -40, phy: -1, he20: null }; render()');
  assert.match(view.root.innerHTML, /Wi-Fi 6 HE20<\/dt><dd>未报告<\/dd>/);
});

test('wireless tuning lists compatible peers and explains blockers without sending a switch request', async () => {
  const view = await page();
  const online = { connected: true, host: '192.168.4.2', info: { bandStage: 0, wifi: { ap: false, he20: true, channel: 36 } } };
  view.context.profiles = [
    { ...online, id: 'here', name: 'Main STA' },
    { ...online, id: 'peer', name: 'Peer STA' },
    { ...online, id: 'ap', name: 'Bench AP', info: { ...online.info, wifi: { ...online.info.wifi, ap: true } } },
    { ...online, id: 'uart', name: 'UART C5', adapter: 'usb-uart' },
    { ...online, id: 'other', name: 'Occupied C5', sessionActive: true },
    { ...online, id: 'pins', name: 'Configured C5' },
  ];
  const requests: string[] = [];
  view.context.fetch = async (url: string) => { requests.push(url); throw new Error('Unexpected request'); };
  view.run('devices = profiles; sessions.here = { id: "owner" }; details.set("pins", { pins: [{ protocol: 1, count: 2 }] }); statusFreshUntil.set("pins", Date.now() + 60000); route = parseRoute("#/devices/here/wifi"); render()');
  assert.match(view.root.innerHTML, /可选择 1 台候选设备/);
  assert.match(view.root.innerHTML, /<option value="peer">Peer STA · 信道 36 · 引脚待核查/);
  for (const id of ['ap', 'uart', 'other', 'pins']) assert.doesNotMatch(view.root.innerHTML, new RegExp(`<option value="${id}">`));
  for (const reason of ['需要已协商 Wi-Fi 6 HE20 的 STA', '需先停止调试适配器', '会话由其他客户端持有', '需先释放 SWD 引脚']) assert.ok(view.root.innerHTML.includes(reason));
  view.run('statusFreshUntil.set("pins", 0); render()');
  assert.match(view.root.innerHTML, /<option value="pins">Configured C5 · 信道 36 · 引脚待核查/);
  view.run('devices[0].info = { ...devices[0].info, bandStage: 1 }; render()');
  assert.match(view.root.innerHTML, /当前设备需读到当前信道，且协商处于空闲状态/);
  assert.match(view.root.innerHTML, /data-form="band"><fieldset disabled/);
  assert.deepEqual(requests, []);
});

test('saved C5 session survives a temporary validation failure for a later retry', async () => {
  const saved = JSON.stringify({ 'c5-probe': { id: 'session-1', deviceId: 'c5-probe', deadline: 4102444800000 } });
  const view = await page(saved);
  assert.equal(view.run('sessions["c5-probe"].id'), 'session-1');
  assert.deepEqual(JSON.parse(view.storage.get('tetherbench.c5.sessions')!), JSON.parse(saved));
  assert.match(view.document.getElementById('c5-notice').textContent, /暂时无法验证/);
  assert.match(view.document.getElementById('c5-notice').textContent, /已保留标识/);
});

test('Gateway timeout on a mutation reports an unknown result and is not automatically replayed', async () => {
  let requests = 0;
  let timeoutError: Error = new Error('initial');
  const view = await page(null, { fetch: async () => { requests++; throw timeoutError; } });
  requests = 0;
  timeoutError = view.run('Object.assign(new Error("deadline"), { name: "TimeoutError" })');
  const error = await view.run('api("/api/v1/c5/probe/dap", "POST", { data: "00" })').then(() => null, (value: Error & { code: string }) => value);
  assert.equal(error.code, 'gateway_timeout');
  assert.match(error.message, /操作结果可能未知/);
  assert.equal(requests, 1);
});

test('a Gateway epoch change aborts OTA upload and immediately releases its device lock', async () => {
  let xhr: any;
  class PendingXhr {
    upload = {};
    aborted = false;
    onabort?: () => void;
    constructor() { xhr = this; }
    open() {}
    setRequestHeader() {}
    send() {}
    abort() { this.aborted = true; this.onabort?.(); }
  }
  const view = await page(null, { XMLHttpRequest: PendingXhr });
  view.run('simulationOnly = true; gatewayOnline = true; sessions.a = { id: "owner", deviceId: "a", deadline: 4102444800000 }; devices = [{ id: "a", name: "A", connected: true, host: "192.168.4.2", info: { id: "c5-001122334455", allowedPins: 0 }, sessionActive: true, ota: null }]; route = parseRoute("#/devices/a/ota"); render()');

  const mutation = view.run('mutate(() => upload("a", "ota", new Blob(["image"])), ["a"])');
  assert.equal(view.run('operations.has("a")'), true);
  view.run('advanceGatewayEpoch()');
  await mutation;

  assert.equal(xhr.aborted, true);
  assert.equal(view.run('operations.has("a") || isBusy("a")'), false);
  assert.match(view.run('uploads.get("a:ota").message'), /Gateway 已切换，OTA 上传已中止，设备接收结果未知/);
  assert.match(view.run('uploads.get("a:ota").message'), /先读取设备 OTA 状态/);
  assert.match(view.document.getElementById('c5-notice').textContent, /Gateway 已切换，OTA 上传已中止，设备接收结果未知/);
  assert.match(view.document.getElementById('c5-notice').textContent, /先读取设备 OTA 状态/);
  assert.match(view.document.getElementById('c5-notice').textContent, /重新选择相同 manifest 和镜像/);
});

test('invalid JSON from a mutating Gateway response preserves the unknown-result recovery guidance', async () => {
  let requests = 0;
  const view = await page(null, { fetch: async () => { requests++; return { ok: true, status: 200, json: async () => { throw new SyntaxError('invalid JSON'); } }; } });
  requests = 0;
  const error = await view.run('api("/api/v1/c5/probe/dap", "POST", { data: "00" })').then(() => null, (value: Error & { code: string }) => value);
  assert.equal(error.code, 'invalid_response');
  assert.match(error.message, /HTTP 200/);
  assert.match(error.message, /操作结果可能未知/);
  assert.equal(requests, 1);
});

test('OTA timeout tells the operator to read status and retry the same files for checkpoint resume', async () => {
  class TimeoutXhr {
    upload = {};
    ontimeout?: () => void;
    open() {}
    setRequestHeader() {}
    send() { Promise.resolve().then(() => this.ontimeout?.()); }
  }
  const view = await page(null, { XMLHttpRequest: TimeoutXhr });
  view.run('route = parseRoute("#/devices/c5-probe/ota")');
  view.run('sessions["c5-probe"] = { id: "session-1", deviceId: "c5-probe", deadline: 123456 }');
  const error = await view.run('upload("c5-probe", "ota", new Blob(["manifest", "image"]))').then(() => null, (value: Error) => value);
  assert.match(error.message, /OTA 上传超时，设备接收结果未知/);
  assert.match(error.message, /先读取设备 OTA 状态/);
  assert.match(error.message, /重新选择相同 manifest 和镜像/);
  assert.match(view.document.getElementById('upload-state').textContent, /相同 manifest 和镜像/);
});

test('target OTA timeout is reported in its own recovery panel', async () => {
  const requests: TimeoutXhr[] = [];
  class TimeoutXhr {
    upload = {};
    headers: Record<string, string> = {};
    url = '';
    ontimeout?: () => void;
    constructor() { requests.push(this); }
    open(_method: string, url: string) { this.url = url; }
    setRequestHeader(name: string, value: string) { this.headers[name] = value; }
    send() { Promise.resolve().then(() => this.ontimeout?.()); }
  }
  const view = await page(null, { XMLHttpRequest: TimeoutXhr });
  view.run('route = parseRoute("#/devices/c5-probe/ota")');
  view.run('sessions["c5-probe"] = { id: "session-1", deviceId: "c5-probe", deadline: 123456 }');
  const error = await view.run('upload("c5-probe", "target-ota", new Blob(["package"]), 3)').then(() => null, (value: Error) => value);
  assert.match(error.message, /OTA 上传超时，设备接收结果未知/);
  assert.match(error.message, /先读取目标 OTA 状态/);
  assert.equal(view.document.getElementById('target-upload-state').textContent, error.message);
  assert.equal(view.document.getElementById('upload-state').textContent, undefined);
  assert.equal(requests[0].url, '/api/v1/c5/c5-probe/target-ota');
  assert.equal(requests[0].headers['X-TetherBench-Protocol'], 'spi');
});

test('C5 OTA upload rejects an incomplete HTTP 200 state before caching it', async () => {
  for (const responseText of ['{}', JSON.stringify({ jobId: '7', phase: 1, received: 1, checkpoint: 0, total: 288, pendingBoot: false })]) {
    class Xhr {
      upload = {};
      status = 200;
      responseText = responseText;
      open() {}
      setRequestHeader() {}
      send() { Promise.resolve().then(() => this.onload?.()); }
      onload?: () => void;
    }
    const view = await page(null, { XMLHttpRequest: Xhr, fetch: async (url) => ({ ok: true, json: async () => url === '/api/v1/c5' ? { devices: [] } : { portOpen: false, port: null, linkState: 'unchecked', ap: null } }) });
    view.context.File = File;
    view.context.manifest = new File([new Uint8Array(176)], 'manifest.bin');
    view.context.image = new File([new Uint8Array(288)], 'image.bin');
    view.context.FormData = class { get(name: string) { return name === 'manifest' ? view.context.manifest : name === 'image' ? view.context.image : null; } };
    view.run('sessions.probe = { id: "owner", deviceId: "probe", deadline: 4102444800000 }; devices = [{ id: "probe", name: "C5", connected: true, host: "192.168.4.2", info: { id: "c5-001122334455", allowedPins: 0 }, sessionActive: true, ota: null }]; route = parseRoute("#/devices/probe/ota"); render()');
    const form = new view.Element('FORM'); form.dataset.form = 'ota';
    await view.root.listeners.get('submit')({ target: form, preventDefault() {} });
    assert.equal(view.run('devices[0].ota'), null);
    assert.equal(view.run('details.size'), 0);
    assert.match(view.document.getElementById('c5-notice').textContent, /结果未知/);
  }
});

test('target OTA state stays with its protocol after UART is released and SPI is configured', async () => {
  const pins = [{ protocol: 2, count: 2, hz: 115200, pins: [8, 9] }];
  const uart = targetInfo('UART board', targetOta(4, '11'));
  const spi = targetOta(4, '22');
  const view = await page(null, { fetch: async (url, init) => {
    if (url === '/api/v1/c5/probe/target-ota/info') return { ok: true, json: async () => uart };
    if (url === '/api/v1/c5/probe/target-ota/status') return { ok: true, json: async () => spi };
    if (url === '/api/v1/c5/probe/pins') {
      const body = JSON.parse(String(init?.body));
      for (let index = pins.length - 1; index >= 0; index--) if (pins[index].protocol === body.protocol) pins.splice(index, 1);
      if (body.pins.length) pins.push({ protocol: body.protocol, count: body.pins.length, hz: body.hz, pins: body.pins });
      return { ok: true, json: async () => ({}) };
    }
    if (url === '/api/v1/c5/probe') return { ok: true, json: async () => ({ info: { id: 'c5-001122334455', allowedPins: 0x1f00 }, ota: null, pins }) };
    if (url === '/api/v1/c5') return { ok: true, json: async () => ({ devices: [{ id: 'probe', name: 'C5', connected: true, host: '192.168.4.2', info: { id: 'c5-001122334455', allowedPins: 0x1f00 }, sessionActive: true, ota: null }] }) };
    return { ok: true, json: async () => url === '/api/v1/p4' ? { ports: [], truncated: false } : { portOpen: false, port: null, linkState: 'unchecked', ap: null } };
  } });
  view.run('gatewayOnline = true; devices = [{ id: "probe", name: "C5", connected: true, host: "192.168.4.2", info: { id: "c5-001122334455", allowedPins: 0x1f00 }, sessionActive: true, ota: null }]; sessions.probe = { id: "owner", deviceId: "probe", deadline: 4102444800000 }; route = parseRoute("#/devices/probe/ota"); drafts.set(JSON.stringify(route), { "target-protocol": "2" }); render()');
  async function click(action: string, protocol?: string) {
    const button = new view.Element('BUTTON'); button.dataset.action = action;
    if (protocol) button.dataset.protocol = protocol;
    await view.root.listeners.get('click')({ target: button });
  }
  async function navigate(hash: string) {
    view.context.location.hash = hash;
    await view.run('navigate()');
    const activeNames = new Set([...String(view.root.innerHTML).matchAll(/\bname="([^"]+)"/g)].map((match) => match[1]));
    view.root.fields = view.root.fields.filter((field: any) => !field.name || activeNames.has(field.name));
  }
  await click('target-ota/info');
  assert.equal(view.run('targetInfos.get("probe:2").boardId'), 'UART board');
  await navigate('#/devices/probe/pins');
  await click('disable', '2');
  const values: Record<string, string> = { 'pin-3-0': '8', 'pin-3-1': '9', 'pin-3-2': '10', 'pin-3-3': '11', 'hz-3': '1000000' };
  view.context.FormData = class { get(name: string) { return values[name] ?? null; } };
  const form = new view.Element('FORM'); form.dataset.form = 'pins'; form.dataset.protocol = '3';
  await view.root.listeners.get('submit')({ target: form, preventDefault() {} });
  assert.deepEqual(pins.map(({ protocol }) => protocol), [3]);
  await navigate('#/devices/probe/ota');
  view.root.fields.find((field: any) => field.name === 'target-protocol').value = '3';
  await click('target-ota/status');
  assert.equal(view.run('targetUpdates.get("probe:3").jobId'), '22');
  assert.equal(view.run('targetInfos.get("probe:2").boardId'), 'UART board');
  assert.equal(view.run('targetInfos.has("probe:3")'), false);
  assert.doesNotMatch(view.root.innerHTML, /UART board/);
  assert.match(view.root.innerHTML, /<dt>任务<\/dt><dd>22<\/dd>/);
  assert.match(view.root.innerHTML, /<dt>当前目标版本<\/dt><dd>confirmed<\/dd>/);
  assert.match(view.root.innerHTML, /<dt>阶段<\/dt><dd>已确认<\/dd>/);
});

test('legal prototype-shaped device IDs do not create phantom sessions or transports', async () => {
  const view = await page();
  view.run('devices = ["constructor", "toString"].map(id => ({ id, name: id, connected: true, host: "192.168.4.2", info: { id, allowedPins: 0 }, sessionActive: false, ota: null })); route = parseRoute("#/devices/constructor/overview"); render()');
  assert.equal(view.run('Object.getPrototypeOf(sessions)'), null);
  assert.equal(view.run('Object.getPrototypeOf(transports)'), null);
  for (const id of ['constructor', 'toString']) {
    assert.equal(view.run(`sessions[${JSON.stringify(id)}]`), undefined);
    assert.equal(view.run(`transportFor(${JSON.stringify(id)})`), 'wifi');
  }
  assert.match(view.root.innerHTML, /data-action="acquire"/);
  assert.doesNotMatch(view.root.innerHTML, /data-action="release"/);
  assert.doesNotMatch(view.root.innerHTML, /本页持有会话/);
});

test('acknowledged OTA state replaces stale device and detail state before status refresh', async () => {
  const view = await page();
  const old = { jobId: '1', phase: 1, received: 16384, checkpoint: 16384, total: 32768, pendingBoot: false };
  const verified = { jobId: '2', phase: 2, received: 32768, checkpoint: 32768, total: 32768, pendingBoot: false };
  view.run('devices = [{ id: "c5", ota: ' + JSON.stringify(old) + ' }]; details.set("c5", { info: {}, ota: ' + JSON.stringify(old) + ', pins: [] }); cacheOta("c5", ' + JSON.stringify(verified) + ')');
  assert.deepEqual(JSON.parse(JSON.stringify(view.run('devices[0].ota'))), verified);
  assert.deepEqual(JSON.parse(JSON.stringify(view.run('details.get("c5").ota'))), verified);
});

for (const id of ['constructor', 'toString']) test(`profile ${id} uses Wi-Fi and owns only its acquired session`, async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const device = { id, name: id, host: '192.168.4.2', connected: true, info: { id: 'c5-probe' }, sessionActive: false };
  const session = { id: 'owner-' + id, deviceId: id, deadline: 4102444800000 };
  const view = await page(null, { fetch: async (url, init) => {
    requests.push({ url, init });
    const data = url === '/api/v1/c5' ? { devices: [device] }
      : url.endsWith('/session') && init?.method === 'POST' ? session : {};
    return { ok: true, json: async () => data };
  } });
  view.context.profileId = id;
  view.run('location.hash = "#/devices/" + profileId + "/overview"; route = parseRoute(location.hash); render()');
  assert.equal(view.run('transportFor(profileId)'), 'wifi');
  assert.equal(view.run('sessions[profileId]'), undefined);
  assert.match(view.root.innerHTML, /data-action="acquire"/);
  assert.doesNotMatch(view.root.innerHTML, /本页持有会话/);
  requests.length = 0;
  const acquire = new view.Element('BUTTON'); acquire.dataset.action = 'acquire';
  await view.root.listeners.get('click')({ target: acquire });
  assert.equal(view.run('sessions[profileId].id'), session.id);
  assert.match(view.root.innerHTML, /data-action="release"/);
  const release = new view.Element('BUTTON'); release.dataset.action = 'release';
  await view.root.listeners.get('click')({ target: release });
  assert.equal(view.run('sessions[profileId]'), undefined);
  assert.match(view.root.innerHTML, /data-action="acquire"/);
  const mutations = requests.filter(({ init }) => init?.method === 'POST' || init?.method === 'DELETE');
  assert.deepEqual(mutations.map(({ url, init }) => [url, init?.method]), [
    ['/api/v1/c5/' + id + '/session', 'POST'], ['/api/v1/c5/' + id + '/session/' + session.id, 'DELETE'],
  ]);
  for (const { init } of mutations) assert.equal((init?.headers as Record<string, string>)['X-TetherBench-Transport'], 'wifi');
  assert.equal((mutations[0].init?.headers as Record<string, string>)['X-TetherBench-Session'], undefined);
  assert.equal((mutations[1].init?.headers as Record<string, string>)['X-TetherBench-Session'], session.id);
});

test('an unread C5 OTA state is not presented as a failed update', async () => {
  const view = await page();
  view.run('devices = [{ id: "probe", name: "C5", connected: false, ota: null }]; route = parseRoute("#/devices/probe/ota"); render()');
  assert.match(view.root.innerHTML, /设备更新状态[\s\S]*?阶段<\/dt><dd>尚未读取<\/dd>/);
  assert.doesNotMatch(view.root.innerHTML, /阶段<\/dt><dd>失败<\/dd>/);
});

test('changing the target link after releasing UART keeps SPI status separate from UART capabilities', async () => {
  const device = { id: 'probe', name: 'C5', host: '192.168.4.2', connected: true, info: { id: 'c5-probe' } };
  const empty = { jobId: '0', phase: 0, bootResult: 0, received: 0, checkpoint: 0, total: 0, rollbackIndex: '0', activeVersion: '' };
  const spiState = { jobId: '77', phase: 5, bootResult: 0, received: 16, checkpoint: 8, total: 64, rollbackIndex: '1', activeVersion: '1.0' };
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const view = await page(null, { fetch: async (url, init) => {
    requests.push({ url, init });
    const data = url === '/api/v1/c5' ? { devices: [device] }
      : url.endsWith('/target-ota/info') ? { boardId: 'UART-only-board', bootloaderVersion: 'uart-boot', capabilities: 255, maxImageLength: 4096, maxChunk: 983, status: empty }
      : url.endsWith('/target-ota/status') ? spiState : { info: device.info, ota: null, pins: [] };
    return { ok: true, json: async () => data };
  } });
  view.run('sessions.probe = { id: "owner", deadline: 4102444800000 }; location.hash = "#/devices/probe/ota"; route = parseRoute(location.hash); render()');
  const action = async (name: string, protocol?: string) => {
    const button = new view.Element('BUTTON'); button.dataset.action = name; button.dataset.protocol = protocol;
    await view.root.listeners.get('click')({ target: button });
  };
  await action('target-ota/info');
  assert.match(view.root.innerHTML, /UART-only-board/);
  view.context.location.hash = '#/devices/probe/pins'; await view.run('navigate()');
  await action('disable', '2');
  view.context.location.hash = '#/devices/probe/ota'; await view.run('navigate()');
  const selector = view.root.fields.find((field: any) => field.name === 'target-protocol');
  selector.value = '3';
  await view.root.listeners.get('change')({ target: selector });
  assert.doesNotMatch(view.root.innerHTML, /UART-only-board|uart-boot/);
  await action('target-ota/status');
  assert.doesNotMatch(view.root.innerHTML, /UART-only-board|uart-boot/);
  assert.match(view.root.innerHTML, /阶段<\/dt><dd>已中止<\/dd>/);
  assert.equal(view.run('targetUpdates.get("probe:3").jobId'), '77');
  assert.equal(view.run('targetInfos.get("probe:2").boardId'), 'UART-only-board');
  for (const [suffix, protocol] of [['info', 2], ['status', 3]]) {
    const request = requests.find(({ url }) => url.endsWith('/target-ota/' + suffix));
    assert.equal(JSON.parse(String(request?.init?.body)).protocol, protocol);
  }
});

test('target OTA upload reports terminal states without offering another activation', async (t) => {
  for (const [phase, bootResult, text] of [[2, 0, '校验完成'], [4, 2, '已确认'], [5, 0, '已中止'], [6, 3, '已回滚']] as const) {
    await t.test(text, async () => {
      const state = { jobId: '77', phase, bootResult, received: phase === 5 ? 16 : 64, checkpoint: phase === 5 ? 8 : 64, total: 64, rollbackIndex: '1', activeVersion: '1.0' };
      let sends = 0;
      class ResponseXhr {
        upload = {}; status = 200; responseText = JSON.stringify(state); onload?: () => void;
        open() {} setRequestHeader() {}
        send() { sends++; Promise.resolve().then(() => this.onload?.()); }
      }
      const view = await page(null, { XMLHttpRequest: ResponseXhr });
      view.context.File = Blob;
      view.context.FormData = class { get(name: string) { return name === 'target-protocol' ? '3' : new Blob([new Uint8Array(185)]); } };
      view.run('devices = [{ id: "probe", name: "C5", connected: false, ota: null }]; sessions.probe = { id: "owner", deadline: 4102444800000 }; location.hash = "#/devices/probe/ota"; route = parseRoute(location.hash)');
      const form = new view.Element('FORM'); form.dataset.form = 'target-ota';
      await view.root.listeners.get('submit')({ target: form, preventDefault() {} });
      assert.equal(sends, 1);
      assert.equal(view.run('targetUpdates.get("probe:3").phase'), phase);
      assert.match(view.run('uploads.get("probe:target-ota").message'), new RegExp(text));
      assert.match(view.run('activity[0].message'), new RegExp(text));
      if (phase !== 2) assert.doesNotMatch(view.run('activity[0].message'), /激活|校验完成/);
    });
  }
});

test('a rejected OTA upload preserves the Gateway error code and explains ownership in the console', async () => {
  class RejectedUpload {
    upload = {}; status = 409; onload?: () => void;
    responseText = JSON.stringify({ error: { code: 'session_expired', sessionReason: 'owner_mismatch', message: 'Session rejected.' } });
    open() {} setRequestHeader() {} send() { this.onload?.(); }
  }
  const view = await page(null, { XMLHttpRequest: RejectedUpload });
  view.run('sessions.probe = { id: "owner" }; route = parseRoute("#/devices/probe/ota")');
  await view.run('mutate(() => upload("probe", "ota", new Blob(["image"])), ["probe"])');
  assert.equal(view.run('sessions.probe'), undefined);
  assert.match(view.run('activity[0].message'), /属于其他持有者.*HTTP 409 · session_expired/);
  assert.match(view.run('uploads.get("probe:ota").message'), /先读取设备 OTA 状态/);
});

test('malformed OTA responses preserve unknown-outcome recovery guidance without replay', async (t) => {
  for (const endpoint of ['ota', 'target-ota']) for (const [status, responseText] of [[200, '{'], [200, '{}'], [200, 'null'], [502, '{}']] as const) {
    await t.test(`${endpoint} HTTP ${status} ${responseText}`, async () => {
      let sends = 0;
      class ResponseXhr {
        upload = {}; status = status; responseText = responseText; onload?: () => void;
        open() {} setRequestHeader() {}
        send() { sends++; Promise.resolve().then(() => this.onload?.()); }
      }
      const view = await page(null, { XMLHttpRequest: ResponseXhr });
      view.run('sessions.probe = { id: "owner" }; route = parseRoute("#/devices/probe/ota")');
      const error = await view.run(`upload("probe", "${endpoint}", new Blob(["image"]), 3)`).then(() => null, (error: Error) => error);
      assert.match(error.message, /设备接收结果未知/);
      assert.match(error.message, endpoint === 'ota' ? /先读取设备 OTA 状态/ : /先读取目标 OTA 状态/);
      assert.equal(sends, 1);
      assert.equal(view.run(`uploads.get("probe:${endpoint}").progress`), 0);
    });
  }
});

test('console runs different devices concurrently and keeps shared operations exclusive', async () => {
  const view = await page();
  const a = deferred<void>(), b = deferred<void>();
  Object.assign(view.context, { gateA: a.promise, gateB: b.promise, started: [] });
  const first = view.run('mutate(async () => { started.push("a"); await gateA; }, ["a"])');
  const second = view.run('mutate(async () => { started.push("b"); await gateB; }, ["b"])');
  try {
    await view.run('mutate(async () => { started.push("duplicate"); }, ["a"])');
    await view.run('mutate(async () => { started.push("shared"); }, [""])');
    assert.deepEqual(Array.from(view.context.started), ['a', 'b']);
    assert.equal(view.run('isBusy("a") && isBusy("b") && !isBusy("c")'), true);
  } finally { a.resolve(); b.resolve(); await Promise.all([first, second]); }
  assert.equal(view.run('operations.size'), 0);
  view.run('operations.add("")');
  await view.run('mutate(async () => { started.push("blocked-by-shared"); }, ["c"])');
  assert.deepEqual(Array.from(view.context.started), ['a', 'b']);
});

test('an old device failure clears only its original session after navigation', async () => {
  const view = await page(), gate = deferred<void>();
  view.context.gate = gate.promise;
  view.run('sessions = { a: { id: "owner-a", deviceId: "a", deadline: 4102444800000 }, b: { id: "owner-b", deviceId: "b", deadline: 4102444800000 } }; location.hash = "#/devices/a/debug"; route = parseRoute(location.hash)');
  const first = view.run('mutate(async () => { await gate; throw Object.assign(new Error("expired a"), { code: "session_expired" }); }, ["a"])');
  view.run('location.hash = "#/devices/b/debug"; route = parseRoute(location.hash)');
  const text = new view.Element('TEXTAREA', { name: 'dap-data' }); text.value = '00 f1'; view.root.fields = [text];
  gate.resolve(); await first;
  assert.equal(view.run('sessions.a'), undefined);
  assert.equal(view.run('sessions.b.id'), 'owner-b');
  assert.equal(view.root.fields.find((field: any) => field.name === 'dap-data').value, '00 f1');
});

test('a paired operation failure cannot attribute an expired peer session to the other device', async () => {
  const view = await page();
  view.run('sessions = { a: { id: "owner-a", deviceId: "a", deadline: 4102444800000 }, b: { id: "owner-b", deviceId: "b", deadline: 4102444800000 } }');
  await view.run('mutate(async () => { throw Object.assign(new Error("peer expired"), { code: "session_expired" }); }, ["a", "b"])');
  assert.equal(view.run('sessions.a.id'), 'owner-a');
  assert.equal(view.run('sessions.b.id'), 'owner-b');
});

test('session renewal continues across ticks while another renewal and the P4 refresh stall', async () => {
  const pending = deferred<unknown>(), p4 = deferred<unknown>(), requests: string[] = [];
  let running = false;
  const session = (id: string) => ({ id: 'owner-' + id, deviceId: id, deadline: 4102444800000 });
  const profiles = ['a', 'b', 'c'].map((id) => ({ id, name: id, connected: false }));
  const view = await page(null, { fetch: async (url) => {
    if (running) requests.push(url);
    if (running && url === '/api/v1/p4/status') return p4.promise;
    if (running && url.includes('/b/session/')) return pending.promise;
    return { ok: true, json: async () => url.includes('/c/session/') ? session('c') : { devices: profiles } };
  } });
  view.context.saved = Object.fromEntries(['a', 'b', 'c'].map((id) => [id, session(id)]));
  view.run('sessions = saved; operations.add("a")'); running = true;
  const timers: Array<{ callback: () => Promise<void>; delay: number }> = [];
  view.context.setTimeout = (callback: () => Promise<void>, delay: number) => timers.push({ callback, delay });
  const refresh = view.run('refreshPeriodically()'), renewal = view.run('tick()');
  await new Promise((resolve) => setImmediate(resolve));
  try {
    assert.ok(requests.some((url) => url.includes('/b/session/')));
    assert.ok(requests.some((url) => url.includes('/c/session/')));
    assert.equal(requests.some((url) => url.includes('/a/session/')), false);
    assert.ok(requests.includes('/api/v1/p4/status'));
    assert.equal(timers.length, 1);
    assert.equal(timers[0]!.delay, 20000);
    await timers[0]!.callback();
    assert.equal(requests.filter((url) => url.includes('/b/session/')).length, 1);
    assert.equal(requests.filter((url) => url.includes('/c/session/')).length, 2);
    view.run('sessions.b = { id: "replacement-b", deviceId: "b", deadline: 4102444800000 }');
  } finally {
    pending.resolve({ ok: true, json: async () => session('b') });
    p4.resolve({ ok: true, json: async () => ({ portOpen: false, linkState: 'unchecked' }) });
    await Promise.all([refresh, renewal]);
  }
  assert.equal(view.run('sessions.b.id'), 'replacement-b');
  assert.equal(view.run('sessions.c.id'), 'owner-c');
});

test('a hidden console keeps leases alive and refreshes device controls when visible again', async () => {
  const requests: string[] = [];
  const session = { id: 'owner', deviceId: 'probe', deadline: 4102444800000 };
  const probe = { id: 'probe', name: 'Probe', host: '192.168.4.2', connected: true, info: { id: 'c5-probe' }, sessionActive: true };
  const view = await page(null, { fetch: async (url) => {
    requests.push(url);
    const data = url === '/api/v1/c5' ? { devices: [probe] }
      : url.endsWith('/renew') ? session : { ports: [], truncated: false };
    return { ok: true, json: async () => data };
  } });
  view.context.session = session;
  view.run('sessions.probe = session; location.hash = "#/devices/probe/debug"; route = parseRoute(location.hash); render()');
  assert.doesNotMatch(view.root.innerHTML, /<fieldset disabled/);

  requests.length = 0;
  view.document.hidden = true;
  await view.run('tick()');
  assert.deepEqual(requests, ['/api/v1/c5/probe/session/owner/renew']);

  probe.connected = false;
  view.document.hidden = false;
  view.document.listeners.get('visibilitychange')();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(requests, ['/api/v1/c5/probe/session/owner/renew', '/api/v1/c5', '/api/v1/p4/status']);
  assert.match(view.root.innerHTML, /离线/);
  assert.match(view.root.innerHTML, /<fieldset disabled/);
  assert.equal(view.run('sessions.probe.id'), 'owner');
});

test('OTA progress and recovery stay with the uploading device after navigation', async () => {
  let xhr: any;
  class PendingXhr {
    upload: { onprogress?: (event: unknown) => void } = {};
    ontimeout?: () => void;
    constructor() { xhr = this; }
    open() {}
    setRequestHeader() {}
    send() {}
  }
  const view = await page(null, { XMLHttpRequest: PendingXhr });
  view.run('sessions.a = { id: "a", deviceId: "a", deadline: 4102444800000 }; route = parseRoute("#/devices/a/ota")');
  const result = view.run('upload("a", "ota", new Blob(["image"]))').catch((error: Error) => error);
  view.run('route = parseRoute("#/devices/b/ota")');
  view.document.getElementById('upload-state').textContent = 'b is idle';
  xhr.upload.onprogress({ loaded: 5, total: 10, lengthComputable: true });
  assert.equal(view.document.getElementById('upload-state').textContent, 'b is idle');
  assert.equal(view.run('uploads.get("a:ota").progress'), 50);
  xhr.ontimeout(); await result;
  assert.equal(view.document.getElementById('upload-state').textContent, 'b is idle');
  assert.match(view.run('uploads.get("a:ota").message'), /OTA 上传超时/);
  view.run('devices = [{ id: "a", name: "A", connected: false }]; route = parseRoute("#/devices/a/ota"); render()');
  assert.match(view.root.innerHTML, /OTA 上传超时/);
  assert.match(view.root.innerHTML, /id="upload-progress"[^>]*value="50"/);
});

test('a rejected transport change restores the previous route and its visible selection', async () => {
  let attempts = 0;
  const view = await page(null, { fetch: async (url) => {
    if (url.endsWith('/refresh')) { attempts++; throw new Error('offline'); }
    return { ok: true, json: async () => ({ devices: [{ id: 'a', name: 'A', connected: false }] }) };
  } });
  view.run('route = parseRoute("#/devices/a/debug"); location.hash = "#/devices/a/debug"');
  const select = new view.Element('SELECT', { name: 'c5-transport' });
  select.dataset.transportId = 'a'; select.value = 'p4-peer'; view.root.fields = [select];
  await view.root.listeners.get('change')({ target: select });
  assert.equal(attempts, 1);
  assert.equal(view.run('transportFor("a")'), 'wifi');
  assert.equal(view.root.fields.find((field: any) => field.name === 'c5-transport').value, 'wifi');
  view.run('operations.add("a")'); select.value = 'p4-local';
  await view.root.listeners.get('change')({ target: select });
  assert.equal(attempts, 1); assert.equal(select.value, 'wifi');
});

test('a transport failure after navigation cannot restore an optimistic route from a page draft', async () => {
  const gate = deferred<void>();
  const view = await page(null, { fetch: async (url) => {
    if (url.endsWith('/refresh')) { await gate.promise; throw new Error('route unavailable'); }
    return { ok: true, json: async () => ({ devices: [{ id: 'a', name: 'A', connected: false }] }) };
  } });
  view.run('route = parseRoute("#/devices/a/debug"); location.hash = "#/devices/a/debug"; drafts.set(JSON.stringify(parseRoute("#/devices/a/ota")), { "c5-transport": "p4-peer" })');
  const select = new view.Element('SELECT', { name: 'c5-transport' });
  select.dataset.transportId = 'a'; select.value = 'p4-peer'; view.root.fields = [select];
  const operation = view.root.listeners.get('change')({ target: select });
  try {
    assert.equal(view.run('transportFor("a")'), 'p4-peer');
    view.context.location.hash = '#/devices/a/ota';
    await view.run('navigate()');
    assert.equal(view.root.fields.find((field: any) => field.name === 'c5-transport').value, 'p4-peer');
  } finally { gate.resolve(); await operation; }
  assert.equal(view.run('route.view'), 'ota');
  assert.equal(view.run('transportFor("a")'), 'wifi');
  assert.equal(view.root.fields.find((field: any) => field.name === 'c5-transport').value, 'wifi');
  assert.match(view.root.innerHTML, /value="wifi" selected/);
  assert.equal(view.run('Object.hasOwn(drafts.get(JSON.stringify(route)), "c5-transport")'), false);
});

test('band coordination reserves both devices and supplies an already owned peer session', async () => {
  const gate = deferred<unknown>();
  const bodies: Record<string, string>[] = [];
  const profiles = ['a', 'b'].map((id) => ({ id, name: id, connected: true, info: null }));
  const view = await page(null, { fetch: async (url, init) => {
    if (url.endsWith('/wifi/negotiate')) { bodies.push(JSON.parse(String(init?.body))); return gate.promise; }
    return { ok: true, json: async () => ({ devices: profiles }) };
  } });
  view.context.FormData = class { get() { return 'b'; } };
  view.run('sessions = { a: { id: "owner-a", deviceId: "a", deadline: 4102444800000 }, b: { id: "owner-b", deviceId: "b", deadline: 4102444800000 } }; route = parseRoute("#/devices/a/wifi")');
  const form = new view.Element('FORM'); form.dataset.form = 'band';
  const operation = view.root.listeners.get('submit')({ target: form, preventDefault() {} });
  try {
    assert.equal(view.run('isBusy("a") && isBusy("b") && !isBusy("c")'), true);
    assert.equal(bodies[0]?.peerSessionId, 'owner-b');
  } finally {
    gate.resolve({ ok: true, json: async () => ({ channel: 36, score: { current: 20, candidate: 40 } }) });
    await operation;
  }
  assert.equal(view.run('operations.size'), 0);
});
