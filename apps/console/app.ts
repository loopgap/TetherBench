import { errorText } from './control-model.ts';

interface Probe {
  id: string;
  name: string;
  capabilities: string[];
  sessionActive: boolean;
}
interface Session { id: string; deviceId: string }
interface Health { version: string }
interface Exchange { byteLength: number; data: string }
interface ApiErrorBody { error?: { message?: string } }
interface ApiRequestError extends Error { status: number }
interface RequestOptions { method?: string; body?: unknown }

const api = '/api/v1';
const elementIds = [
  'project-version', 'refresh-button', 'connect-button', 'device-count', 'device-list',
  'selected-name', 'selected-id', 'session-state', 'acquire-button', 'release-button', 'disconnect-button',
  'exchange-form', 'exchange-data', 'exchange-button', 'exchange-result', 'announcer',
  'prototype-error',
] as const;
const elements = Object.fromEntries(elementIds.map((id) => {
  const element = document.getElementById(id);
  if (!element) throw new Error('Console element #' + id + ' is missing.');
  return [id, element];
})) as Record<typeof elementIds[number], HTMLElement>;
const exchangeInput = elements['exchange-data'] as HTMLInputElement;
const acquireButton = elements['acquire-button'] as HTMLButtonElement;
let devices: Probe[] = [];
let selectedDeviceId: string | null = null;
let session: Session | null = null;
let browserProbeId: string | null = null;
let savedSessionId: string | null = null;
let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
let refreshPromise: Promise<boolean> | null = null;
let refreshRevision = 0;
let busy = false;

function announce(message: string): void { elements.announcer.textContent = message; }
const storageError = '浏览器存储不可用，刷新页面后无法恢复会话。';
function errorStatus(error: unknown): number | undefined {
  return typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number' ? error.status : undefined;
}
try {
  savedSessionId = sessionStorage.getItem('tetherbench.session');
  browserProbeId = sessionStorage.getItem('tetherbench.browserProbe');
} catch {
  announce(storageError);
}
function remember(key: string, value: string | null): void {
  try {
    if (value) sessionStorage.setItem(key, value);
    else sessionStorage.removeItem(key);
  } catch {
    announce(storageError);
  }
}
function setSession(value: Session | null): void {
  if (session && !value) elements['exchange-result'].textContent = '暂无收发数据。';
  session = value;
  savedSessionId = value?.id ?? null;
  remember('tetherbench.session', savedSessionId);
}
function clearBrowserProbe(): void {
  browserProbeId = null;
  remember('tetherbench.browserProbe', null);
  if (heartbeatTimer) clearTimeout(heartbeatTimer);
  heartbeatTimer = null;
}
function removeProbe(id: string): void {
  devices = devices.filter((device) => device.id !== id);
  if (browserProbeId === id) clearBrowserProbe();
  if (session?.deviceId === id) setSession(null);
  if (selectedDeviceId === id) selectedDeviceId = null;
  renderDevices();
}
async function request<T>(path: string, { method = 'GET', body }: RequestOptions = {}): Promise<T> {
  const response = await fetch(api + path, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  const result = (response.status === 204 ? null : await response.json()) as (T & ApiErrorBody) | null;
  if (!response.ok) {
    const error = new Error(result?.error?.message ?? '请求失败（' + response.status + '）。') as ApiRequestError;
    error.status = response.status;
    throw error;
  }
  return result as T;
}
function heartbeat(): void {
  if (!browserProbeId || heartbeatTimer) return;
  const id = browserProbeId;
  const timer = setTimeout(async () => {
    try {
      await request<void>('/devices/' + encodeURIComponent(id) + '/heartbeat', { method: 'POST' });
    } catch (error) {
      if (heartbeatTimer !== timer) return;
      if (errorStatus(error) === 404) {
        refreshRevision++;
        removeProbe(id);
        unavailable('浏览器模拟探针已断开，可以重新添加。');
        return;
      }
      announce('测试设备心跳失败：' + errorText(error));
    }
    // A reconnect can replace the timer while the previous heartbeat is in flight.
    if (heartbeatTimer === timer) {
      heartbeatTimer = null;
      heartbeat();
    }
  }, 5000);
  heartbeatTimer = timer;
}
function renderDevices(): void {
  const focusedProbeId = document.activeElement?.getAttribute('data-probe-id');
  elements['device-count'].textContent = devices.length + ' 台已连接';
  elements['device-list'].replaceChildren();
  if (devices.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'empty-state';
    empty.textContent = '尚无已连接的探针。';
    elements['device-list'].append(empty);
  }
  for (const device of devices) {
    const row = document.createElement('button');
    row.className = 'device-row';
    row.type = 'button';
    row.setAttribute('data-probe-id', device.id);
    const main = document.createElement('span');
    main.className = 'device-main';
    for (const [className, value] of [
      ['device-name', device.name], ['device-id', device.id],
      ['device-capabilities', device.capabilities.join(' · ') || '设备未报告能力'],
    ]) {
      const text = document.createElement('span');
      text.className = className;
      text.textContent = value;
      main.append(text);
    }
    const status = document.createElement('span');
    status.className = 'device-status';
    status.textContent = '已连接';
    row.append(main, status);
    row.addEventListener('click', () => {
      if (busy) return;
      if (session && session.deviceId !== device.id) {
        announce('请先释放当前会话，再选择其他探针。');
        return;
      }
      selectedDeviceId = device.id;
      updateControls();
    });
    elements['device-list'].append(row);
    if (device.id === focusedProbeId) row.focus({ preventScroll: true });
  }
  updateControls();
}
function updateControls(): void {
  for (const row of elements['device-list'].children) {
    if (!(row instanceof HTMLButtonElement)) continue;
    row.disabled = busy;
    row.setAttribute('aria-pressed', String(row.getAttribute('data-probe-id') === selectedDeviceId));
  }
  const selected = devices.find((device) => device.id === selectedDeviceId);
  if (!selected) selectedDeviceId = null;
  elements['selected-name'].textContent = selected?.name ?? '请选择设备';
  elements['selected-id'].textContent = selected?.id ?? '尚未选择设备';
  elements['session-state'].textContent = session ? '会话进行中 · ' + session.deviceId
    : selected?.sessionActive ? '设备由其他客户端占用' : '当前没有活动会话';
  elements['session-state'].classList.toggle('active', Boolean(session));
  acquireButton.disabled = busy || !selected || Boolean(session) || selected.sessionActive;
  (elements['release-button'] as HTMLButtonElement).disabled = busy || !session;
  (elements['disconnect-button'] as HTMLButtonElement).disabled = busy || !selected;
  (elements['exchange-button'] as HTMLButtonElement).disabled = busy || !session;
  (elements['connect-button'] as HTMLButtonElement).disabled = busy || Boolean(browserProbeId);
}
async function loadDevices(revision: number): Promise<boolean> {
  const requestedSessionId = savedSessionId;
  const health = await request<Health>('/health');
  let nextSession: Session | null = null;
  if (requestedSessionId) {
    try {
      nextSession = await request<Session>('/sessions/' + encodeURIComponent(requestedSessionId));
    } catch (error) {
      if (errorStatus(error) !== 404) throw error;
    }
  }
  const nextDevices = (await request<{ devices: Probe[] }>('/devices')).devices;
  if (revision !== refreshRevision) return false;
  devices = nextDevices;
  if (requestedSessionId) {
    if (nextSession) {
      selectedDeviceId = nextSession.deviceId;
      if (!devices.find((device) => device.id === selectedDeviceId)?.sessionActive) nextSession = null;
    }
    setSession(nextSession);
  }
  if (browserProbeId && !devices.some((device) => device.id === browserProbeId)) clearBrowserProbe();
  heartbeat();
  elements['project-version'].textContent = health.version;
  renderDevices();
  return true;
}
function refresh(): Promise<boolean> {
  const revision = refreshRevision;
  refreshPromise ??= loadDevices(revision)
    .then((applied) => {
      if (!applied || revision !== refreshRevision) return false;
      clearPrototypeError();
      return true;
    })
    .catch((error: unknown) => {
      if (revision !== refreshRevision) return false;
      unavailable(error);
      throw error;
    })
    .finally(() => { refreshPromise = null; });
  return refreshPromise;
}
async function refreshAfterMutation(): Promise<void> {
  const olderRefresh = refreshPromise;
  refreshRevision++;
  if (olderRefresh) await olderRefresh.catch(() => undefined);
  await refresh();
}
function unavailable(error: unknown): void {
  // The screen-reader announcer alone cannot show connection failures visually.
  const message = errorText(error);
  const node = elements['prototype-error'];
  node.textContent = message;
  node.hidden = false;
  announce(message);
}

function clearPrototypeError(): void {
  const node = elements['prototype-error'];
  node.textContent = '';
  node.hidden = true;
}
async function mutate(action: () => Promise<void>): Promise<void> {
  if (busy) return;
  const trigger = document.activeElement;
  busy = true;
  refreshRevision++;
  clearPrototypeError();
  updateControls();
  const restoreFocus = trigger instanceof HTMLButtonElement && trigger.disabled;
  try {
    await action();
  } catch (error) {
    refreshRevision++;
    unavailable(error);
  } finally {
    busy = false;
    updateControls();
    // Disabling the trigger blurs it. Respect any focus moved during the request.
    if (restoreFocus && document.activeElement === document.body) {
      if (!trigger.disabled) trigger.focus();
      else if (session) exchangeInput.focus();
      else if (!acquireButton.disabled) acquireButton.focus();
      else if (selectedDeviceId || browserProbeId) elements['refresh-button'].focus();
      else elements['connect-button'].focus();
    }
  }
}
elements['refresh-button'].addEventListener('click', () => refresh()
  .then((applied) => { if (applied) announce('设备列表已刷新。'); }).catch(() => undefined));
elements['connect-button'].addEventListener('click', () => mutate(async () => {
  if (browserProbeId) return;
  const device = await request<Probe>('/devices', {
    method: 'POST', body: { id: 'browser-' + crypto.randomUUID().slice(0, 8),
      name: '浏览器测试探针', capabilities: ['cmsis-dap', 'uart'] },
  });
  browserProbeId = device.id;
  remember('tetherbench.browserProbe', browserProbeId);
  selectedDeviceId = device.id;
  heartbeat();
  await refreshAfterMutation();
  announce('浏览器测试探针已连接。');
}));
acquireButton.addEventListener('click', () => mutate(async () => {
  if (!selectedDeviceId || session) return;
  const id = selectedDeviceId;
  try {
    const acquired = await request<Session>('/devices/' + encodeURIComponent(id) + '/sessions', { method: 'POST' });
    if (selectedDeviceId !== id) return;
    setSession(acquired);
  } catch (error) {
    const status = errorStatus(error);
    if (status === 404) removeProbe(id);
    if (status === 409) await refreshAfterMutation();
    throw error;
  }
  elements['exchange-result'].textContent = '会话已获取；当前没有连接实际硬件。';
  await refreshAfterMutation();
  if (session) announce('调试会话已获取。');
}));
elements['release-button'].addEventListener('click', () => mutate(async () => {
  if (!session) return;
  const { id, deviceId } = session;
  try {
    await request<{ released: boolean }>('/sessions/' + encodeURIComponent(id), { method: 'DELETE' });
    const device = devices.find((probe) => probe.id === deviceId);
    if (device) device.sessionActive = false;
  } catch (error) { if (errorStatus(error) !== 404) throw error; }
  if (session?.id !== id) return;
  setSession(null);
  await refreshAfterMutation();
  announce('调试会话已释放。');
}));
elements['disconnect-button'].addEventListener('click', () => mutate(async () => {
  if (!selectedDeviceId) return;
  const id = selectedDeviceId;
  try { await request<{ disconnected: boolean }>('/devices/' + encodeURIComponent(id), { method: 'DELETE' }); }
  catch (error) { if (errorStatus(error) !== 404) throw error; }
  removeProbe(id);
  await refreshAfterMutation();
  announce('探针已断开，相关会话已释放。');
}));
elements['exchange-form'].addEventListener('submit', (event) => {
  event.preventDefault();
  return mutate(async () => {
    if (!session) return;
    const data = exchangeInput.value;
    const size = new TextEncoder().encode(data).byteLength;
    if (size > 4096) throw new Error(`测试数据为 ${size} 字节，请缩短至 4096 字节以内。`);
    const id = session.id;
    let result: Exchange;
    try {
      result = await request<Exchange>('/sessions/' + encodeURIComponent(id) + '/exchange', {
        method: 'POST', body: { data },
      });
    } catch (error) {
      if (session?.id !== id) return;
      if (errorStatus(error) !== 404) throw error;
      setSession(null);
      await refreshAfterMutation();
      throw new Error('会话已失效，发送失败。');
    }
    if (session?.id !== id) return;
    elements['exchange-result'].textContent = '回显（' + result.byteLength + ' 字节）：' + result.data;
    announce('模拟数据交换完成。');
  });
});
void refresh().catch(() => undefined);
