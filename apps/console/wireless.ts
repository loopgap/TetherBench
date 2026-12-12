import { VIEWS, PROTOCOLS, OTA_PHASES, parseRoute, hexText, pinSelection, type DeviceView, type ProtocolId, type Route } from './control-model.ts';
import { deviceConnectionState, renderChainDashboard } from './chain-dashboard.ts';

interface C5Wifi { ap: boolean; ip: string | null; channel: number; rssi: number; phy: number; he20?: boolean | null }
interface C5Info { id: string; version: string; idf: string; allowedPins: number; freeHeap: number; minHeap: number; pendingBoot: boolean; wifi: C5Wifi | null; bandStage: number }
interface C5Ota { jobId: string; phase: 0 | 1 | 2 | 3 | 4 | 5; received: number; checkpoint: number; total: number; pendingBoot: boolean }
interface C5TargetOta { jobId: string; phase: number; bootResult: number; received: number; checkpoint: number; total: number; rollbackIndex: string; activeVersion: string }
interface C5TargetInfo { protocolMajor: number; protocolMinor: number; capabilities: number; maxImageLength: number; maxChunk: number; boardId: string; activeVersion: string; bootloaderVersion: string; uniqueId: string; rollbackIndex: string; status: C5TargetOta }
interface C5Session { id: string; deviceId: string; deadline: number }
interface C5PinConfig { protocol: number; count: number; hz: number; pins: number[] }
interface C5Device { id: string; name: string; host: string | null; connected: boolean; info: C5Info | null; sessionActive: boolean; lastSeenAt: string | null; error: string | null; ota: C5Ota | null; adapter: string | null }
interface C5Status { info: C5Info; ota: C5Ota; pins: C5PinConfig[] }
interface C5DeviceList { devices: C5Device[]; discoveryError: string | null }
interface C5Exchange { data: string; byteLength: number; transactionMs: number }
interface C5Adapter { configuration: string }
interface C5BandResult { channel: number; score: { current: number; candidate: number } }
interface C5ScanResult { bssid: string; channel: number; rssi: number; wifi6: boolean; sightings: number; ageMs: number }
type C5Transport = 'wifi' | 'p4-local' | 'p4-peer';
interface P4Port { path: string; role: string; purpose: string; selectable: boolean; usbSpeed: string; manufacturer?: string; usbVendorId?: string; usbProductId?: string }
interface P4BridgeState { portOpen: boolean; port: P4Port | null; linkState: 'unchecked' | 'ready' | 'offline'; ap: { role: string; channel: number; rssiDbm: number } | null }
interface P4PortList { ports: P4Port[]; truncated: boolean }
interface GatewayError extends Error { code?: string; status?: number }
type DraftValue = string | FileList | null;
interface FocusState { tag: string; attributes: Array<[string, string]>; start: number | null; end: number | null }
interface ActivityEntry { time: string; message: string }
interface DeviceFeedback { deviceId: string; view: string; action: string; placement: string }
function requiredElement<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error('Console element #' + id + ' is missing.');
  return element as T;
}

const root = requiredElement<HTMLElement>('c5-root'), notice = requiredElement<HTMLElement>('c5-notice');
const storageKey = 'tetherbench.c5.sessions';
const transportStorageKey = 'tetherbench.c5.transports';
const details = new Map<string, C5Status>(), targetInfos = new Map<string, C5TargetInfo>(), targetUpdates = new Map<string, C5TargetOta>(), drafts = new Map<string, Record<string, DraftValue>>(), outputs = new Map<string, string>();
const statusReads = new Map<string, Promise<void>>();
const statusFreshUntil = new Map<string, number>();
const STATUS_FRESH_MS = 20000;
const sessionWarnings = new Set<string>();
const operations = new Set<string>();
const uploads = new Map<string, { message: string; progress: number }>();
const feedback = new Map<string, { message: string; error: boolean; placement: string }>();
const emptyRecord = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;
let devices: C5Device[] = [], sessions = emptyRecord<C5Session>(), transports = emptyRecord<C5Transport>(), p4: P4BridgeState | null = null, p4Error: string | null = null, activity: ActivityEntry[] = [], discoveryError: string | null = null, refreshing = false;
let p4Ports: P4PortList | null = null, p4PortsError: string | null = null, p4PortsLoading = false;
let route: Route = parseRoute(location.hash);
let gatewayOnline: boolean | null = null;
let routeAnimation: Animation | null = null;
let renderedDeviceControls = '';
let refreshPending: Promise<void> | null = null;
const currentDeviceId = (): string => route.page === 'device' ? route.id : '';
const currentDeviceView = (): DeviceView => route.page === 'device' ? route.view : 'overview';
const isBusy = (id = currentDeviceId()): boolean => operations.has('') || (id ? operations.has(id) : operations.size > 0);
try {
  const value: unknown = JSON.parse(sessionStorage.getItem(storageKey) ?? '{}');
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const stored = emptyRecord<C5Session>();
    for (const [id, candidate] of Object.entries(value as Record<string, unknown>)) {
      if (!id || !candidate || typeof candidate !== 'object') continue;
      const session = candidate as Partial<C5Session>;
      if (typeof session.id === 'string' && typeof session.deviceId === 'string' && typeof session.deadline === 'number') stored[id] = session as C5Session;
    }
    sessions = stored;
  }
} catch { /* Private browsing can disable storage. */ }
try {
  const value: unknown = JSON.parse(sessionStorage.getItem(transportStorageKey) ?? '{}');
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [id, transport] of Object.entries(value as Record<string, unknown>)) {
      if (typeof transport === 'string' && ['wifi', 'p4-local', 'p4-peer'].includes(transport)) transports[id] = transport as C5Transport;
    }
  }
} catch { /* Route preferences remain page-local if storage is unavailable. */ }
const escape = (value: unknown): string => String(value ?? '—').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
const path = (id: string, suffix = '') => '/api/v1/c5/' + encodeURIComponent(id) + suffix;
const link = (id: string, view: string = 'overview') => '#/devices/' + encodeURIComponent(id) + '/' + view;
const selected = (): C5Device | undefined => { const id = currentDeviceId(); return id ? devices.find((device) => device.id === id) : undefined; };
const icon = (name: string | number): string => `<svg class="icon" aria-hidden="true"><use href="#icon-${name}"></use></svg>`;
const panel = (title: string, content: string): string => `<section class="control-panel"><h3>${title}</h3>${content}</section>`;
const actionIcons: Record<string, string> = {
  discover: 'radar', reconnect: 'refresh', 'retry-gateway': 'refresh', 'p4-jump': 'link', acquire: 'link', release: 'link', status: 'refresh', disable: 'stop', reboot: 'power',
  'ota/activate': 'upload', 'ota/abort': 'stop', 'boot-confirm': 'shield', 'wifi/scan': 'wifi',
  'target-ota/info': 'refresh', 'target-ota/status': 'refresh', 'target-ota/activate': 'upload', 'target-ota/abort': 'stop',
  'adapter-start': 'play', 'adapter-stop': 'stop', clear: 'stop',
};
const TARGET_OTA_PHASES = ['空闲', '接收中', '已校验，待激活', '目标试启动中', '已确认', '已中止', '已回滚', '失败'] as const;
const TARGET_BOOT_RESULTS = ['无', '待试启动', '已确认', '已回滚'] as const;
const button = (action: string, label: string, disabled = false, extra = ''): string => `<button type="button" class="button ${['discover', 'acquire'].includes(action) ? 'button-primary' : ['reboot', 'ota/abort', 'target-ota/abort'].includes(action) ? 'button-danger' : 'button-secondary'}" data-action="${action}" ${disabled ? 'disabled' : ''} ${extra}>${icon(actionIcons[action] ?? 'arrow')}${label}</button>`;
const facts = (entries: ReadonlyArray<readonly [string, unknown]>): string => '<dl class="facts">' + entries.map(([key, value]) => `<dt>${escape(key)}</dt><dd>${escape(value)}</dd>`).join('') + '</dl>';
function heading(title: string, description: string, actions = ''): string {
  return `<section class="page-heading"><div><p class="eyebrow">${route.page === 'device' ? '设备工作区' : '本机连接工作区'}</p><h2 id="c5-page-title" tabindex="-1">${escape(title)}</h2>${description ? `<p class="subheading">${escape(description)}</p>` : ''}</div><div class="toolbar">${actions}</div></section>`;
}
function remember() { try { sessionStorage.setItem(storageKey, JSON.stringify(sessions)); } catch { /* Sessions remain usable in this page. */ } }
function rememberTransports() { try { sessionStorage.setItem(transportStorageKey, JSON.stringify(transports)); } catch { /* Route preferences remain page-local. */ } }
function transportFor(id: string): C5Transport { return Object.hasOwn(transports, id) ? transports[id] : 'wifi'; }
function connectionState(device: C5Device): string { return deviceConnectionState(device, { p4, transports, p4Error, gatewayOnline }); }
function isDeviceOnline(device: C5Device): boolean { return connectionState(device) === '在线'; }
function deviceControlsState(): string {
  const device = selected();
  if (!device) return route.page === 'device' ? String(gatewayOnline) : '';
  const status = connectionState(device);
  const bandState = route.view === 'wifi'
    ? devices.map((item) => [item.id, bandBlocker(item), hasFreshStatus(item.id), item.info?.wifi?.channel])
    : null;
  // The pins view labels its read-back with this freshness, so it must drive a re-render too.
  return JSON.stringify([device.id, status, deviceGuidance(device, status), Boolean(sessions[device.id]), device.sessionActive, hasFreshStatus(device.id), bandState]);
}
function deviceGuidance(device: C5Device, status: string): string {
  if (status === '状态待刷新') return 'Gateway 未响应。启动本机服务后，重新连接此设备。';
  if (transportFor(device.id) !== 'wifi' && (p4Error || !p4?.portOpen || p4.linkState !== 'ready' || !p4.ap)) {
    return '请在设备管理中连接 P4 应用 CDC 端口并验证 AP 链路。';
  }
  if (status === '角色不匹配') return '当前数据路径与设备角色不符。请核对 AP 与 STA 后选择对应路径。';
  if (status !== '在线') return '重新连接此设备，确认身份与数据路径后可获取控制权。';
  if (sessions[device.id]) return '本页已获取控制权，可配置引脚或运行调试与协议事务。';
  return device.sessionActive ? '其他客户端持有会话。释放后，本页才可获取控制权。' : '先获取控制权，再配置引脚或运行调试与协议事务。';
}
function bandBlocker(device: C5Device): string | null {
  if (!isDeviceOnline(device)) return '设备需在线';
  const { info } = device;
  if (!info?.wifi || info.wifi.ap || info.wifi.he20 !== true) return '需要已协商 Wi-Fi 6 HE20 的 STA';
  if (!Number.isInteger(info.wifi.channel) || info.wifi.channel < 1 || info.bandStage !== 0) return '需读到当前信道，且协商处于空闲状态';
  if (device.adapter) return '需先停止调试适配器';
  if (device.ota?.phase === 1 || device.ota?.phase === 3) return '需先结束固件更新';
  if (device.sessionActive && !sessions[device.id]) return '会话由其他客户端持有';
  if (hasFreshStatus(device.id)) {
    const pins = details.get(device.id)?.pins?.filter((pin) => pin.count > 0);
    if (pins?.length) return '需先释放 ' + pins.map(({ protocol }) => PROTOCOLS[protocol as ProtocolId]?.name ?? '协议').join('、') + ' 引脚';
  }
  return null;
}
async function refreshP4(): Promise<void> {
  try { p4 = await api<P4BridgeState>('/api/v1/p4/status'); p4Error = null; }
  catch (error) { p4 = null; p4Error = errorText(error); throw error; }
}
async function refreshP4Ports(): Promise<void> {
  p4PortsLoading = true;
  p4PortsError = null;
  try { p4Ports = await api<P4PortList>('/api/v1/p4'); }
  catch (error) { p4Ports = null; p4PortsError = errorText(error); throw error; }
  finally { p4PortsLoading = false; }
}
function report(message: string, error = false, subject?: DeviceFeedback): void {
  if (subject) {
    feedback.set(subject.deviceId + ':' + subject.view, { message, error, placement: subject.placement });
    const name = devices.find(({ id }) => id === subject.deviceId)?.name ?? subject.deviceId;
    message = [name, subject.action, message].filter(Boolean).join(' · ');
  }
  notice.className = subject ? 'announcer' : 'inline-message' + (error ? ' error' : '');
  notice.textContent = message;
  activity.unshift({ time: new Date().toISOString(), message }); activity.length = Math.min(activity.length, 100);
}
function operationFeedback(id: string, view: string, placement = ''): string {
  const result = feedback.get(id + ':' + view);
  return result?.placement === placement ? `<p class="inline-message operation-feedback${result.error ? ' error' : ''}">${escape(result.message)}</p>` : '';
}
function setGatewayOnline(online: boolean): void {
  gatewayOnline = online;
  const label = requiredElement<HTMLElement>('service-label');
  const text = online ? 'Gateway 已就绪' : 'Gateway 未连接';
  if (label.textContent !== text) label.textContent = text;
  requiredElement<HTMLElement>('service-dot').classList.toggle('online', online);
}
function isInvalidSession(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as GatewayError).code;
  return code === 'session_expired' || code === 'probe_4' || code === 'device_not_found';
}
function errorText(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function gatewayResponseError(raw: unknown, status: number, fallback: string): GatewayError {
  const body = isRecord(raw) && isRecord(raw.error) ? raw.error : {};
  const code = typeof body.code === 'string' ? body.code : undefined;
  let message = typeof body.message === 'string' ? body.message : fallback;
  if (code === 'session_expired') {
    switch (body.sessionReason) {
      case 'missing': message = '设备当前没有控制会话，请重新获取控制权。'; break;
      case 'expired': message = '控制会话已到期，请重新获取控制权。'; break;
      case 'owner_mismatch': message = '当前控制会话属于其他持有者，请等待其释放控制权。'; break;
    }
  }
  return Object.assign(new Error(`${message}（HTTP ${status}${code ? ' · ' + code : ''}）`), { status, code });
}
function isRecord(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === 'object' && !Array.isArray(value); }
function isUint32(value: unknown): value is number { return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 0xffffffff; }
function isJobId(value: unknown, zeroAllowed = false): value is string {
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]{0,19})$/.test(value)) return false;
  const job = BigInt(value);
  return job <= 0xffffffffffffffffn && (zeroAllowed || job !== 0n);
}
function validC5UploadState(value: unknown): value is C5Ota {
  if (!isRecord(value)) return false;
  const { jobId, phase, received, checkpoint, total, pendingBoot } = value;
  return isJobId(jobId) && phase === 2 && pendingBoot === false
    && isUint32(received) && isUint32(checkpoint) && isUint32(total)
    && total > 0 && received === total && checkpoint === total;
}
function validTargetOta(value: unknown): value is C5TargetOta {
  if (!isRecord(value)) return false;
  const { jobId, phase, bootResult, received, checkpoint, total, rollbackIndex, activeVersion } = value;
  if (!isJobId(jobId, true) || typeof phase !== 'number' || !Number.isInteger(phase) || phase < 0 || phase > 7
    || typeof bootResult !== 'number' || !Number.isInteger(bootResult) || bootResult < 0 || bootResult > 3
    || !isUint32(received) || !isUint32(checkpoint) || !isUint32(total)
    || typeof rollbackIndex !== 'string' || !isJobId(rollbackIndex, true) || typeof activeVersion !== 'string'
    || received > total || checkpoint > received) return false;
  const expectedBootResult = [0, 0, 0, 1, 2, 0, 3, 0][phase];
  if (bootResult !== expectedBootResult) return false;
  const empty = phase === 0;
  return empty
    ? jobId === '0' && received === 0 && checkpoint === 0 && total === 0 && rollbackIndex === '0' && activeVersion === ''
    : jobId !== '0' && total > 0 && !([2, 3, 4, 6].includes(phase) && (received !== total || checkpoint !== total));
}
function validTargetUploadState(value: unknown): value is C5TargetOta {
  return validTargetOta(value) && [2, 4, 5, 6].includes(value.phase);
}
function uploadSuccessMessage(endpoint: 'ota' | 'target-ota', state: C5Ota | C5TargetOta): string {
  if (endpoint === 'ota') return (state as C5Ota).phase === 2 ? '镜像已由设备校验，可以单独激活。' : '设备 OTA 状态已读取。';
  switch ((state as C5TargetOta).phase) {
    case 2: return '目标镜像校验完成，可单独激活。';
    case 4: return '目标更新已确认。';
    case 5: return '目标更新任务已中止。';
    case 6: return '目标镜像已回滚。';
    default: return '目标 OTA 状态已读取。';
  }
}
function targetProtocol(value: unknown): 2 | 3 {
  if (value === undefined || value === '' || value === '2' || value === 2) return 2;
  if (value === '3' || value === 3) return 3;
  throw new Error('目标链路必须选择 UART 或 SPI。');
}
async function api<T>(url: string, method = 'GET', body?: unknown, timeout = 15000): Promise<T> {
  const mutating = ['POST', 'PUT', 'DELETE'].includes(method.toUpperCase());
  const headers: Record<string, string> = body === undefined ? {} : { 'Content-Type': 'application/json' };
  const devicePath = url.match(/^\/api\/v1\/c5\/([^/]+)(?:\/|$)/);
  if (devicePath) {
    const id = decodeURIComponent(devicePath[1]);
    headers['X-TetherBench-Transport'] = transportFor(id);
    if (sessions[id]) headers['X-TetherBench-Session'] = sessions[id].id;
  }
  let response: Response;
  try {
    response = await fetch(url, { method, signal: AbortSignal.timeout(timeout), headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch (caught: unknown) {
    const timedOut = caught instanceof Error && caught.name === 'TimeoutError';
    const error = new Error((timedOut ? 'Gateway 请求超时。' : '无法连接本机 Gateway。')
      + (mutating ? ' 操作结果可能未知；请先读取设备状态，再决定是否手动重试。' : '')) as GatewayError;
    error.code = timedOut ? 'gateway_timeout' : 'gateway_unreachable';
    throw error;
  }
  let raw: unknown;
  try { raw = await response.json(); }
  catch {
    const error = new Error('Gateway 返回了无效的 JSON 响应（HTTP ' + response.status + '）。'
      + (mutating ? ' 操作结果可能未知；请先读取设备状态，再决定是否手动重试。' : '')) as GatewayError;
    error.code = 'invalid_response'; error.status = response.status; throw error;
  }
  if (!response.ok) {
    const error = gatewayResponseError(raw, response.status, 'Gateway 请求失败。');
    if (url === '/api/v1/p4/ping' && error.code === 'p4_link_offline') {
      error.message = '已收到 P4 回复，P4 到 AP C5 的链路离线。先从 C5 启动日志核对运行的固件为 tetherbench_probe_c5，角色为 AP；若均匹配，再检查 SPI 和 READY 信号。' + error.message;
    }
    throw error;
  }
  return raw as T;
}
function sessionButtons(device: C5Device): string {
  const id = `data-id="${escape(device.id)}"`, busy = isBusy(device.id);
  const control = sessions[device.id] ? button('release', '释放会话', busy, id)
    : button('acquire', device.sessionActive ? '已被占用' : '获取控制权', busy || !isDeviceOnline(device) || device.sessionActive, id);
  const canOpenBridge = gatewayOnline === true && transportFor(device.id) !== 'wifi' && p4 !== null && (!p4.portOpen || p4.linkState !== 'ready' || !p4.ap);
  return control + (canOpenBridge ? '<a class="button button-secondary" href="#/devices">' + icon('link') + '去设备管理检查 P4</a>'
    : button('reconnect', '重新连接', busy, id));
}
function transportControl(device: C5Device): string {
  const value = transportFor(device.id);
  return `<label class="route-select">C5 数据路径<select name="c5-transport" data-transport-id="${escape(device.id)}" ${isBusy(device.id) ? 'disabled' : ''}><option value="wifi" ${value === 'wifi' ? 'selected' : ''}>Gateway → C5 Wi-Fi</option><option value="p4-peer" ${value === 'p4-peer' ? 'selected' : ''}>P4 业务 USB → AP C5 → 从机 C5</option><option value="p4-local" ${value === 'p4-local' ? 'selected' : ''}>P4 业务 USB → AP C5</option></select></label>`;
}
function p4Panel(): string {
  const busy = isBusy('');
  const state = gatewayOnline === false ? null : p4, ports = p4Ports?.ports ?? [];
  const routeValue = drafts.get(JSON.stringify(route))?.['p4-port'];
  const selectedPath = ports.find((port) => port.selectable && port.path === routeValue)?.path ?? '';
  const speed = state?.port?.usbSpeed === 'not-reported' ? 'USB 速度未报告' : state?.port?.usbSpeed ?? '—';
  const apLink = state?.ap ? `${state.ap.role} · 信道 ${state.ap.channel} · ${state.ap.rssiDbm} dBm` : '未验证';
  const placeholder = p4PortsLoading ? '正在读取串口…' : p4PortsError ? '串口列表读取失败' : p4Ports && !ports.length ? '未检测到串口' : '手动选择端口';
  const select = `<label>P4 应用 CDC 端口<select id="p4-port-select" name="p4-port" ${busy || p4PortsLoading || state?.portOpen || !ports.length ? 'disabled' : ''}><option value="">${placeholder}</option>${ports.map((port) => `<option value="${escape(port.path)}" ${selectedPath === port.path ? 'selected' : ''} ${port.selectable ? '' : 'disabled'}>${escape(port.path)} · ${escape(port.role)} · ${escape(port.purpose)}</option>`).join('')}</select></label>`;
  const controls = state?.portOpen
    ? button('p4-ping', '验证 AP 链路', busy) + button('p4-disconnect', '断开 P4', busy)
    : button('p4-connect', '连接所选端口', busy || p4PortsLoading || !state || !selectedPath);
  const status = !state ? '状态未读取' : !state.portOpen ? '未连接' : state.linkState === 'ready' ? 'AP 链路已验证'
    : state.linkState === 'offline' ? 'AP 链路离线' : '已连接，待验证';
  return `<section class="control-panel p4-panel" id="p4-panel" tabindex="-1" aria-labelledby="p4-title"><div class="p4-heading"><div><h3 id="p4-title">P4 数据桥</h3><p>HS USB 承载 DAP 与协议数据；FS USB 仅用于 P4 烧录和板级调试。端口列表不推断 USB 速度。</p></div><span class="badge ${state?.linkState === 'ready' ? 'online' : ''}">${status}</span></div><div class="p4-facts">${facts([['已选端口', state?.port?.path], ['接口用途', state?.port?.purpose], ['USB 速度', speed], ['AP/C5 链路', apLink]])}</div><div class="p4-controls">${select}<div class="form-actions">${controls}${button('p4-refresh', p4PortsLoading ? '正在读取串口…' : '刷新串口', busy || p4PortsLoading)}</div></div>${p4Error ? `<p class="inline-message error">${escape(p4Error)}</p>` : ''}${p4PortsError ? `<p class="inline-message error">读取串口失败。${escape(p4PortsError)}</p>` : ''}${p4Ports?.truncated ? '<p class="inline-message">串口列表已截断，请先关闭无关设备再刷新。</p>' : ''}</section>`;
}
function saveDraft(): void {
  const values: Record<string, DraftValue> = {}; for (const field of root.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input[name],select[name],textarea[name]')) if (field.name !== 'c5-transport') values[field.name] = field.tagName === 'INPUT' && (field as HTMLInputElement).type === 'file' ? (field as HTMLInputElement).files : field.value;
  drafts.set(JSON.stringify(route), values);
}
function focusState(): FocusState | null {
  const field = document.activeElement;
  if (!field || !root.contains(field)) return null;
  const attributes = ['id', 'name', 'data-action', 'data-id', 'data-protocol', 'data-focus', 'href'].map((name) => [name, field.getAttribute(name)]).filter(([, value]) => value !== null);
  if (!attributes.length) return null;
  const selectable = field.tagName === 'INPUT' ? field as HTMLInputElement : field.tagName === 'TEXTAREA' ? field as HTMLTextAreaElement : null;
  return { tag: field.tagName, attributes: attributes as Array<[string, string]>, start: selectable?.selectionStart ?? null, end: selectable?.selectionEnd ?? null };
}
function restoreFocus(state: FocusState | null): void {
  if (!state) return;
  const field = [...root.querySelectorAll<HTMLElement>('a,button,input,select,textarea,summary,[tabindex]')].find((item) => item.tagName === state.tag && state.attributes.every(([name, value]) => item.getAttribute(name) === value));
  if (!field || field.matches(':disabled')) return;
  field.focus({ preventScroll: true });
  if (state.start !== null && state.end !== null && (field.tagName === 'INPUT' || field.tagName === 'TEXTAREA')) (field as HTMLInputElement | HTMLTextAreaElement).setSelectionRange(state.start, state.end);
}
function render(deviceContentOnly = false): void {
  const busy = isBusy();
  const focus = focusState();
  const expanded = new Set([...root.querySelectorAll<HTMLElement>('details[open] summary[data-focus]')].map((item) => item.dataset.focus ?? ''));
  renderedDeviceControls = deviceControlsState();
  requiredElement<HTMLElement>('wireless-view').hidden = route.page === 'simulation';
  requiredElement<HTMLElement>('prototype-view').hidden = route.page !== 'simulation';
  const pageTitle = route.page === 'device' ? selected()?.name ?? '设备工作区' : ({ devices: '设备管理', sessions: '连接与会话', activity: '操作记录', settings: '配置与能力', simulation: '原型模拟器' } as Record<string, string>)[route.page] ?? '页面不存在';
  requiredElement<HTMLElement>('workspace-location').textContent = pageTitle;
  requiredElement<HTMLElement>('nav-device-count').textContent = String(devices.length);
  document.title = (route.page === 'device' && route.view !== 'overview' ? VIEWS[route.view] + ' · ' : '') + pageTitle + ' · TetherBench';
  root.setAttribute('aria-busy', String(busy));
  for (const anchor of document.querySelectorAll<HTMLAnchorElement>('.sidebar a')) { if (anchor.hash === '#/' + (route.page === 'device' ? 'devices' : route.page)) anchor.setAttribute('aria-current', 'page'); else anchor.removeAttribute('aria-current'); }
  if (route.page === 'simulation') return;
  if (route.page === 'devices') {
    root.innerHTML = '<div class="workspace-intro">'
      + heading('设备管理', '', button('discover', refreshing ? '正在发现…' : '发现设备', busy || refreshing) + button('p4-jump', 'P4 数据桥'))
      + `<div class="metrics" aria-label="设备统计">${[['已配对设备', devices.length, 'devices', '台'], ['当前在线', devices.filter(isDeviceOnline).length, 'wifi', '台'], ['本页会话', Object.keys(sessions).length, 'link', '个']].map(([name, count, glyph, unit]) => `<div class="metric">${icon(glyph)}<span>${name}</span><strong>${count}<small>${unit}</small></strong></div>`).join('')}</div></div>`
      + '<div class="inventory-layout"><section class="probe-inventory" aria-labelledby="probe-inventory-title">'
      + '<div class="section-heading"><h3 id="probe-inventory-title">探针</h3></div>'
      + (gatewayOnline === false ? '<p class="inline-message error">无法连接 Gateway。以下设备状态待刷新。</p>' : '')
      + (discoveryError ? `<p class="inline-message error">${escape(discoveryError)}</p>` : '')
      + (devices.length ? `<div class="probe-grid">${devices.map((d) => {
        const status = connectionState(d), online = status === '在线';
        return `<article class="probe-card"><header><span class="probe-glyph">${icon('chip')}</span><div class="probe-title"><h4>${escape(d.name)}</h4><p>${escape(d.info?.id ?? d.id)}</p></div><span class="badge ${online ? 'online' : ''}">${escape(status)}</span></header><p class="probe-meta">${icon(transportFor(d.id) === 'wifi' ? 'wifi' : 'link')}${escape(d.host ?? '设备地址未读取')}</p>${d.error ? `<details class="connection-details"><summary data-focus="error-${escape(d.id)}">查看连接详情</summary><p>${escape(d.error)}</p></details>` : ''}<footer><span>${sessions[d.id] ? '本页持有控制权' : d.sessionActive ? '会话已被占用' : online ? '已连接 · 可获取控制权' : '已配对 · 等待上线'}</span><a class="button button-secondary" href="${link(d.id)}" aria-label="进入设备 ${escape(d.name)}">进入设备 ${icon('arrow')}</a></footer></article>`;
      }).join('')}</div>` : gatewayOnline === null ? panel('正在读取探针', '<p>正在连接本机 Gateway…</p>')
        : gatewayOnline === false ? '' : panel('尚无已配对探针', '<p>在本机配置探针后，使用「发现设备」读取状态。</p><a class="button button-secondary" href="#/settings">查看配对配置</a>'))
      + '</section>' + p4Panel() + '</div>'
      + '<details class="workspace-diagnostics"><summary data-focus="chain-diagnostics">查看连接与验收看板</summary>'
      + renderChainDashboard({ p4, devices, transports, details, p4Error, gatewayOnline }) + '</details>';
  } else if (route.page === 'sessions') {
    root.innerHTML = heading('连接与会话', '每个 C5 独立占用总线。页面关闭后停止续约，会话在期限内释放。') + panel('设备控制权', devices.length ? devices.map((d) => `<div class="session-row"><div><a href="${link(d.id)}">${escape(d.name)}</a><p class="muted">${sessions[d.id] ? '本页持有 · ' + escape(new Date(sessions[d.id].deadline).toLocaleTimeString()) : d.sessionActive ? '其他客户端持有' : '尚未占用'}</p>${operationFeedback(d.id, 'sessions')}</div>${sessionButtons(d)}</div>`).join('') : '<p>没有已配置设备。</p>');
  } else if (route.page === 'activity') {
    root.innerHTML = heading('操作记录', '当前页面最近 100 条操作结果，关闭页面即清除。', button('clear', '清除记录')) + panel('最近操作', activity.length ? activity.map((item) => `<div class="activity-row"><span>${escape(item.message)}</span><time datetime="${escape(item.time)}">${escape(new Date(item.time).toLocaleTimeString())}</time></div>`).join('') : '<p>尚无操作。</p>');
  } else if (route.page === 'settings') {
    root.innerHTML = heading('配置与能力', '本机管理服务通过固定证书的 TLS 通道连接 C5。') + '<div class="panel-grid">'
      + panel('设备配置', '<p>默认读取 <code>firmware/probe-c5/.local/gateway.json</code>。也可通过 <code>TETHERBENCH_C5_CONFIG</code> 指定设备列表。记录包括 id、name、credentials、certificate 和可选 host；文件路径相对于配置文件。</p><p>默认列表不存在时使用本机 <code>device.json</code> 与 <code>server.crt</code>。最多 16 个设备。发现只提供地址，证书需预先配对。</p>')
      + panel('接入条件', '<p>Gateway 只监听 127.0.0.1。C5 要求实际协商 Wi-Fi 6 HE20，网卡支持 AX 并不代表 Windows 热点支持 AX。</p><p>OpenOCD 使用本机 TCP 适配器。虚拟 USB 需要操作系统 USB/IP 客户端驱动。SPI 和 I2C 使用明确的厂商事务接口。</p><p>更新需要受信任密钥签名的 manifest。上传、激活与启动确认分别执行。</p>') + '</div>';
  } else if (route.page === 'device') renderDevice(deviceContentOnly);
  else root.innerHTML = heading('页面不存在', '地址无效或该功能未定义。') + '<a href="#/devices">返回设备管理</a>';
  const saved = drafts.get(JSON.stringify(route)); if (saved) for (const field of root.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input[name],select[name],textarea[name]')) {
    if (field.name === 'c5-transport' || field.name === 'p4-port' || !Object.hasOwn(saved, field.name)) continue;
    const value = saved[field.name];
    if (field.tagName === 'INPUT' && (field as HTMLInputElement).type === 'file') { if (value && typeof value === 'object') (field as HTMLInputElement).files = value as FileList; }
    else if (typeof value === 'string') {
      field.value = value;
      if (field.name === 'peerId' && field.value !== value) field.value = '';
    }
  }
  for (const item of root.querySelectorAll<HTMLElement>('details summary[data-focus]')) if (expanded.has(item.dataset.focus ?? '') && item.parentElement?.tagName === 'DETAILS') (item.parentElement as HTMLDetailsElement).open = true;
  restoreFocus(focus);
}
function renderDevice(contentOnly: boolean): void {
  const busy = isBusy();
  const deviceRoute = route;
  if (deviceRoute.page !== 'device') return;
  const device = selected();
  if (!device) {
    const title = gatewayOnline === null ? '正在读取设备' : gatewayOnline === false ? '设备状态不可用' : '设备未配置';
    const message = gatewayOnline === null ? '正在连接本机 Gateway…' : gatewayOnline === false ? '请检查本机 Gateway 是否运行。' : '该设备不在 Gateway 的本机配置中。';
    root.innerHTML = heading(title, message, gatewayOnline === false ? button('retry-gateway', '重试 Gateway', busy) : '') + '<a href="#/devices">返回设备管理</a>';
    return;
  }
  const status = connectionState(device), online = status === '在线';
  const detail = details.get(device.id), info = device.info ?? detail?.info, ota = device.ota ?? detail?.ota, locked = busy || !online || !sessions[device.id];
  let content = '';
  const targetProtocolChoice = targetProtocol(drafts.get(JSON.stringify(route))?.['target-protocol']);
  const targetKey = device.id + ':' + targetProtocolChoice;
  const targetInfo = targetInfos.get(targetKey), target = targetUpdates.get(targetKey) ?? targetInfo?.status;
  if (deviceRoute.view === 'overview') {
    content = '<div class="panel-grid">' + panel('设备状态', facts([['设备标识', info?.id ?? device.id], ['链路', status], ['地址', device.host], ['固件版本', info?.version], ['ESP-IDF', info?.idf], ['可用堆内存', info ? info.freeHeap + ' B' : null], ['最少可用内存', info ? info.minHeap + ' B' : null], ['最近响应', device.lastSeenAt]]))
      + panel('控制与恢复', `<p>${escape(device.error ?? '获取会话后可配置引脚并执行协议事务。')}</p><div class="form-actions">${button('status', '读取状态', busy || !online)}${button('reboot', '重启 C5', locked)}${button('boot-confirm', '确认本次启动', locked || !info?.pendingBoot)}</div><p>重启释放引脚与会话。目标电气连接需按板卡原理图确认。</p>`) + '</div>';
  } else if (deviceRoute.view === 'pins') {
    content = panel('协议引脚', '<p>默认无映射，协议之间不可共用 GPIO。下列上限为配置范围，实际高速信号需测量确认。</p><div class="panel-grid pins-grid">' + Object.entries(PROTOCOLS).map(([protocol, spec]) => {
      const current = detail?.pins?.find((item) => item.protocol === Number(protocol)) ?? { protocol: Number(protocol), count: 0, hz: 0, pins: [] };
      const options = Array.from({ length: 29 }, (_, pin) => pin).filter((pin) => (info?.allowedPins ?? 0) & (1 << pin));
      const observed = detail ? (hasFreshStatus(device.id) ? '设备已读回：' : '最近读回（待刷新）：') + (current.count ? current.pins.slice(0, current.count).map((pin) => 'GPIO ' + pin).join(' / ') + ' · ' + current.hz + (protocol === '2' ? ' baud' : ' Hz') : '未配置') : '设备引脚尚未读取。';
      return `<form class="control-form" data-form="pins" data-protocol="${protocol}"><h4>${spec.name}</h4><p class="muted">${escape(observed)}</p><fieldset ${locked ? 'disabled' : ''}><div class="form-row">${spec.roles.map((role, index) => `<label>${role}<select name="pin-${protocol}-${index}"><option value="">未配置</option>${options.map((pin) => `<option value="${pin}" ${current?.count > index && current.pins[index] === pin ? 'selected' : ''}>GPIO ${pin}</option>`).join('')}</select></label>`).join('')}<label>${protocol === '2' ? '波特率' : '时钟（Hz）'}<input name="hz-${protocol}" type="number" min="${protocol === '1' ? 1000 : 1}" max="${spec.maximum}" value="${current?.hz || spec.hz}" required></label></div><div class="form-actions"><button class="button button-primary" type="submit" data-focus="apply-pins-${protocol}">${icon('sliders')}应用 ${spec.name}</button>${button('disable', '释放 ' + spec.name, locked, `data-protocol="${protocol}"`)}</div></fieldset>${operationFeedback(device.id, 'pins', protocol)}</form>`;
    }).join('') + '</div>');
  } else if (deviceRoute.view === 'terminal') {
    content = panel('UART / SPI / I2C 事务', '<p>每次收发最多 1024 B，等待 1–100 ms。SPI 同时收发长度需相同；I2C 支持重复起始。</p><form class="control-form" data-form="bus"><fieldset ' + (locked ? 'disabled' : '') + '><div class="form-row"><label>协议<select name="protocol"><option value="2">UART</option><option value="3">SPI mode 0</option><option value="4">I2C</option></select></label><label>I2C 地址（十进制，8–119）<input type="number" name="address" min="0" max="127" value="80"></label><label>接收字节数<input type="number" name="receive" min="0" max="1024" value="0"></label><label>等待（ms）<input type="number" name="timeoutMs" min="1" max="100" value="50"></label></div><label>发送数据（十六进制）<textarea name="data" rows="4" maxlength="4096" placeholder="01 02 03"></textarea></label><button class="button button-primary" type="submit">' + icon('terminal') + '执行一次事务</button></fieldset></form>') + panel('返回数据', `<pre class="code-output" role="status">${escape(outputs.get(device.id + ':bus') ?? '尚未执行事务。')}</pre>`);
  } else if (deviceRoute.view === 'debug') {
    content = '<div class="panel-grid">' + panel('调试与 USB 适配器', '<p>OpenOCD 与 pyOCD 复用 CMSIS-DAP TCP。虚拟 USB 通过本机 USB/IP 客户端挂载；需要驱动和实际枚举验证。每个设备独占一个适配器。</p><div class="control-form"><label>接入方式<select name="adapter-type"><option value="openocd">OpenOCD / pyOCD TCP</option><option value="usb-dap">CMSIS-DAP v2 虚拟 USB</option><option value="usb-uart">UART CDC ACM 虚拟串口</option><option value="usb-spi">SPI USB 厂商事务</option><option value="usb-i2c">I2C USB 厂商事务</option></select></label></div><div class="form-actions">' + button('adapter-start', '启动适配器', locked) + button('adapter-stop', '停止适配器', locked) + '</div><pre class="code-output">' + escape(outputs.get(device.id + ':adapter') ?? '尚未启动适配器。') + '</pre>')
      + panel('CMSIS-DAP 命令', '<p>每条最多 1024 B。默认 00 F0 查询能力；目标访问前需配置 SWD 引脚。</p><form class="control-form" data-form="dap"><fieldset ' + (locked ? 'disabled' : '') + '><label>CMSIS-DAP 请求<textarea name="dap-data" rows="4" maxlength="4096">00 f0</textarea></label><button class="button button-primary" type="submit">' + icon('arrow') + '发送命令</button></fieldset></form><pre class="code-output" role="status">' + escape(outputs.get(device.id + ':dap') ?? '尚未发送命令。') + '</pre>') + '</div>';
  } else if (deviceRoute.view === 'ota') {
    content = '<div class="panel-grid">' + panel('签名镜像上传', '<p>选择 176 B manifest 与对应的 .bin。设备验证签名与完整镜像，并按设备检查点续传。上传成功后单独激活。</p><form class="control-form" data-form="ota"><fieldset ' + (locked ? 'disabled' : '') + '><label>签名 manifest<input type="file" name="manifest" required></label><label>C5 固件<input type="file" name="image" accept=".bin" required></label><button class="button button-primary" type="submit">上传并校验</button></fieldset></form><p id="upload-state" role="status">' + escape(uploads.get(device.id + ':ota')?.message ?? '等待文件。') + '</p><progress class="control-progress" id="upload-progress" max="100" value="' + (uploads.get(device.id + ':ota')?.progress ?? 0) + '" aria-label="传输进度"></progress>')
      + panel('设备更新状态', facts([['任务', ota?.jobId], ['阶段', ota ? OTA_PHASES.at(ota.phase) ?? '未知阶段' : '尚未读取'], ['已接收', ota ? `${ota.received} / ${ota.total} B` : null], ['持久化检查点', ota ? ota.checkpoint + ' B' : null], ['启动待确认', ota?.pendingBoot ? '是' : '否']]) + '<div class="form-actions">' + button('status', '读取状态', busy || !online) + button('ota/activate', '激活并重启', locked || ota?.phase !== 2) + button('ota/abort', '中止更新', locked || !ota?.jobId || ota.jobId === '0' || ota.phase === 3) + button('boot-confirm', '确认本次启动', locked || !info?.pendingBoot) + '</div><p>新镜像需在 45 秒内通过认证并确认启动，否则设备回滚。不要将外部 MCU 镜像发送到 C5 自身更新槽。</p>') + '</div>';
    content += '<div class="panel-grid">'
      + panel('UART / SPI 目标 MCU 更新', '<p>先配置 UART 或 SPI 引脚，再读取目标能力。上传单个签名包：184 B manifest 紧接目标镜像。C5 与目标更新代理分别验证签名；目标端负责试启动确认和回滚。目标板尚未完成硬件验收。</p><form class="control-form" data-form="target-ota"><fieldset ' + (locked ? 'disabled' : '') + '><label>目标链路<select name="target-protocol"><option value="2" ' + (targetProtocolChoice === 2 ? 'selected' : '') + '>UART</option><option value="3" ' + (targetProtocolChoice === 3 ? 'selected' : '') + '>SPI</option></select></label><label>完整签名包<input type="file" name="target-package" accept=".tbmcu,.bin,application/octet-stream" required></label><button class="button button-primary" type="submit">上传并校验目标镜像</button></fieldset></form><p id="target-upload-state" role="status">' + escape(uploads.get(device.id + ':target-ota')?.message ?? '请读取目标能力，并确认链路和板卡。') + '</p><progress class="control-progress" id="target-upload-progress" max="100" value="' + (uploads.get(device.id + ':target-ota')?.progress ?? 0) + '" aria-label="目标 MCU 固件传输进度"></progress><div class="form-actions">' + button('target-ota/info', '读取目标能力', locked) + button('target-ota/status', '读取目标状态', locked) + '</div>')
      + panel('目标更新状态与恢复', facts([['链路', targetInfo ? targetProtocolChoice === 2 ? 'UART' : 'SPI' : null], ['板卡', targetInfo?.boardId], ['Bootloader', targetInfo?.bootloaderVersion], ['能力位', targetInfo ? '0x' + targetInfo.capabilities.toString(16).padStart(2, '0') : null], ['单槽容量', targetInfo ? targetInfo.maxImageLength + ' B' : null], ['最大数据块', targetInfo ? targetInfo.maxChunk + ' B' : null], ['任务', target?.jobId], ['阶段', target ? TARGET_OTA_PHASES.at(target.phase) ?? '未知阶段' : '尚未读取'], ['已接收 / 总长', target ? target.received + ' / ' + target.total + ' B' : null], ['持久检查点', target ? target.checkpoint + ' B' : null], ['目标回滚序号', target?.rollbackIndex ?? targetInfo?.rollbackIndex], ['当前目标版本', target?.activeVersion ?? targetInfo?.activeVersion], ['启动结果', target ? TARGET_BOOT_RESULTS.at(target.bootResult) ?? '未知' : null]]) + '<div class="form-actions">' + button('target-ota/activate', '激活目标镜像', locked || target?.phase !== 2) + button('target-ota/abort', '中止目标更新', locked || !target || ![1, 2].includes(target.phase)) + '</div><p>激活只重启外部 MCU，不重启 C5。请求结果未知时先读目标状态，再决定是否重试。</p>')
      + '</div>';
  } else if (deviceRoute.view === 'wifi') {
    const blocker = bandBlocker(device);
    const peers = devices.filter((peer) => peer.id !== device.id).map((peer) => ({ peer, blocker: bandBlocker(peer) }));
    const available = peers.filter((item) => !item.blocker);
    const tuneStatus = blocker ? '当前设备' + blocker + '。'
      : !sessions[device.id] ? '先获取当前设备的控制权，再发起协商。'
        : available.length ? `可选择 ${available.length} 台候选设备。` : '暂无可参与协商的设备。';
    const bandForm = available.length ? `<form class="control-form" data-form="band"><fieldset ${locked || blocker ? 'disabled' : ''}>
      <label>协商设备<select name="peerId" required><option value="">选择另一台 C5</option>${available.map(({ peer }) => `<option value="${escape(peer.id)}">${escape(peer.name)} · 信道 ${escape(peer.info?.wifi?.channel)}${hasFreshStatus(peer.id) ? '' : ' · 引脚待核查'}</option>`).join('')}</select></label>
      <button class="button button-primary" type="submit" data-focus="band-submit">${icon('swap')}测量并协商切频</button></fieldset></form>` : '';
    const unavailable = peers.filter((item) => item.blocker);
    const peerReasons = unavailable.length ? '<details class="connection-details"><summary data-focus="band-blockers">查看其他设备的限制</summary><ul class="peer-reasons">'
      + unavailable.map(({ peer, blocker: reason }) => `<li><strong>${escape(peer.name)}</strong><span>${escape(reason)}</span></li>`).join('') + '</ul></details>' : '';
    content = '<div class="panel-grid wireless-panels">'
      + panel('无线调优', `<p class="tune-status"><strong>${escape(tuneStatus)}</strong></p><p>Gateway 会核对双方引脚占用并测量五轮。只有较差链路的评分提升至少 10 分才会尝试切换。</p>${bandForm}${operationFeedback(device.id, 'wifi', 'band')}${peerReasons}<pre class="code-output" role="status">${escape(outputs.get(device.id + ':band') ?? '尚未执行协商。')}</pre>`)
      + panel('当前无线链路', facts([['模式', info?.wifi ? info.wifi.ap ? 'C5 AP' : 'STA' : null], ['IP', info?.wifi?.ip], ['信道', info?.wifi?.channel], ['RSSI', info?.wifi ? info.wifi.rssi + ' dBm' : null], ['PHY（诊断）', info?.wifi?.phy], ['Wi-Fi 6 HE20', info?.wifi?.he20 === true ? '已协商' : info?.wifi?.he20 === false ? '未协商' : '未报告'], ['协商阶段', info?.bandStage]]))
      + panel('扫描候选网络', info?.wifi?.ap ? '<p>候选网络扫描由 STA C5 执行。请选择 STA 设备。</p>'
        : '<p>只扫描设备配置的 SSID；五轮 RSSI 中位数、观测次数和样本年龄来自 C5 本机扫描。</p>' + button('wifi/scan', '扫描 / 读取结果', locked) + '<pre class="code-output" role="status">' + escape(outputs.get(device.id + ':scan') ?? '尚未扫描。') + '</pre>') + '</div>';
  }
  content += operationFeedback(device.id, deviceRoute.view);
  const currentContent = contentOnly ? document.getElementById('device-view-content') : null;
  if (currentContent) { currentContent.innerHTML = content; return; }
  const ownership = sessions[device.id] ? '本页持有会话' : device.sessionActive ? '其他客户端持有会话' : '未获取控制权';
  root.innerHTML = `<a class="back-link" href="#/devices">${icon('back')}返回设备管理</a>`
    + '<div class="device-header">' + heading(device.name, `${device.id} · ${status} · ${ownership}`, sessionButtons(device))
    + `<div class="device-context"><p>${escape(deviceGuidance(device, status))}</p>${transportControl(device)}</div>${operationFeedback(device.id, deviceRoute.view, 'session')}</div>`
    + `<nav class="workspace-tabs" aria-label="设备功能">${Object.entries(VIEWS).map(([view, label]) => `<a href="${link(device.id, view)}" ${view === deviceRoute.view ? 'aria-current="page"' : ''}>${label}</a>`).join('')}</nav>`
    + `<section id="device-view-content" tabindex="-1" aria-label="${VIEWS[deviceRoute.view]}">${content}</section>`;
}
function invalidateStatus(id: string): void {
  statusFreshUntil.delete(id);
  statusReads.delete(id);
}
function hasFreshStatus(id: string): boolean { return (statusFreshUntil.get(id) ?? 0) > Date.now(); }
function readStatus(id: string, reconnect = false): Promise<void> {
  const pending = statusReads.get(id);
  if (pending && !reconnect) return pending;
  const read = api<C5Status>(path(id, reconnect ? '/refresh' : ''), reconnect ? 'POST' : 'GET').then((value) => {
    if (statusReads.get(id) !== read) return;
    details.set(id, value);
    statusFreshUntil.set(id, Date.now() + STATUS_FRESH_MS);
    const device = devices.find((item) => item.id === id);
    if (device) { device.info = value.info; device.ota = value.ota; }
  }).finally(() => { if (statusReads.get(id) === read) statusReads.delete(id); });
  statusReads.set(id, read);
  return read;
}
function cacheOta(id: string, ota: C5Ota): void {
  const detail = details.get(id); if (detail) details.set(id, { ...detail, ota });
  const device = devices.find((item) => item.id === id); if (device) device.ota = ota;
}
function cacheTarget(id: string, protocol: 2 | 3, state: C5TargetOta): void {
  const key = id + ':' + protocol;
  targetUpdates.set(key, state);
  const info = targetInfos.get(key);
  if (info) targetInfos.set(key, { ...info, status: state });
}
function refresh({ discover = false, paint = true } = {}): Promise<void> {
  if (refreshPending) {
    return discover ? refreshPending.catch(() => undefined).then(() => refresh({ discover, paint })) : refreshPending;
  }
  refreshing = true;
  refreshPending = readDeviceList(discover, paint).finally(() => { refreshPending = null; });
  return refreshPending;
}
async function readDeviceList(discover: boolean, paint: boolean): Promise<void> {
  const hash = location.hash;
  try {
    const value = await api<C5DeviceList>('/api/v1/c5' + (discover ? '/discover' : ''), discover ? 'POST' : 'GET'); devices = value.devices; discoveryError = value.discoveryError; setGatewayOnline(true);
    try { await refreshP4(); } catch { /* refreshP4 records its own error independently of C5. */ }
    if (discover && p4?.linkState === 'ready') {
      const routed = devices.filter((device) => !operations.has(device.id) && transportFor(device.id) !== 'wifi');
      await Promise.allSettled(routed.map(async (device) => {
        try { await readStatus(device.id, true); }
        catch (error: unknown) { report(error instanceof Error ? error.message : String(error), true); }
      }));
      if (routed.length) devices = (await api<C5DeviceList>('/api/v1/c5')).devices;
    }
    for (const id of new Set([...statusFreshUntil.keys(), ...statusReads.keys()])) {
      const device = devices.find((item) => item.id === id);
      if (!device || !isDeviceOnline(device)) invalidateStatus(id);
    }
    for (const [id, session] of Object.entries(sessions)) if (!devices.some((d) => d.id === id) || !session || (session.deadline <= Date.now() && !isBusy(id) && !renewing.has(id))) delete sessions[id];
    remember();
  } catch (error) {
    setGatewayOnline(false);
    statusFreshUntil.clear(); statusReads.clear();
    if (paint && location.hash === hash) { saveDraft(); render(); }
    throw error;
  } finally { refreshing = false; }
  if (paint && location.hash === hash && !isBusy()) { saveDraft(); render(); }
}
async function mutate(work: (result: (message: string, error?: boolean) => void) => Promise<void>, ids = [currentDeviceId()], action = '', placement = ''): Promise<void> {
  if (ids.some((id) => isBusy(id))) return;
  const subject = ids[0] && (route.page === 'device' || route.page === 'sessions')
    ? { deviceId: ids[0], view: route.page === 'device' ? route.view : route.page, action, placement } : undefined;
  const result = (message: string, error = false) => report(message, error, subject);
  if (subject) feedback.delete(subject.deviceId + ':' + subject.view);
  const focus = focusState(), hash = location.hash, session = sessions[ids[0]];
  saveDraft(); for (const id of ids) operations.add(id); render();
  try {
    await work(result);
    const id = ids[0];
    if (session && sessions[id] === session && session.deadline - Date.now() < 20000) sessions[id] = await api<C5Session>(path(id, '/session/' + encodeURIComponent(session.id) + '/renew'), 'POST');
    try { await refresh({ paint: false }); }
    catch (error) { report('设备清单刷新失败。' + errorText(error), true); }
  }
  catch (caught: unknown) {
    if (ids.length === 1 && isInvalidSession(caught) && sessions[ids[0]] === session) { delete sessions[ids[0]]; remember(); }
    result(errorText(caught), true);
  } finally {
    for (const id of ids) operations.delete(id);
    if (location.hash !== hash) saveDraft();
    render(); if (location.hash === hash) restoreFocus(focus);
  }
}
async function command<T = C5Exchange>(id: string, action: string, body: Record<string, unknown> = {}): Promise<T> { return api<T>(path(id, '/' + action), 'POST', { sessionId: sessions[id]?.id, transport: transportFor(id), ...body }); }
async function writePins(id: string, configuration: { protocol: number; hz: number; pins: number[] }): Promise<void> {
  invalidateStatus(id);
  try { await api(path(id, '/pins'), 'PUT', { sessionId: sessions[id]?.id, transport: transportFor(id), ...configuration }); }
  catch (error) { await readStatus(id).catch(() => undefined); throw error; }
  await readStatus(id);
}
function output(id: string, type: string, value: C5Exchange): void { outputs.set(id + ':' + type, `${value.data || '(空响应)'} · ${value.byteLength} B · ${value.transactionMs} ms`); }
root.addEventListener('click', (event) => {
  const origin = event.target; if (!(origin instanceof Element)) return;
  const target = origin.closest<HTMLButtonElement>('button[data-action]'); if (!target || target.disabled) return;
  const action = target.dataset.action; if (!action) return;
  if (action === 'p4-jump') {
    const bridgePanel = requiredElement<HTMLElement>('p4-panel');
    bridgePanel.focus({ preventScroll: true });
    bridgePanel.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
    return;
  }
  const id = target.dataset.id ?? currentDeviceId();
  const draftKey = JSON.stringify(route);
  const placement = action === 'disable' ? target.dataset.protocol
    : route.page === 'device' && ['acquire', 'release', 'reconnect'].includes(action) ? 'session' : '';
  return mutate(async (report) => {
    if (action === 'discover') { await refresh({ discover: true, paint: false }); report('设备发现完成。'); return; }
    if (action === 'retry-gateway') return;
    if (action === 'reconnect') {
      invalidateStatus(id);
      try {
        if (transportFor(id) !== 'wifi') await refreshP4();
        await readStatus(id, true);
      } catch (error) {
        await refresh({ paint: false }).catch(() => undefined);
        throw error;
      }
      report('探针身份与状态已读回。');
      return;
    }
    if (action === 'p4-refresh') { await refreshP4Ports(); report('串口列表已刷新。'); return; }
    if (action === 'p4-connect') {
      const selectedPort = drafts.get(JSON.stringify(route))?.['p4-port'];
      if (typeof selectedPort !== 'string' || !selectedPort) throw new Error('请手动选择 P4 应用 CDC 端口。');
      p4 = await api<P4BridgeState>('/api/v1/p4/connect', 'POST', { path: selectedPort }); p4Error = null; report('P4 应用 CDC 端口已打开；请继续验证 AP/C5 链路。'); return;
    }
    if (action === 'p4-disconnect') { await api('/api/v1/p4/disconnect', 'POST'); await refreshP4(); report('P4 数据桥已断开。'); return; }
    if (action === 'p4-ping') {
      try { await api('/api/v1/p4/ping', 'POST'); }
      catch (error) { await refreshP4().catch(() => undefined); throw error; }
      await refreshP4(); report('P4 到 AP C5 的 TBLK 链路已验证。'); return;
    }
    if (action === 'clear') { activity = []; return; }
    if (action === 'acquire') { sessions[id] = await api<C5Session>(path(id, '/session'), 'POST'); remember(); report('已获取设备会话。'); return; }
    if (action === 'release') { await api(path(id, '/session/' + encodeURIComponent(sessions[id].id)), 'DELETE'); delete sessions[id]; remember(); report('会话已释放。'); return; }
    if (action === 'status') { await readStatus(id); drafts.delete(draftKey); report('设备状态已更新。'); return; }
    if (action === 'disable') { await writePins(id, { protocol: Number(target.dataset.protocol), hz: 0, pins: [] }); drafts.delete(draftKey); report('协议引脚已释放。'); return; }
    if (action.startsWith('adapter-')) {
      if (action === 'adapter-start') { const value = await command<C5Adapter>(id, 'adapters', { type: drafts.get(JSON.stringify(route))?.['adapter-type'] ?? 'openocd' }); outputs.set(id + ':adapter', value.configuration); report('本机适配器已启动。'); }
      else { await command(id, 'adapters/stop'); outputs.delete(id + ':adapter'); report('适配器已停止。'); } return;
    }
    if (action.startsWith('target-ota/')) {
      if (action === 'target-ota/info') {
        const protocol = targetProtocol(drafts.get(JSON.stringify(route))?.['target-protocol']);
        const value = await command<C5TargetInfo>(id, action, { protocol });
        targetInfos.set(id + ':' + protocol, value); cacheTarget(id, protocol, value.status); report('目标能力与状态已读取。'); return;
      }
      if (action === 'target-ota/status') {
        const protocol = targetProtocol(drafts.get(JSON.stringify(route))?.['target-protocol']);
        const value = await command<C5TargetOta>(id, action, { protocol }); cacheTarget(id, protocol, value); report('目标更新状态已读取。'); return;
      }
      const protocol = targetProtocol(drafts.get(draftKey)?.['target-protocol']);
      const current = targetUpdates.get(id + ':' + protocol) ?? targetInfos.get(id + ':' + protocol)?.status;
      if (!current || current.jobId === '0') throw new Error('目标没有可操作的更新任务。');
      const value = await command<C5TargetOta>(id, action, { jobId: current.jobId });
      cacheTarget(id, protocol, value);
      report(action === 'target-ota/activate' ? '目标激活已接受；请读取状态确认试启动结果。' : '目标更新已中止。'); return;
    }
    const ota = details.get(id)?.ota ?? selected()?.ota;
    const value = await command(id, action, action.startsWith('ota/') ? { jobId: ota?.jobId } : {});
    if (action === 'wifi/scan') { outputs.set(id + ':scan', JSON.stringify(decodeScan(value.data), null, 2)); report('扫描结果已读取。'); }
    else if (action === 'reboot' || action === 'ota/activate') { delete sessions[id]; invalidateStatus(id); details.delete(id); remember(); report('设备正在重启，请重新连接后获取会话。'); }
    else if (action === 'ota/abort') { cacheOta(id, { jobId: '0', phase: 0, received: 0, checkpoint: 0, total: 0, pendingBoot: false }); await readStatus(id); report('更新任务已中止。'); }
    else { await readStatus(id); report('操作已完成。'); }
  }, [action === 'discover' || action === 'clear' || action.startsWith('p4-') ? '' : id], target.textContent?.trim(), placement);
});
root.addEventListener('change', (event) => {
  const origin = event.target; if (!(origin instanceof Element)) return;
  if (origin.tagName === 'SELECT' && ['p4-port', 'target-protocol'].includes((origin as HTMLSelectElement).name)) {
    saveDraft(); render(); return;
  }
  const select = origin.closest<HTMLSelectElement>('select[data-transport-id]');
  if (!select) return;
  const id = select.dataset.transportId, value = select.value;
  if (!id || !['wifi', 'p4-local', 'p4-peer'].includes(value)) return;
  if (isBusy(id)) { select.value = transportFor(id); return; }
  return mutate(async (report) => {
    const previous = transportFor(id);
    invalidateStatus(id);
    transports[id] = value as C5Transport;
    try { await readStatus(id, true); rememberTransports(); }
    catch (error) { transports[id] = previous; throw error; }
    report(value === 'wifi' ? 'C5 命令将通过 Gateway Wi-Fi 直连。' : 'C5 命令将通过已连接并验证的 P4 TBLK 链路发送。');
  }, [id], '切换数据路径');
});
function decodeScan(hex: string): C5ScanResult[] {
  const bytes = Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16)), view = new DataView(bytes.buffer);
  if (bytes.length < 4 || view.getUint32(0, true) > 16 || bytes.length !== 4 + view.getUint32(0, true) * 16) throw new Error('扫描响应长度无效。');
  return Array.from({ length: view.getUint32(0, true) }, (_, index) => { const offset = 4 + index * 16; return { bssid: [...bytes.slice(offset, offset + 6)].map((b) => b.toString(16).padStart(2, '0')).join(':'), channel: bytes[offset + 6], rssi: view.getInt8(offset + 7), wifi6: Boolean(bytes[offset + 8]), sightings: bytes[offset + 10], ageMs: view.getUint32(offset + 12, true) }; });
}
function upload<T>(id: string, endpoint: 'ota' | 'target-ota', body: Blob, protocol?: 2 | 3): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest(); xhr.open('POST', path(id, '/' + endpoint)); xhr.timeout = 190000; xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    const session = sessions[id]; if (!session) { reject(new Error('设备会话已过期，请重新获取控制权。')); return; }
    xhr.setRequestHeader('X-TetherBench-Session', session.id);
    xhr.setRequestHeader('X-TetherBench-Transport', transportFor(id));
    if (protocol !== undefined) xhr.setRequestHeader('X-TetherBench-Protocol', protocol === 2 ? 'uart' : 'spi');
    const target = endpoint === 'target-ota';
    const key = id + ':' + endpoint;
    const update = (message: string, progress = uploads.get(key)?.progress ?? 0) => {
      uploads.set(key, { message, progress });
      if (currentDeviceId() !== id || currentDeviceView() !== 'ota') return;
      const state = document.getElementById(target ? 'target-upload-state' : 'upload-state');
      const bar = document.getElementById(target ? 'target-upload-progress' : 'upload-progress');
      if (state) state.textContent = message;
      if (bar?.tagName === 'PROGRESS') (bar as HTMLProgressElement).value = progress;
    };
    update('正在上传，等待设备校验。', 0);
    xhr.upload.onprogress = (event) => update(event.loaded + ' B 已交给 Gateway，仍待设备校验。', event.lengthComputable && event.total > 0 ? event.loaded / event.total * 100 : 0);
    const recovery = target ? '请先读取目标 OTA 状态，再以相同签名包重试；C5 会从目标持久化检查点恢复。' : '请先读取设备 OTA 状态，再重新选择相同 manifest 和镜像；C5 会按已保存检查点续传。不要自动重放其他协议事务。';
    xhr.onerror = () => { const message = 'OTA 连接中断，设备接收结果未知。' + recovery; update(message); reject(new Error(message)); };
    xhr.ontimeout = () => { const message = 'OTA 上传超时，设备接收结果未知。' + recovery; update(message); reject(new Error(message)); };
    xhr.onload = () => {
      try {
        let raw: unknown;
        try { raw = JSON.parse(xhr.responseText); }
        catch { throw new Error('Gateway 返回了无效的 OTA 响应，设备接收结果未知。' + recovery); }
        if (xhr.status !== 200) {
          const error = gatewayResponseError(raw, xhr.status, 'OTA 请求失败，设备接收结果未知。');
          error.message += ' ' + recovery;
          throw error;
        }
        if (endpoint === 'ota' ? !validC5UploadState(raw) : !validTargetUploadState(raw)) throw new Error('Gateway 返回了无效的 OTA 状态，设备接收结果未知。' + recovery);
        update(uploadSuccessMessage(endpoint, raw as C5Ota | C5TargetOta), 100);
        resolve(raw as T);
      } catch (error) { update(errorText(error)); reject(error); }
    };
    xhr.send(body);
  });
}
root.addEventListener('submit', (event) => {
  const origin = event.target; if (!(origin instanceof Element)) return;
  const form = origin.closest<HTMLFormElement>('form[data-form]'); if (!form) return;
  event.preventDefault(); const data = new FormData(form), id = currentDeviceId(), type = form.dataset.form;
  if (!id || !type) return;
  const draftKey = JSON.stringify(route);
  return mutate(async (report) => {
    if (type === 'pins') {
      const rawProtocol = Number(form.dataset.protocol);
      if (!Object.hasOwn(PROTOCOLS, rawProtocol)) throw new Error('不支持该协议。');
      const protocol = rawProtocol as ProtocolId, device = selected();
      if (!device?.info) throw new Error('设备状态未就绪，请先读取状态。');
      const spec = PROTOCOLS[protocol];
      const value = pinSelection(protocol, spec.roles.map((_, index) => data.get(`pin-${protocol}-${index}`)), Number(data.get(`hz-${protocol}`)), device.info.allowedPins);
      if (hasFreshStatus(id)) for (const pin of value.pins) {
        const occupied = details.get(id)?.pins.find((item) => item.protocol !== protocol && item.pins.slice(0, item.count).includes(pin));
        if (occupied) throw new Error('GPIO ' + pin + ' 已被 ' + (PROTOCOLS[occupied.protocol as ProtocolId]?.name ?? '其他协议') + ' 占用，请先释放该协议并读取状态。');
      }
      await writePins(id, value); drafts.delete(draftKey); report('引脚配置已应用。');
    } else if (type === 'bus') { const protocol = Number(data.get('protocol')); output(id, type, await command(id, 'bus', { protocol, data: hexText(data.get('data')), address: protocol === 4 ? Number(data.get('address')) : 0, receive: Number(data.get('receive')), timeoutMs: Number(data.get('timeoutMs')) })); report('协议事务已完成。'); }
    else if (type === 'dap') { output(id, type, await command(id, 'dap', { data: hexText(data.get('dap-data')) })); report('CMSIS-DAP 响应已收到。'); }
    else if (type === 'ota') { const manifest = data.get('manifest'), image = data.get('image'); if (!(manifest instanceof File) || !(image instanceof File)) throw new Error('请选择签名 manifest 和 C5 固件镜像。'); if (manifest.size !== 176 || image.size < 288 || image.size > 0x1e0000) throw new Error('manifest 必须为 176 B，镜像须符合 C5 分区大小。'); cacheOta(id, await upload<C5Ota>(id, 'ota', new Blob([manifest, image]))); await readStatus(id); report('镜像已由设备校验，可以单独激活。'); }
    else if (type === 'target-ota') { const image = data.get('target-package'), protocol = targetProtocol(data.get('target-protocol')); if (!(image instanceof File)) throw new Error('请选择完整的目标 MCU 签名包。'); if (image.size < 185 || image.size > 184 + 0x1e0000) throw new Error('目标包必须包含 184 B manifest 和有效镜像，且不能超过支持的传输大小。'); const state = await upload<C5TargetOta>(id, 'target-ota', image, protocol); cacheTarget(id, protocol, state); report(uploadSuccessMessage('target-ota', state)); }
    else if (type === 'band') {
      const peerId = data.get('peerId');
      const result = await api<C5BandResult>(path(id, '/wifi/negotiate'), 'POST', { sessionId: sessions[id]?.id, peerId, peerSessionId: typeof peerId === 'string' ? sessions[peerId]?.id : undefined }, 60000).catch((error: GatewayError) => {
        const messages: Record<string, string> = {
          candidate_not_better: '保留当前信道。候选信道的评分提升未达到 10 分。',
          no_common_candidate: '保留当前信道。两台探针未找到稳定的共同候选信道。',
          device_resources_busy: '请先释放两台探针的 SWD 和总线引脚，再重新测量。',
          band_rollback_unconfirmed: '回退结果待确认。请先分别读取两台探针的当前信道。',
        };
        if (error.code && Object.hasOwn(messages, error.code)) error.message = messages[error.code];
        throw error;
      });
      invalidateStatus(id);
      if (typeof peerId === 'string') invalidateStatus(peerId);
      outputs.set(id + ':band', '信道 ' + result.channel + ' · 当前 ' + result.score.current + ' → 候选 ' + result.score.candidate + ' · 双端五样本已确认');
      report('两台 C5 已确认切换到共同信道。');
    }
  }, type === 'band' && typeof data.get('peerId') === 'string' ? [id, String(data.get('peerId'))] : [id],
  form.querySelector?.('button[type="submit"]')?.textContent?.trim(), type === 'pins' ? form.dataset.protocol : type === 'band' ? type : '');
});
async function navigate(): Promise<void> {
  const previous = route;
  saveDraft(); route = parseRoute(location.hash);
  const ports = route.page === 'devices' && !p4Ports && !p4PortsLoading ? refreshP4Ports() : null;
  render();
  const withinDevice = previous.page === 'device' && route.page === 'device' && previous.id === route.id && previous.view !== route.view;
  const content = withinDevice ? document.getElementById('device-view-content') : null;
  const activeView = content ?? requiredElement<HTMLElement>(route.page === 'simulation' ? 'prototype-view' : 'wireless-view');
  scrollTo({ top: 0, behavior: 'instant' });
  (content ?? requiredElement<HTMLElement>(route.page === 'simulation' ? 'page-title' : 'c5-page-title')).focus({ preventScroll: true });
  routeAnimation?.cancel();
  const views = Object.keys(VIEWS);
  const direction = withinDevice && views.indexOf(route.view!) < views.indexOf(previous.view!) ? -1 : 1;
  const offset = content ? `translateX(${direction * 6}px)` : 'translateY(6px)';
  routeAnimation = matchMedia('(prefers-reduced-motion: reduce)').matches ? null : activeView.animate?.(
    [{ opacity: .72, transform: offset }, { opacity: 1, transform: 'none' }],
    { duration: content ? 170 : 210, easing: 'cubic-bezier(.22, 1, .36, 1)' },
  ) ?? null;
  if (ports) {
    try { await ports; } catch (error) { report('读取串口失败。' + errorText(error), true); }
    if (route.page === 'devices' && !isBusy()) { saveDraft(); render(); }
    return;
  }
  const device = selected();
  if (route.page === 'device' && device && isDeviceOnline(device) && !isBusy() && !hasFreshStatus(device.id)) {
    const hash = location.hash, transition = routeAnimation;
    try {
      await readStatus(device.id);
      await transition?.finished?.catch(() => undefined);
      if (location.hash === hash && !isBusy()) { saveDraft(); render(true); }
    } catch (error) {
      if (location.hash === hash) report(errorText(error), true);
    }
  }
}
addEventListener('hashchange', navigate);
const skipLink = document.querySelector<HTMLAnchorElement>('.skip-link');
skipLink?.addEventListener('click', (event) => { event.preventDefault(); requiredElement<HTMLElement>('main-content').focus(); });
async function refreshVisible(): Promise<void> {
  if (document.hidden) return;
  try { await refresh({ paint: route.page === 'devices' || route.page === 'sessions' }); }
  finally {
    if (route.page === 'device' && !isBusy() && renderedDeviceControls !== deviceControlsState()) { saveDraft(); render(); }
  }
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void refreshVisible().catch((error: unknown) => report(errorText(error), true));
});
const renewing = new Set<string>();
async function refreshPeriodically(): Promise<void> {
  try { await refreshVisible(); }
  catch (error: unknown) { report(errorText(error), true); }
  finally { setTimeout(refreshPeriodically, 20000); }
}
async function tick(): Promise<void> {
  setTimeout(tick, 20000);
  try {
    await Promise.allSettled(Object.entries(sessions).map(async ([id, session]) => {
      if (isBusy(id) || renewing.has(id)) return;
      renewing.add(id);
      try {
        const renewed = await api<C5Session>(path(id, '/session/' + encodeURIComponent(session.id) + '/renew'), 'POST');
        if (sessions[id] === session) { sessions[id] = renewed; sessionWarnings.delete(id); }
      }
      catch (caught: unknown) {
        if (sessions[id] !== session) return;
        if (isInvalidSession(caught)) { delete sessions[id]; sessionWarnings.delete(id); }
        else if (!sessionWarnings.has(id)) { sessionWarnings.add(id); report('暂时无法续约 ' + id + ' 的会话；本机保留会话标识，并将在下一轮重试。' + errorText(caught), true); }
      } finally { renewing.delete(id); remember(); }
    }));
  } catch (error: unknown) { report(errorText(error), true); }
}
render();
refresh().then(async () => {
  await Promise.allSettled(Object.entries(sessions).map(async ([id, session]) => {
    try { const saved = await api<C5Session>(path(id, '/session/' + encodeURIComponent(session.id))); if (sessions[id] === session) sessions[id] = saved; }
    catch (caught: unknown) {
      if (sessions[id] !== session) return;
      if (isInvalidSession(caught)) delete sessions[id];
      else report('暂时无法验证 ' + id + ' 的已保存会话；已保留标识供后续续约。' + errorText(caught), true);
    }
  }));
  remember();
}).catch((error: unknown) => report(errorText(error), true)).then(navigate)
  .catch((error: unknown) => report(errorText(error), true));
setTimeout(tick, 20000);
setTimeout(refreshPeriodically, 20000);
