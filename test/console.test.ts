import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { errorText } from '../apps/console/control-model.ts';
import { createGatewayServer } from '../apps/gateway/server.ts';

const appPath = fileURLToPath(new URL('../build/console/app.js', import.meta.url));
const source = (await readFile(appPath, 'utf8')).replace(/^import[^\n]+\n/gm, '');
type MockEvent = { preventDefault(): void };
type Listener = (event: MockEvent) => unknown;
class Element {
  children: Element[] = [];
  listeners = new Map<string, Listener>();
  attributes = new Map<string, string>();
  textContent = '';
  value = '';
  disabled = false;
  classList = { add() {}, remove() {}, toggle() {} };
  focus(): void {}
  setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
  replaceChildren(): void { this.children = []; }
  append(...items: Element[]): void { this.children.push(...items); }
  addEventListener(event: string, callback: Listener): void { this.listeners.set(event, callback); }
  fire(event: string): unknown { return this.listeners.get(event)?.({ preventDefault() {} }); }
}
function page(base: string, storage = new Map<string, string>(), fetcher: typeof fetch = fetch) {
  const elements = new Map<string, Element>();
  const timers = new Map<number, () => unknown>();
  let nextTimer = 0;
  const body = new Element();
  let focused = body;
  function createElement() {
    const item = new Element();
    item.focus = () => { if (!item.disabled) focused = item; };
    return item;
  }
  const context = vm.createContext({
    HTMLButtonElement: Element, TextEncoder, errorText, Error,
    document: {
      body, createElement,
      get activeElement() {
        if (focused.disabled) focused = body;
        return focused;
      },
      getElementById(id: string) { if (!elements.has(id)) elements.set(id, createElement()); return elements.get(id)!; },
    },
    sessionStorage: { getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) },
    fetch: (path: string, options?: RequestInit) => fetcher(new URL(path, base), options), AbortSignal,
    crypto: { randomUUID },
    setTimeout(fn: () => unknown) { const id = ++nextTimer; timers.set(id, fn); return id; },
    clearTimeout(id: number) { timers.delete(id); },
  });
  vm.runInContext(source, context);
  return { elements, element: (id: string) => elements.get(id)!, timers, storage,
    activeElement: () => focused, ready: () => vm.runInContext('refresh()', context) };
}
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}
async function waitFor(condition: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 20 && !condition(); attempt++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.ok(condition(), message);
}
test('console restores its session, prevents duplicate mutations and clears deleted probes', async () => {
  const server = createGatewayServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + (address as AddressInfo).port;
  try {
    const first = page(base);
    await first.ready();
    await Promise.all([first.element('connect-button').fire('click'), first.element('connect-button').fire('click')]);
    let devices = (await (await fetch(base + '/api/v1/devices')).json()).devices;
    assert.equal(devices.length, 1);
    await Promise.all([first.element('acquire-button').fire('click'), first.element('acquire-button').fire('click')]);
    const id = first.storage.get('tetherbench.session');
    assert.ok(id);
    assert.equal((await (await fetch(base + '/api/v1/health')).json()).sessions, 1);
    const second = page(base, first.storage);
    await second.ready();
    assert.equal(second.element('release-button').disabled, false);
    assert.match(second.element('session-state').textContent, /会话进行中/);
    await fetch(base + '/api/v1/sessions/' + id, { method: 'DELETE' });
    await second.element('exchange-form').fire('submit');
    assert.equal(second.storage.has('tetherbench.session'), false);
    assert.equal(second.element('exchange-button').disabled, true);
    assert.equal(second.element('acquire-button').disabled, false);
    assert.match(second.element('prototype-error').textContent, /会话已失效/);
    await second.element('acquire-button').fire('click');
    assert.ok(second.storage.get('tetherbench.session'));
    await fetch(base + '/api/v1/devices/' + devices[0].id, { method: 'DELETE' });
    await second.ready();
    assert.equal(second.storage.has('tetherbench.session'), false);
    assert.equal(second.storage.has('tetherbench.browserProbe'), false);
    assert.equal(second.element('connect-button').disabled, false);
    assert.equal(second.timers.size, 0);
    await second.element('connect-button').fire('click');
    devices = (await (await fetch(base + '/api/v1/devices')).json()).devices;
    assert.equal(devices.length, 1);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('a missing browser probe stays removed when an older session refresh completes', async () => {
  const device = { id: 'old', name: 'Old probe', capabilities: [], sessionActive: true };
  const session = { id: 'session', deviceId: device.id };
  const storage = new Map([['tetherbench.browserProbe', device.id], ['tetherbench.session', session.id]]);
  const pending = deferred<Response>();
  const started = deferred<void>();
  let refreshing = false;
  const view = page('http://127.0.0.1', storage, async (input) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/health')) return Response.json({ version: 'test' });
    if (path.endsWith('/devices')) return Response.json({ devices: [device] });
    if (path.endsWith('/heartbeat')) return Response.json({ error: { code: 'device_not_found' } }, { status: 404 });
    assert.equal(path, '/api/v1/sessions/session');
    if (!refreshing) return Response.json(session);
    started.resolve();
    return pending.promise;
  });
  await view.ready();
  refreshing = true;
  const refresh = view.element('refresh-button').fire('click');
  await started.promise;
  const [heartbeat] = view.timers.values();
  await heartbeat();
  pending.resolve(Response.json(session));
  await refresh;
  assert.equal(view.element('device-count').textContent, '0 台已连接');
  assert.equal(view.element('session-state').textContent, '当前没有活动会话');
  assert.equal(view.element('connect-button').disabled, false);
  assert.equal(view.element('disconnect-button').disabled, true);
  assert.match(view.element('prototype-error').textContent, /已断开/);
  assert.equal(storage.size, 0);
  assert.equal(view.timers.size, 0);
});

test('a delayed heartbeat cannot schedule a second timer or report failure for a replacement probe', async () => {
  const old = { id: 'old', name: 'Old', capabilities: [], sessionActive: false };
  const replacement = { ...old, id: 'new', name: 'New' };
  const pending = deferred<Response>();
  let devices = [old];
  const view = page('http://127.0.0.1', new Map([['tetherbench.browserProbe', old.id]]), async (input, options) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/health')) return Response.json({ version: 'test' });
    if (path.endsWith('/old/heartbeat')) return pending.promise;
    if (options?.method === 'DELETE') { devices = []; return Response.json({ disconnected: true }); }
    assert.equal(path, '/api/v1/devices');
    if (options?.method === 'POST') { devices = [replacement]; return Response.json(replacement); }
    return Response.json({ devices });
  });
  await view.ready();
  const [heartbeat] = view.timers.values();
  const oldRequest = heartbeat();
  view.element('device-list').children[0].fire('click');
  await view.element('disconnect-button').fire('click');
  await view.element('connect-button').fire('click');
  const replacementTimers = [...view.timers.keys()];
  assert.equal(replacementTimers.length, 1);
  pending.resolve(Response.json({ error: { code: 'device_not_found' } }, { status: 404 }));
  await oldRequest;
  assert.deepEqual([...view.timers.keys()], replacementTimers);
  assert.equal(view.element('announcer').textContent, '浏览器测试探针已连接。');
  assert.equal(view.storage.get('tetherbench.browserProbe'), replacement.id);
});

test('the simulator keeps keyboard focus and checks UTF-8 size before sending', async () => {
  const device = { id: 'probe', name: 'Probe', capabilities: [], sessionActive: false };
  const sent: string[] = [];
  const view = page('http://127.0.0.1', new Map(), async (input, options) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname === '/api/v1/health') return Response.json({ version: 'test' });
    if (pathname === '/api/v1/devices') return Response.json({ devices: [device] });
    if (pathname.endsWith('/exchange')) {
      const { data } = JSON.parse(String(options?.body));
      sent.push(data);
      return Response.json({ data, byteLength: Buffer.byteLength(data) });
    }
    if (pathname.endsWith('/sessions') && options?.method === 'POST') device.sessionActive = true;
    return Response.json({ id: 'session', deviceId: device.id });
  });
  await view.ready();
  const list = view.element('device-list');
  list.children[0].focus();
  list.children[0].fire('click');
  assert.equal(view.activeElement(), list.children[0]);
  view.element('acquire-button').focus();
  await view.element('acquire-button').fire('click');
  const input = view.element('exchange-data');
  assert.equal(view.activeElement(), input);
  const row = list.children[0];
  input.value = '🙂'.repeat(1024) + '汉';
  await view.element('exchange-form').fire('submit');
  assert.equal(sent.length, 0);
  assert.match(view.element('prototype-error').textContent, /4099.*4096/);
  input.value = '🙂'.repeat(1024);
  await view.element('exchange-form').fire('submit');
  assert.deepEqual(sent, [input.value]);
  assert.equal(view.element('prototype-error').textContent, '');
  assert.equal(list.children[0], row, 'sending should reuse the device list');
  assert.equal(row.disabled, false);
  assert.equal(row.getAttribute('aria-pressed'), 'true');
});

test('a device released between reading the session and inventory no longer allows sending', async () => {
  const storage = new Map([['tetherbench.session', 'session']]);
  const view = page('http://127.0.0.1', storage, async (input) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/health')) return Response.json({ version: 'test' });
    if (path.endsWith('/sessions/session')) return Response.json({ id: 'session', deviceId: 'probe' });
    assert.equal(path, '/api/v1/devices');
    return Response.json({ devices: [{ id: 'probe', name: 'Probe', capabilities: [], sessionActive: false }] });
  });
  await view.ready();
  assert.equal(view.element('selected-id').textContent, 'probe');
  assert.equal(view.element('exchange-button').disabled, true);
  assert.equal(view.element('acquire-button').disabled, false);
  assert.equal(storage.has('tetherbench.session'), false);
});

test('a late acquire cannot recreate a session after the browser probe disappears', async () => {
  const acquire = deferred<Response>();
  const device = { id: 'browser', name: 'Browser', capabilities: [], sessionActive: false };
  const view = page('http://127.0.0.1', new Map([['tetherbench.browserProbe', device.id]]), async (input) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/health')) return Response.json({ version: 'test' });
    if (path.endsWith('/devices')) return Response.json({ devices: [device] });
    if (path.endsWith('/heartbeat')) return Response.json({}, { status: 404 });
    if (path.endsWith('/sessions')) return acquire.promise;
    return Response.json({}, { status: 503 });
  });
  await view.ready();
  view.element('device-list').children[0].fire('click');
  const pending = view.element('acquire-button').fire('click');
  const [heartbeat] = view.timers.values();
  await heartbeat();
  acquire.resolve(Response.json({ id: 'session', deviceId: device.id }));
  await pending;
  assert.equal(view.storage.size, 0);
  assert.equal(view.element('exchange-button').disabled, true);
  assert.match(view.element('announcer').textContent, /已断开/);
});

test('an exchange response arriving after a heartbeat 404 keeps the disconnect notice', async () => {
  const device = { id: 'browser', name: 'Browser', capabilities: [], sessionActive: true };
  const storage = new Map([['tetherbench.browserProbe', device.id], ['tetherbench.session', 'session']]);
  const exchange = deferred<Response>();
  const view = page('http://127.0.0.1', storage, async (input) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/health')) return Response.json({ version: 'test' });
    if (path.endsWith('/devices')) return Response.json({ devices: [device] });
    if (path.endsWith('/exchange')) return exchange.promise;
    if (path.endsWith('/heartbeat')) return Response.json({ error: { code: 'device_not_found' } }, { status: 404 });
    return Response.json({ id: 'session', deviceId: device.id });
  });
  await view.ready();
  const sending = view.element('exchange-form').fire('submit');
  const [heartbeat] = view.timers.values();
  await heartbeat();
  exchange.resolve(Response.json({ data: 'old', byteLength: 3 }));
  await sending;
  assert.match(view.element('prototype-error').textContent, /已断开/);
  assert.equal(view.element('announcer').textContent, view.element('prototype-error').textContent);
  assert.doesNotMatch(view.element('exchange-result').textContent, /old/);
});

test('a late release response cannot replace the browser probe disconnect notice', async () => {
  const release = deferred<Response>();
  const device = { id: 'browser', name: 'Browser', capabilities: [], sessionActive: true };
  const storage = new Map([['tetherbench.browserProbe', device.id], ['tetherbench.session', 'session']]);
  const view = page('http://127.0.0.1', storage, async (input, options) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/health')) return Response.json({ version: 'test' });
    if (path.endsWith('/devices')) return Response.json({ devices: [device] });
    if (path.endsWith('/heartbeat')) return Response.json({}, { status: 404 });
    if (options?.method === 'DELETE') return release.promise;
    return Response.json({ id: 'session', deviceId: device.id });
  });
  await view.ready();
  const releasing = view.element('release-button').fire('click');
  const [heartbeat] = view.timers.values();
  await heartbeat();
  release.resolve(Response.json({ released: true }));
  await releasing;
  assert.match(view.element('prototype-error').textContent, /模拟探针已断开/);
  assert.equal(view.element('announcer').textContent, view.element('prototype-error').textContent);
  assert.equal(storage.size, 0);
});

test('a successful release survives a failed list refresh and a later acquire reconciles a busy or missing device', async () => {
  const device = { id: 'probe', name: 'Probe', capabilities: [], sessionActive: true };
  let refreshFailed = false;
  let missing = false;
  const view = page('http://127.0.0.1', new Map([['tetherbench.session', 'session']]), async (input, options) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/health')) return Response.json({ version: 'test' });
    if (path.endsWith('/devices')) {
      if (refreshFailed) return Response.json({ error: { message: 'List offline' } }, { status: 503 });
      return Response.json({ devices: missing ? [] : [device] });
    }
    if (options?.method === 'DELETE') { refreshFailed = true; return Response.json({ released: true }); }
    if (options?.method === 'POST') return Response.json({ error: { code: missing ? 'device_not_found' : 'session_busy' } },
      { status: missing ? 404 : 409 });
    return Response.json({ id: 'session', deviceId: device.id });
  });
  await view.ready();
  await view.element('release-button').fire('click');
  assert.equal(view.element('prototype-error').textContent, 'List offline');
  assert.equal(view.element('acquire-button').disabled, false);
  assert.equal(view.element('session-state').textContent, '当前没有活动会话');
  refreshFailed = false;
  view.element('acquire-button').focus();
  await view.element('acquire-button').fire('click');
  assert.equal(view.element('acquire-button').disabled, true);
  assert.equal(view.activeElement(), view.element('refresh-button'));
  assert.equal(view.element('session-state').textContent, '设备由其他客户端占用');
  device.sessionActive = false;
  await view.ready();
  assert.equal(view.element('acquire-button').disabled, false);
  missing = true;
  await view.element('acquire-button').fire('click');
  assert.equal(view.element('device-count').textContent, '0 台已连接');
  assert.equal(view.element('acquire-button').disabled, true);
});

test('disconnect refreshes devices after a list request that started before deletion', async () => {
  const device = { id: 'probe', name: 'Probe', capabilities: [], sessionActive: false };
  let finishStaleList!: (response: Response) => void;
  let signalListStarted!: () => void;
  let signalDeletionFinished!: () => void;
  const staleList = new Promise<Response>((resolve) => { finishStaleList = resolve; });
  const listStarted = new Promise<void>((resolve) => { signalListStarted = resolve; });
  const deletionFinished = new Promise<void>((resolve) => { signalDeletionFinished = resolve; });
  let listReads = 0;
  let deleted = false;
  const view = page('http://127.0.0.1', new Map(), async (input, options) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname === '/api/v1/health') return Response.json({ version: 'test' });
    if (pathname === '/api/v1/devices') {
      listReads++;
      if (listReads === 2) { signalListStarted(); return staleList; }
      return Response.json({ devices: deleted ? [] : [device] });
    }
    assert.equal(pathname, '/api/v1/devices/probe');
    assert.equal(options?.method, 'DELETE');
    deleted = true;
    signalDeletionFinished();
    return Response.json({ disconnected: true });
  });
  await view.ready();
  view.element('device-list').children[0].fire('click');

  const refresh = view.element('refresh-button').fire('click');
  await listStarted;
  const disconnect = view.element('disconnect-button').fire('click');
  await deletionFinished;
  finishStaleList(Response.json({ devices: [device] }));
  await Promise.all([refresh, disconnect]);

  assert.equal(listReads, 3, 'deletion must be followed by a new device-list request');
  assert.equal(view.element('device-count').textContent, '0 台已连接');
  assert.equal(view.element('disconnect-button').disabled, true);
});

test('connect refreshes after an older list response without losing the new browser probe', async () => {
  const device = { id: 'browser-probe', name: 'Browser Probe', capabilities: [], sessionActive: false };
  const staleList = deferred<Response>();
  const listStarted = deferred<void>();
  const postFinished = deferred<void>();
  let listReads = 0;
  let created = false;
  const view = page('http://127.0.0.1', new Map(), async (input, options) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname === '/api/v1/health') return Response.json({ version: 'test' });
    if (pathname === '/api/v1/devices' && options?.method === 'POST') {
      created = true;
      postFinished.resolve();
      return Response.json(device);
    }
    assert.equal(pathname, '/api/v1/devices');
    listReads++;
    if (listReads === 2) { listStarted.resolve(); return staleList.promise; }
    return Response.json({ devices: created ? [device] : [] });
  });
  await view.ready();

  const refresh = view.element('refresh-button').fire('click') as Promise<void>;
  await listStarted.promise;
  const connect = view.element('connect-button').fire('click') as Promise<void>;
  await postFinished.promise;
  await waitFor(() => view.storage.get('tetherbench.browserProbe') === device.id,
    'connect should store the created probe before waiting for the older refresh');
  staleList.resolve(Response.json({ devices: [] }));
  await Promise.all([refresh, connect]);

  assert.equal(listReads, 3, 'connect must issue a fresh device-list request after the older one');
  assert.equal(view.element('device-count').textContent, '1 台已连接');
  assert.equal(view.storage.get('tetherbench.browserProbe'), device.id);
  assert.equal(view.element('connect-button').disabled, true);
  assert.equal(view.timers.size, 1, 'the browser probe heartbeat should remain scheduled');
});

test('acquire refreshes devices after a list request that started before session creation', async () => {
  const device = { id: 'probe', name: 'Probe', capabilities: [], sessionActive: false };
  const session = { id: 'session-1', deviceId: device.id };
  const staleList = deferred<Response>();
  const listStarted = deferred<void>();
  const postFinished = deferred<void>();
  let listReads = 0;
  let activeSession = false;
  const view = page('http://127.0.0.1', new Map(), async (input, options) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname === '/api/v1/health') return Response.json({ version: 'test' });
    if (pathname === '/api/v1/devices/probe/sessions' && options?.method === 'POST') {
      activeSession = true;
      postFinished.resolve();
      return Response.json(session);
    }
    if (pathname === '/api/v1/devices') {
      listReads++;
      if (listReads === 2) { listStarted.resolve(); return staleList.promise; }
      return Response.json({ devices: [{ ...device, sessionActive: activeSession }] });
    }
    assert.equal(pathname, '/api/v1/sessions/session-1');
    return Response.json(session);
  });
  await view.ready();
  view.element('device-list').children[0].fire('click');

  const refresh = view.element('refresh-button').fire('click') as Promise<void>;
  await listStarted.promise;
  const acquire = view.element('acquire-button').fire('click') as Promise<void>;
  await postFinished.promise;
  await waitFor(() => view.storage.get('tetherbench.session') === session.id,
    'acquire should store the new session before waiting for the older refresh');
  staleList.resolve(Response.json({ devices: [device] }));
  await Promise.all([refresh, acquire]);

  assert.equal(listReads, 3, 'acquire must issue a fresh device-list request after the older one');
  assert.equal(view.element('session-state').textContent, '会话进行中 · ' + device.id);
  assert.equal(view.element('release-button').disabled, false);
  assert.equal(view.element('acquire-button').disabled, true);
});

test('release refreshes after an older session response without restoring the deleted session', async () => {
  const device = { id: 'probe', name: 'Probe', capabilities: [], sessionActive: true };
  const session = { id: 'session-1', deviceId: device.id };
  const storage = new Map([['tetherbench.session', session.id]]);
  const staleSession = deferred<Response>();
  const sessionStarted = deferred<void>();
  const deletionFinished = deferred<void>();
  let listReads = 0;
  let sessionReads = 0;
  let activeSession = true;
  const view = page('http://127.0.0.1', storage, async (input, options) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname === '/api/v1/health') return Response.json({ version: 'test' });
    if (pathname === '/api/v1/devices') {
      listReads++;
      return Response.json({ devices: [{ ...device, sessionActive: activeSession }] });
    }
    if (pathname === '/api/v1/sessions/session-1' && options?.method === 'DELETE') {
      activeSession = false;
      deletionFinished.resolve();
      return Response.json({ released: true });
    }
    assert.equal(pathname, '/api/v1/sessions/session-1');
    sessionReads++;
    if (sessionReads === 2) { sessionStarted.resolve(); return staleSession.promise; }
    return activeSession
      ? Response.json(session)
      : Response.json({ error: { message: 'Session not found.' } }, { status: 404 });
  });
  await view.ready();

  const refresh = view.element('refresh-button').fire('click') as Promise<void>;
  await sessionStarted.promise;
  const release = view.element('release-button').fire('click') as Promise<void>;
  await deletionFinished.promise;
  await waitFor(() => !view.storage.has('tetherbench.session'),
    'release should clear the saved session before waiting for the older refresh');
  staleSession.resolve(Response.json(session));
  await Promise.all([refresh, release]);

  assert.equal(listReads, 3, 'release must issue a fresh device-list request after the older refresh');
  assert.equal(sessionReads, 2, 'the final refresh must not request the deleted session');
  assert.equal(view.storage.has('tetherbench.session'), false);
  assert.equal(view.element('session-state').textContent, '当前没有活动会话');
  assert.equal(view.element('release-button').disabled, true);
  assert.equal(view.element('acquire-button').disabled, false);
});

for (const staleFailure of [false, true]) {
  test(`a refresh started during a failed mutation cannot ${staleFailure ? 'replace' : 'clear'} its error`, async () => {
    const connectResponse = deferred<Response>();
    const connectStarted = deferred<void>();
    const staleList = deferred<Response>();
    const listStarted = deferred<void>();
    let listReads = 0;
    const view = page('http://127.0.0.1', new Map(), async (input, options) => {
      const pathname = new URL(String(input)).pathname;
      if (pathname === '/api/v1/health') return Response.json({ version: 'test' });
      assert.equal(pathname, '/api/v1/devices');
      if (options?.method === 'POST') { connectStarted.resolve(); return connectResponse.promise; }
      listReads++;
      if (listReads === 2) { listStarted.resolve(); return staleList.promise; }
      return Response.json({ devices: [] });
    });
    await view.ready();

    const connect = view.element('connect-button').fire('click') as Promise<void>;
    await connectStarted.promise;
    const refresh = view.element('refresh-button').fire('click') as Promise<void>;
    await listStarted.promise;
    connectResponse.resolve(Response.json({ error: { message: 'New connection failure.' } }, { status: 503 }));
    await connect;
    assert.equal(view.element('prototype-error').textContent, 'New connection failure.');

    staleList.resolve(staleFailure
      ? Response.json({ error: { message: 'Older refresh failure.' } }, { status: 503 })
      : Response.json({ devices: [] }));
    await refresh;

    assert.equal(view.element('prototype-error').textContent, 'New connection failure.');
    assert.equal(view.element('announcer').textContent, 'New connection failure.');
  });
}

test('Gateway refreshes a cached static asset after an equal-size file replacement', async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'tetherbench-console-cache-'));
  let server: ReturnType<typeof createGatewayServer> | undefined;
  try {
    const fixturePath = join(temporaryDirectory, 'app.js');
    const temporaryPath = join(temporaryDirectory, 'app.next.js');
    const original = await readFile(appPath);
    await copyFile(appPath, fixturePath);
    const changed = Buffer.from(original);
    changed[0] ^= 1;
    const fixedMtime = new Date('2020-01-01T00:00:00.000Z');
    server = createGatewayServer({ staticAssetFiles: new Map([['/app.js', pathToFileURL(fixturePath)]]) });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const url = `http://127.0.0.1:${(address as AddressInfo).port}/app.js`;

    const fixtureStat = await stat(fixturePath);
    await utimes(fixturePath, fixtureStat.atime, fixedMtime);
    assert.deepEqual(Buffer.from(await (await fetch(url)).arrayBuffer()), original);

    await writeFile(temporaryPath, changed);
    await utimes(temporaryPath, fixtureStat.atime, fixedMtime);
    const beforeReplacement = await stat(fixturePath, { bigint: true });
    const replacement = await stat(temporaryPath, { bigint: true });
    assert.equal(replacement.size, beforeReplacement.size);
    assert.equal(replacement.mtimeNs, beforeReplacement.mtimeNs);
    await rename(temporaryPath, fixturePath);

    const replaced = await stat(fixturePath, { bigint: true });
    assert.equal(replaced.size, beforeReplacement.size);
    assert.equal(replaced.mtimeNs, beforeReplacement.mtimeNs);
    assert.ok(replaced.ino !== beforeReplacement.ino || replaced.ctimeNs !== beforeReplacement.ctimeNs);
    assert.deepEqual(Buffer.from(await (await fetch(url)).arrayBuffer()), changed);
  } finally {
    if (server?.listening) {
      const activeServer = server;
      activeServer.closeAllConnections();
      await new Promise<void>((resolve, reject) => activeServer.close((error) => error ? reject(error) : resolve()));
    }
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});
