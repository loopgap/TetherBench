// TetherBench console. Zero dependencies, no build step, served as /app.js by the Gateway.
// Security: every server-provided string (device id/name/capabilities, exchange data,
// error messages) is attacker-controllable — any local process can register a device.
// All rendering therefore goes through textContent/createElement only. No HTML-string
// sinks of any kind, no string-built markup, no inline handlers or styles.

const API = '/api/v1';
const POLL_MS = 2000;            // inventory refresh interval
const HEARTBEAT_MS = 5000;       // browser test probe heartbeat interval (timeout is 15 s)
const MAX_DATA_BYTES = 4096;     // exchange limit, UTF-8 bytes
const FETCH_TIMEOUT_MS = 5000;   // request budget for polling and actions

const ELEMENT_IDS = [
  'service-dot', 'service-label', 'project-version', 'stat-devices', 'stat-sessions',
  'refresh-button', 'connect-button', 'connect-error',
  'offline-banner', 'offline-detail', 'offline-retry',
  'device-count', 'device-list', 'empty-state', 'list-freshness',
  'selected-name', 'selected-id', 'selected-caps', 'selected-seen',
  'session-state', 'session-state-text', 'acquire-button', 'release-button',
  'disconnect-button', 'session-error', 'exchange-form', 'exchange-data',
  'exchange-bytes', 'exchange-error', 'exchange-button', 'exchange-result', 'announcer',
];
const el = Object.fromEntries(ELEMENT_IDS.map((id) => [id, document.getElementById(id)]));

let devices = [];
let health = null;
let selectedDeviceId = null;
let session = null;              // { id, deviceId, createdAt } for the session this tab holds
let browserProbeId = null;       // id of the probe this tab registered (heartbeat target)
let heartbeatTimer = null;
let pollTimer = null;
let pollInFlight = false;        // guards against overlapping poll requests
let gatewayOnline = false;
let lastPollAt = null;
let actionInFlight = false;      // disables all action buttons while one action runs
const deviceRows = new Map();    // device id -> <li> slot, reused across polls to preserve focus

// Human-readable guidance per Gateway error code (contracts/gateway-conformance.md).
const ERROR_GUIDANCE = {
  session_busy: 'Another client holds the debug session for this probe. Wait for it to release, or disconnect the probe to force-release.',
  device_exists: 'A device with this ID is already registered. Choose a different ID.',
  device_not_found: 'The probe is no longer registered — its heartbeat likely expired (probes go offline after ~15 s without one).',
  session_not_found: 'The session is gone — the probe was disconnected or its heartbeat expired. Select a probe and acquire a new session.',
  data_too_large: `Payload exceeds the 4096 UTF-8-byte limit (multibyte characters count as 2–4 bytes each).`,
  body_too_large: 'The request body exceeds 16 KiB. Shorten the payload.',
  invalid_data: 'The exchange payload must be a string.',
  device_limit: 'The prototype supports at most 64 devices. Disconnect one first.',
  invalid_device_id: 'Device ID must start with a letter or digit and contain only letters, digits, dots, underscores, and hyphens (max 64 chars).',
  invalid_device_name: 'Device name must be 1–64 characters after trimming.',
  invalid_capabilities: 'Capabilities must be at most 16 lowercase names matching [a-z][a-z0-9._-]*.',
  duplicate_capability: 'Capabilities must be unique per device.',
  origin_not_allowed: 'Cross-origin request rejected. Open the console from the Gateway address (127.0.0.1 or localhost).',
  invalid_host: 'The Gateway only accepts requests addressed to 127.0.0.1:<port> or localhost:<port>.',
  unsupported_media_type: 'Request body must be application/json.',
  method_not_allowed: 'This endpoint does not accept the request method used.',
  invalid_json: 'The request body is not valid JSON.',
  invalid_device: 'The device must be a JSON object.',
  empty_body: 'A JSON request body is required.',
  invalid_path: 'The request path has invalid percent-encoding.',
  invalid_url: 'The request URL is invalid.',
  bad_request: 'The request was malformed at the transport layer (for example Content-Length and Transfer-Encoding were both present).',
  not_implemented: 'This Gateway does not support the transfer encoding used (chunked request bodies are rejected).',
  internal_error: 'The Gateway reported an internal error. Try again or restart the Gateway.',
  not_found: 'Unknown endpoint.',
  gateway_offline: 'Cannot reach the local Gateway. Check that it is running (npm run dev) and retry.',
};

class GatewayError extends Error {
  constructor(message, { status = 0, code = '' } = {}) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function describeError(error) {
  // Object.hasOwn guard: error.code is server-provided, so a code like
  // "constructor" or "__proto__" must not resolve up the prototype chain.
  if (error instanceof GatewayError && error.code && Object.hasOwn(ERROR_GUIDANCE, error.code)) {
    return ERROR_GUIDANCE[error.code];
  }
  return error instanceof Error ? error.message : 'Unknown failure.';
}

async function request(path, { method = 'GET', body } = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(`${API}${path}`, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
  } catch {
    throw new GatewayError('Gateway is unreachable.', { status: 0, code: 'gateway_offline' });
  } finally {
    clearTimeout(timeout);
  }
  let parsed = null;
  if (response.status !== 204) {
    try {
      parsed = await response.json();
    } catch {
      parsed = null;
    }
  }
  if (!response.ok) {
    throw new GatewayError(parsed?.error?.message ?? `Request failed (${response.status}).`, {
      status: response.status,
      code: parsed?.error?.code ?? '',
    });
  }
  return parsed;
}

function announce(message) {
  el.announcer.textContent = message;
}

const ERROR_SINKS = {
  connect: el['connect-error'],
  session: el['session-error'],
  exchange: el['exchange-error'],
};

// Per-action visible error reporting; clears every other sink so stale messages do not linger.
function showError(area, message) {
  for (const [name, node] of Object.entries(ERROR_SINKS)) {
    if (name === area && message) {
      node.textContent = message;
      node.hidden = false;
    } else {
      node.textContent = '';
      node.hidden = true;
    }
  }
}

function setBusy(busy) {
  actionInFlight = busy;
  render();
}

// Wraps an action: disables buttons while in flight, routes errors to the visible sink + announcer.
async function runAction(area, fn) {
  if (actionInFlight) return null;
  setBusy(true);
  showError(area, '');
  try {
    const result = await fn();
    return result;
  } catch (error) {
    const guidance = describeError(error);
    if (error instanceof GatewayError && error.code === 'gateway_offline') {
      setOffline(error);
      announce('Gateway offline. Refreshing stopped.');
    } else {
      showError(area, guidance);
      announce(guidance);
    }
    return null;
  } finally {
    setBusy(false);
  }
}

function relativeSeen(isoTimestamp) {
  const time = Date.parse(isoTimestamp);
  if (!Number.isFinite(time)) return 'unknown';
  const seconds = Math.max(0, Math.round((Date.now() - time) / 1000));
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds} s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  return `${Math.floor(minutes / 60)} h ago`;
}

function setStatus(text, tone) {
  el['service-label'].textContent = text;
  el['service-dot'].className = `state-dot ${tone}`;
}

function setOffline(error) {
  gatewayOnline = false;
  setStatus('Gateway offline', 'offline');
  el['offline-detail'].textContent = `${describeError(error)} Inventory below is stale.`;
  el['offline-banner'].hidden = false;
  el['list-freshness'].textContent = lastPollAt
    ? `Stale · last seen ${relativeSeen(lastPollAt.toISOString())}`
    : 'Stale';
  render();
}

function setOnline(currentHealth) {
  gatewayOnline = true;
  health = currentHealth;
  lastPollAt = new Date();
  el['offline-banner'].hidden = true;
  setStatus('Gateway online', 'online');
  el['project-version'].textContent = currentHealth.version;
  el['stat-devices'].textContent = String(currentHealth.devices);
  el['stat-sessions'].textContent = String(currentHealth.sessions);
}

async function refresh({ silent = true } = {}) {
  if (pollInFlight) return;
  pollInFlight = true;
  // 立即同步禁用，否则用户点击后要等请求返回才看到反馈——期间的点击全被
  // pollInFlight 吞掉，看起来像按钮坏了。恢复由 finally 里的 updateFreshness 负责。
  el['refresh-button'].disabled = true;
  try {
    const [currentHealth, list] = await Promise.all([request('/health'), request('/devices')]);
    devices = Array.isArray(list?.devices) ? list.devices : [];
    setOnline(currentHealth);
    reconcile();
    render();
    if (!silent) announce('Device list refreshed.');
  } catch (error) {
    setOffline(error);
    if (!silent) announce(describeError(error));
  } finally {
    pollInFlight = false;
    updateFreshness();
  }
}

function updateFreshness() {
  // 刷新按钮在轮询在途时禁用：否则点击会静默无响应（refresh 直接 return），
  // 看起来像按钮坏了。此处在 finally 中同步，保证轮询结束后恢复可用。
  el['refresh-button'].disabled = actionInFlight || pollInFlight;
  if (!gatewayOnline) return; // offline banner owns the freshness copy
  el['list-freshness'].textContent = lastPollAt
    ? `Updated ${relativeSeen(lastPollAt.toISOString())}`
    : 'Simulation only';
}

// Drop local state whose backing resource vanished (heartbeat expiry, another client, deletion).
function reconcile() {
  const selected = devices.find((device) => device.id === selectedDeviceId);
  if (!selected && selectedDeviceId !== null) {
    const wasSelected = selectedDeviceId;
    selectedDeviceId = null;
    if (wasSelected === browserProbeId) stopHeartbeat();
    announce(`Probe ${wasSelected} is no longer registered and was deselected.`);
  }
  if (session && !devices.some((device) => device.id === session.deviceId)) {
    session = null;
    el['exchange-result'].textContent = 'Session ended — the probe was removed. No further exchanges.';
    announce('Your session ended because its probe was removed.');
  }
  if (browserProbeId && !devices.some((device) => device.id === browserProbeId)) {
    browserProbeId = null;
    stopHeartbeat();
  }
}

function deviceStatusInfo(device) {
  // Status is never color alone: text always names the state.
  if (device.id === session?.deviceId) return { text: 'Held by you', badge: 'badge-active' };
  if (device.sessionActive) return { text: 'Held elsewhere', badge: 'badge-busy' };
  return { text: 'Free', badge: 'badge-free' };
}

function deviceCaps(device) {
  return Array.isArray(device.capabilities) ? device.capabilities : [];
}

function createDeviceRow(device) {
  const row = document.createElement('li');
  row.className = 'device-row-slot';
  row.setAttribute('role', 'listitem');

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'device-row';
  button.dataset.deviceId = device.id;

  const main = document.createElement('span');
  main.className = 'device-main';
  const name = document.createElement('span');
  name.className = 'device-name';
  const id = document.createElement('span');
  id.className = 'device-id mono';
  id.textContent = typeof device.id === 'string' ? device.id : '?';
  const capabilities = document.createElement('span');
  capabilities.className = 'device-capabilities mono';
  main.append(name, id, capabilities);

  const aside = document.createElement('span');
  aside.className = 'device-aside';
  const badge = document.createElement('span');
  const badgeDot = document.createElement('span');
  badgeDot.className = 'badge-dot';
  badgeDot.setAttribute('aria-hidden', 'true');
  const badgeText = document.createElement('span');
  badge.append(badgeDot, badgeText);
  const seen = document.createElement('span');
  seen.className = 'device-seen';
  aside.append(badge, seen);

  button.append(main, aside);
  row.append(button);
  // 可变节点引用缓存，供 updateDeviceRow 就地更新而不重建结构（保住焦点）。
  row._parts = { button, name, capabilities, badge, badgeText, seen };
  updateDeviceRow(row, device);
  return row;
}

// 就地更新一行内容；不动 DOM 结构，故 document.activeElement 得以保留。
function updateDeviceRow(row, device) {
  const { button, name, capabilities, badge, badgeText, seen } = row._parts;
  name.textContent = typeof device.name === 'string' ? device.name : '(unnamed)';
  const caps = deviceCaps(device);
  capabilities.textContent = caps.length > 0 ? caps.join(' · ') : 'no capabilities';
  const status = deviceStatusInfo(device);
  badge.className = `badge ${status.badge}`;
  badgeText.textContent = status.text;
  seen.textContent = `seen ${relativeSeen(device.lastSeenAt)}`;
  const isPressed = device.id === selectedDeviceId;
  button.setAttribute('aria-pressed', String(isPressed));
  button.classList.toggle('is-selected', isPressed);
}

// Keyed 协调：按 id 复用行，只在成员/顺序变化时增删。列表未变时仅就地更新文本，
// 轮询因此不会把键盘焦点从设备行踢回 <body>。
function renderDeviceList() {
  const list = el['device-list'];
  if (devices.length === 0) {
    el['empty-state'].hidden = false;
    list.replaceChildren(el['empty-state']);
    deviceRows.clear();
    return;
  }
  el['empty-state'].hidden = true;

  const nextIds = devices.map((device) => device.id);
  const nextIdSet = new Set(nextIds);
  // 删除已消失的行。
  for (const [id, row] of deviceRows) {
    if (!nextIdSet.has(id)) {
      row.remove();
      deviceRows.delete(id);
    }
  }
  // 复用或新建，并按顺序归位。
  let previous = null;
  for (const device of devices) {
    let row = deviceRows.get(device.id);
    if (row) {
      updateDeviceRow(row, device);
    } else {
      row = createDeviceRow(device);
      deviceRows.set(device.id, row);
    }
    // 仅在位置不对时移动节点，避免无谓的 DOM 重排。
    const expectedNext = previous ? previous.nextSibling : list.firstChild;
    if (row !== expectedNext) {
      list.insertBefore(row, previous ? previous.nextSibling : list.firstChild);
    }
    previous = row;
  }
}

function render() {
  el['device-count'].textContent = `${devices.length} connected`;
  renderDeviceList();

  const selected = devices.find((device) => device.id === selectedDeviceId) ?? null;
  el['selected-name'].textContent = selected
    ? (typeof selected.name === 'string' ? selected.name : '(unnamed)')
    : 'None selected';
  el['selected-id'].textContent = selected?.id ?? '–';
  const caps = selected && Array.isArray(selected.capabilities) ? selected.capabilities : [];
  el['selected-caps'].textContent = selected ? (caps.length > 0 ? caps.join(' · ') : 'none') : '–';
  el['selected-seen'].textContent = selected ? `seen ${relativeSeen(selected.lastSeenAt)}` : '–';

  let sessionText = 'No session';
  let sessionBadge = 'badge-neutral';
  if (session) {
    sessionText = 'Held by you';
    sessionBadge = 'badge-active';
  } else if (selected?.sessionActive) {
    sessionText = 'Held elsewhere';
    sessionBadge = 'badge-busy';
  }
  el['session-state'].className = `badge ${sessionBadge}`;
  el['session-state-text'].textContent = sessionText;

  el['acquire-button'].disabled = !gatewayOnline || actionInFlight || !selected || Boolean(session) || selected.sessionActive;
  el['release-button'].disabled = !gatewayOnline || actionInFlight || !session;
  el['disconnect-button'].disabled = !gatewayOnline || actionInFlight || !selected;
  el['exchange-button'].disabled = !gatewayOnline || actionInFlight || !session;
  // 与 updateFreshness 保持同一条件：render() 在轮询期间也会执行，
  // 只看 actionInFlight 会把刷新按钮重新启用，导致点击静默无效。
  el['refresh-button'].disabled = actionInFlight || pollInFlight;
  // 与其余动作按钮一致：离线时禁用。connect 会 POST 到网关，离线必失败，
  // 与其点击后只重显离线横幅，不如直接禁用，状态更一致。
  el['connect-button'].disabled = !gatewayOnline || actionInFlight || Boolean(browserProbeId);
}

function updateSeenLabels() {
  for (const button of el['device-list'].querySelectorAll('.device-row')) {
    const device = devices.find((candidate) => candidate.id === button.dataset.deviceId);
    if (device) button.querySelector('.device-seen').textContent = `seen ${relativeSeen(device.lastSeenAt)}`;
  }
  const selected = devices.find((device) => device.id === selectedDeviceId);
  el['selected-seen'].textContent = selected ? `seen ${relativeSeen(selected.lastSeenAt)}` : '–';
}

// --- polling: pauses when the tab is hidden, never stacks requests (pollInFlight) ---
function startPolling() {
  stopPolling();
  pollTimer = setInterval(() => {
    if (document.hidden) return;
    refresh();
    updateSeenLabels();
    updateFreshness();
  }, POLL_MS);
}

function stopPolling() {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    stopPolling();
  } else {
    refresh();
    startPolling();
  }
});

// --- device list: click selection + arrow-key navigation ---
el['device-list'].addEventListener('click', (event) => {
  const button = event.target.closest('.device-row');
  if (!button) return;
  if (session && session.deviceId !== button.dataset.deviceId) {
    announce('Release the active session before selecting another probe.');
    showError('session', 'Release the active session before selecting another probe.');
    return;
  }
  selectedDeviceId = button.dataset.deviceId;
  showError('session', '');
  render();
});

el['device-list'].addEventListener('keydown', (event) => {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  const rows = [...el['device-list'].querySelectorAll('.device-row')];
  if (rows.length === 0) return;
  event.preventDefault();
  const current = rows.indexOf(document.activeElement);
  let next;
  if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = rows.length - 1;
  else if (current === -1) next = 0;
  else next = (current + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
  rows[next].focus();
});

// --- browser test probe ---
function stopHeartbeat() {
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    if (document.hidden || !browserProbeId) return;
    request(`/devices/${encodeURIComponent(browserProbeId)}/heartbeat`, { method: 'POST' })
      .catch(() => {
        // Heartbeat loss means the probe will expire; the next poll reconciles and announces it.
      });
  }, HEARTBEAT_MS);
}

el['connect-button'].addEventListener('click', () => {
  runAction('connect', async () => {
    const id = `browser-${crypto.randomUUID().slice(0, 8)}`;
    const device = await request('/devices', {
      method: 'POST',
      body: { id, name: 'Browser test probe', capabilities: ['cmsis-dap', 'uart'] },
    });
    browserProbeId = device.id;
    selectedDeviceId = device.id;
    startHeartbeat();
    await refresh();
    announce('Browser test probe connected. Heartbeat every 5 s keeps it registered.');
  });
});

el['refresh-button'].addEventListener('click', () => {
  refresh({ silent: false });
});

el['offline-retry'].addEventListener('click', () => {
  refresh({ silent: false });
});

el['acquire-button'].addEventListener('click', () => {
  const deviceId = selectedDeviceId;
  if (!deviceId) return;
  runAction('session', async () => {
    session = await request(`/devices/${encodeURIComponent(deviceId)}/sessions`, { method: 'POST' });
    el['exchange-result'].textContent = 'Session acquired. No hardware is attached — exchange echoes simulated data only.';
    await refresh();
    announce('Debug session acquired.');
  });
});

el['release-button'].addEventListener('click', () => {
  if (!session) return;
  const sessionId = session.id;
  runAction('session', async () => {
    try {
      await request(`/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
    } catch (error) {
      // 服务端已无此会话（如设备心跳过期连带释放）：本地状态必须同步清空，
      // 否则按钮停留在"可释放"态直到设备消失。清空后重抛，交由 runAction 显示指引。
      if (error instanceof GatewayError && error.code === 'session_not_found') {
        session = null;
        await refresh();
      }
      throw error;
    }
    session = null;
    el['exchange-result'].textContent = 'Session released. No data exchanged.';
    await refresh();
    announce('Debug session released.');
  });
});

el['disconnect-button'].addEventListener('click', () => {
  const deviceId = selectedDeviceId;
  if (!deviceId) return;
  runAction('session', async () => {
    await request(`/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' });
    if (deviceId === browserProbeId) {
      browserProbeId = null;
      stopHeartbeat();
    }
    if (session?.deviceId === deviceId) session = null;
    selectedDeviceId = null;
    el['exchange-result'].textContent = 'Probe disconnected and any session released.';
    await refresh();
    announce('Probe disconnected and any session released.');
  });
});

// --- exchange: live byte budget (UTF-8, per contract) and byte-vs-char result ---
function utf8ByteLength(text) {
  return new TextEncoder().encode(text).length;
}

function updateByteCounter() {
  const bytes = utf8ByteLength(el['exchange-data'].value);
  el['exchange-bytes'].textContent = `${bytes} / ${MAX_DATA_BYTES} bytes`;
  el['exchange-bytes'].classList.toggle('over-limit', bytes > MAX_DATA_BYTES);
}

el['exchange-data'].addEventListener('input', updateByteCounter);

el['exchange-form'].addEventListener('submit', (event) => {
  event.preventDefault();
  if (!session) return;
  const sessionId = session.id;
  const payload = el['exchange-data'].value;
  runAction('exchange', async () => {
    const result = await request(`/sessions/${encodeURIComponent(sessionId)}/exchange`, {
      method: 'POST',
      body: { data: payload },
    });
    // byteLength is UTF-8 bytes. The character count is console-local display;
    // count code points ([...s]), not UTF-16 units (s.length) — astral chars
    // like emoji are one character but two .length units.
    const chars = [...payload].length;
    el['exchange-result'].textContent =
      `Echo OK · ${result.byteLength} bytes · ${chars} characters\n${result.data}`;
    announce(`Exchange completed: ${result.byteLength} bytes, ${chars} characters.`);
  });
});

// --- boot ---
(async function init() {
  updateByteCounter();
  render();
  await refresh({ silent: false });
  startPolling();
})();
