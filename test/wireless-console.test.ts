import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';
import * as model from '../apps/console/control-model.ts';
import { deviceConnectionState, renderChainDashboard } from '../apps/console/chain-dashboard.ts';

const source = (await readFile(new URL('../build/console/wireless.js', import.meta.url), 'utf8')).replace(/^import[^\n]+\n/gm, '');

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function page(savedSessions: string | null = null, options: { fetch?: (url: string, init?: RequestInit) => Promise<unknown>; XMLHttpRequest?: new () => unknown } = {}) {
  const elements = new Map<string, any>(), state: { reduced: boolean; animations: any[]; cancelledAnimations: number } = { reduced: false, animations: [], cancelledAnimations: 0 };
  const storage = new Map<string, string>(savedSessions ? [['tetherbench.c5.sessions', savedSessions]] : []);
  const document: any = { activeElement: null, title: '', hidden: false, listeners: new Map(),
    getElementById(id: string) { if (!elements.has(id)) elements.set(id, new Element('DIV', { id })); return elements.get(id); },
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
  const context: any = vm.createContext({ ...model, deviceConnectionState, renderChainDashboard, Element, document, location: { hash: '#/devices' },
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

test('console stylesheet keeps touch targets, visible focus and reduced motion support', async () => {
  const css = await readFile(new URL('../apps/console/styles.css', import.meta.url), 'utf8');
  assert.match(css, /:focus-visible\s*\{[^}]*outline/);
  assert.match(css, /\[tabindex="-1"\]:focus:not\(:focus-visible\)\s*\{\s*outline:\s*none/);
  assert.doesNotMatch(css, /#device-view-content:focus\s*\{\s*outline:\s*none/);
  assert.match(css, /\.workspace-tabs a\s*\{[^}]*min-height:\s*44px/);
  assert.match(css, /\.sidebar a\s*\{[^}]*min-height:\s*54px/);
  assert.match(css, /@media \(prefers-reduced-motion:\s*reduce\)/);
  assert.match(css, /--accent-gradient:\s*linear-gradient\([^;]*#[0-9a-f]{6}[^;]*#[0-9a-f]{6}/i);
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
  assert.match(view.root.innerHTML, /连接与验收看板/);
  assert.match(view.root.innerHTML, /最近请求成功/);
  assert.equal(view.document.getElementById('service-label').textContent, 'Gateway 已就绪');
  view.context.fetch = async () => { throw new Error('Gateway stopped'); };
  await view.run('refresh().catch(() => {})');
  assert.match(view.root.innerHTML, /最近请求失败/);
  assert.doesNotMatch(view.root.innerHTML, /badge online/);
  assert.equal(view.document.getElementById('service-label').textContent, 'Gateway 未连接');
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
  await view.run('tick()');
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
  assert.throws(() => view.run('decodeScan("0100000001020304050628c601030500000000")'), /扫描响应长度无效/);
});

test('wireless status reads HE20 from the negotiated capability, not the PHY diagnostic value', async () => {
  const view = await page();
  view.run('devices = [{ id: "probe-1", name: "C5", host: null, connected: true, info: { id: "probe-1", version: "test", idf: "6.1.1", allowedPins: 0, freeHeap: 0, minHeap: 0, pendingBoot: false, wifi: { ap: false, ip: "192.168.4.2", channel: 6, rssi: -40, phy: 6, he20: true }, bandStage: 0 }, sessionActive: false, lastSeenAt: null, error: null, ota: null, adapter: null }]; route = parseRoute("#/devices/probe-1/wifi"); render()');
  assert.match(view.root.innerHTML, /PHY（诊断）<\/dt><dd>6<\/dd>/);
  assert.match(view.root.innerHTML, /Wi-Fi 6 HE20<\/dt><dd>已协商<\/dd>/);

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

test('acknowledged OTA state replaces stale device and detail state before status refresh', async () => {
  const view = await page();
  const old = { jobId: '1', phase: 1, received: 16384, checkpoint: 16384, total: 32768, pendingBoot: false };
  const verified = { jobId: '2', phase: 2, received: 32768, checkpoint: 32768, total: 32768, pendingBoot: false };
  view.run('devices = [{ id: "c5", ota: ' + JSON.stringify(old) + ' }]; details.set("c5", { info: {}, ota: ' + JSON.stringify(old) + ', pins: [] }); cacheOta("c5", ' + JSON.stringify(verified) + ')');
  assert.deepEqual(JSON.parse(JSON.stringify(view.run('devices[0].ota'))), verified);
  assert.deepEqual(JSON.parse(JSON.stringify(view.run('details.get("c5").ota'))), verified);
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

test('session renewal reaches other devices while one device is busy or its renewal stalls', async () => {
  const pending = deferred<unknown>(), requests: string[] = [];
  let running = false;
  const session = (id: string) => ({ id: 'owner-' + id, deviceId: id, deadline: 4102444800000 });
  const profiles = ['a', 'b', 'c'].map((id) => ({ id, name: id, connected: false }));
  const view = await page(null, { fetch: async (url) => {
    if (running) requests.push(url);
    if (running && url.includes('/b/session/')) return pending.promise;
    return { ok: true, json: async () => url.includes('/c/session/') ? session('c') : { devices: profiles } };
  } });
  view.context.saved = Object.fromEntries(['a', 'b', 'c'].map((id) => [id, session(id)]));
  view.run('sessions = saved; operations.add("a")'); running = true;
  const renewal = view.run('tick()');
  await new Promise((resolve) => setImmediate(resolve));
  try {
    assert.ok(requests.some((url) => url.includes('/b/session/')));
    assert.ok(requests.some((url) => url.includes('/c/session/')));
    assert.equal(requests.some((url) => url.includes('/a/session/')), false);
    view.run('sessions.b = { id: "replacement-b", deviceId: "b", deadline: 4102444800000 }');
  } finally {
    pending.resolve({ ok: true, json: async () => session('b') }); await renewal;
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
