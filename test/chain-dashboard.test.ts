import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderChainDashboard } from '../apps/console/chain-dashboard.ts';
import type { ChainDashboardState } from '../apps/console/chain-dashboard.ts';

function fixture(): ChainDashboardState {
  const ap = { id: 'c5-001122334455', wifi: { ap: true, ip: '192.168.4.1', channel: 36, rssi: -40, he20: true } };
  const sta = { id: 'c5-aabbccddeeff', wifi: { ap: false, ip: '192.168.4.2', channel: 36, rssi: -45, he20: true } };
  return {
    gatewayOnline: true,
    p4: { portOpen: true, port: { path: 'COM10', usbSpeed: 'not-reported' }, linkState: 'ready', ap: { role: 'AP C5', channel: 36, rssiDbm: -40 } },
    devices: [{ id: 'ap', name: 'Bench AP', host: 'p4-local', connected: true, info: ap, lastSeenAt: '2026-11-29T10:00:00Z', error: null },
      { id: 'sta', name: 'Bench STA', host: 'p4-peer', connected: true, info: sta, lastSeenAt: '2026-11-29T10:00:01Z', error: null }],
    transports: { ap: 'p4-local', sta: 'p4-peer' },
    details: new Map([['sta', { info: sta, pins: [
      { protocol: 1, count: 2, hz: 1000000, pins: [2, 3, -1, -1] },
      { protocol: 2, count: 0, hz: 0, pins: [-1, -1, -1, -1] },
      { protocol: 3, count: 4, hz: 1000000, pins: [4, 5, 6, 7] },
      { protocol: 4, count: 0, hz: 0, pins: [-1, -1, -1, -1] },
    ] }]]),
  };
}

function card(html: string, name: string): string {
  const match = html.match(new RegExp(`<article[^>]*aria-label="${name}的连接与协议"[^>]*>([\\s\\S]*?)</article>`));
  assert.ok(match, 'Expected a card for ' + name); return match[1];
}

test('dashboard displays the P4/AP/STA path without confusing RPC diagnostics with target acceptance', () => {
  const html = renderChainDashboard(fixture());
  assert.match(html, /电脑 \/ Gateway/); assert.match(html, /P4 业务 USB/); assert.match(html, /AP C5/); assert.match(html, /STA C5 \/ 无线段/);
  assert.match(html, /身份最近响应/); assert.match(html, /1 台在线/);
  assert.match(html, /USB 速度<\/dt><dd>未报告/); assert.doesNotMatch(html, /480 Mbit|High-Speed|硬件验收通过<\/span>/);
  assert.match(html, /INFO、PING 和 CONFIG 均不代表目标协议硬件验收通过/);
  const sta = card(html, 'Bench STA');
  for (const name of ['SWD', 'UART', 'SPI', 'I2C']) assert.match(sta, new RegExp(`<dt>${name}</dt>`));
  assert.match(sta, /<dt>SWD<\/dt><dd><span class="badge">已配置<\/span>/);
  assert.match(sta, /<dt>UART<\/dt><dd><span class="badge">未配置<\/span>/);
  assert.equal((sta.match(/硬件未验收/g) ?? []).length, 4);
  assert.match(sta, /SWCLK GPIO 2；SWDIO GPIO 3；1000000 Hz/);
  assert.equal((card(html, 'Bench AP').match(/配置未读取/g) ?? []).length, 4);
});

test('selected P4 routes cannot turn an existing direct Wi-Fi connection into a verified P4 path', () => {
  const state = fixture(); state.devices = state.devices.map((device) => ({ ...device, host: '192.168.4.2' }));
  const html = renderChainDashboard(state);
  assert.match(html, /peer 路径未验证/); assert.doesNotMatch(html, /1 台在线/);
  const sta = card(html, 'Bench STA');
  assert.match(sta, /路径待刷新/); assert.match(sta, /当前响应路径<\/dt><dd>Gateway 直连 C5 Wi-Fi/);
  assert.doesNotMatch(sta, /badge online/);
});

test('a lost P4 link cannot leave cached online device records showing a live routed path', () => {
  for (const p4Error of [null, '<USB link lost>']) {
    const state = fixture();
    if (!p4Error) state.p4 = { ...state.p4!, portOpen: false, linkState: 'offline' };
    state.p4Error = p4Error;
    const html = renderChainDashboard(state);
    assert.doesNotMatch(html, /身份最近响应|1 台在线/);
    assert.match(card(html, 'Bench STA'), /P4 未就绪/);
    assert.match(card(html, 'Bench STA'), /已配置（缓存）/);
    assert.doesNotMatch(card(html, 'Bench STA'), /badge online/);
    if (p4Error) assert.match(html, /&lt;USB link lost&gt;/);
  }
});

test('an offline AP link leaves routed STA status unverified and direct Wi-Fi independent', () => {
  const state = fixture();
  state.p4 = { ...state.p4!, linkState: 'offline', ap: null };
  state.devices = state.devices.map((device) => ({ ...device, connected: false }));
  const html = renderChainDashboard(state);
  assert.match(html, /AP 链路离线，STA 待验证/);
  assert.match(card(html, 'Bench STA'), /<span class="badge">P4 未就绪<\/span>/);
  state.transports = { sta: 'wifi' };
  assert.match(card(renderChainDashboard(state), 'Bench STA'), /<span class="badge">离线<\/span>/);
});

test('a cached P4 PING without an AP identity response cannot report a currently online AP', () => {
  const state = fixture(); state.devices = []; state.details = new Map();
  const html = renderChainDashboard(state);
  assert.match(html, /AP C5<\/strong> <span class="badge">上次 PING 成功，当前未复测<\/span>/);
  assert.match(html, /上次 PING 缓存；刷新状态不会重新 PING/);
  assert.doesNotMatch(html, /身份最近响应|1 台在线/);
});

test('direct Wi-Fi devices stay separate from an unavailable P4 path and old hardware details', () => {
  const state = fixture(); state.p4 = null;
  state.transports = { sta: 'wifi' };
  state.devices = [{ ...state.devices[1], host: '192.168.4.2', info: { ...state.devices[1].info!, id: 'c5-000000000001' } }];
  const html = renderChainDashboard(state), sta = card(html, 'Bench STA');
  assert.match(sta, /badge online">在线/); assert.match(sta, /Gateway 直连 C5 Wi-Fi/);
  assert.match(html, /peer 路径未验证/); assert.equal((sta.match(/配置未读取/g) ?? []).length, 4);
  assert.doesNotMatch(sta, /<span class="badge">已配置/);
});

test('offline and missing details remain distinct from unconfigured pins, and cached configurations are labelled', () => {
  const state = fixture(); state.devices = state.devices.map((device) => ({ ...device, connected: false }));
  const html = renderChainDashboard(state), sta = card(html, 'Bench STA'), ap = card(html, 'Bench AP');
  assert.match(sta, /缓存；不表示设备当前在线/); assert.match(sta, /已配置（缓存）/); assert.match(sta, /未配置（缓存）/);
  assert.match(ap, /配置未读取/); assert.doesNotMatch(ap, /<span class="badge">未配置/);
  assert.doesNotMatch(sta, /badge online/); assert.match(html, /peer 路径未验证/);
});

test('role mismatches, missing INFO and unavailable Gateway status never imply an online routed endpoint', () => {
  for (const kind of ['role', 'info', 'gateway'] as const) {
    const state = fixture();
    if (kind === 'gateway') state.gatewayOnline = false;
    else state.devices = state.devices.map((device) => device.id !== 'sta' ? device
      : { ...device, info: kind === 'info' ? null : { ...device.info!, wifi: { ...device.info!.wifi!, ap: true } } });
    const html = renderChainDashboard(state), sta = card(html, 'Bench STA');
    assert.match(sta, new RegExp(kind === 'role' ? '角色不匹配' : kind === 'info' ? '身份未读取' : '状态待刷新'));
    assert.doesNotMatch(sta, /badge online/); assert.match(html, /peer 路径未验证/);
  }
});

test('dashboard escapes device, bridge and error text and uses only native keyboard links', () => {
  const state = fixture();
  state.devices = [{ ...state.devices[1], id: 'sta" onmouseover="bad', name: '<script>bad</script>', error: '<img src=x onerror=bad>' }];
  state.p4 = { ...state.p4!, port: { path: 'COM10" onclick="bad', usbSpeed: '<reported>' }, ap: { ...state.p4!.ap!, role: '<role>' } };
  const html = renderChainDashboard(state);
  assert.match(html, /&lt;script&gt;bad&lt;\/script&gt;/); assert.match(html, /&lt;img src=x onerror=bad&gt;/);
  assert.match(html, /COM10&quot; onclick=&quot;bad/); assert.match(html, /&lt;role&gt;/); assert.match(html, /&lt;reported&gt;/);
  assert.match(html, /href="#\/devices\/sta%22%20onmouseover%3D%22bad\/pins"/);
  assert.doesNotMatch(html, /<script|<img|javascript:|<button|tabindex=|\sonmouseover="|\sonclick="/);
  assert.match(html, /<ol class="connection-steps" aria-label=/); assert.match(html, /<nav class="form-actions" aria-label=/);
});

test('rendering is deterministic, does not mutate the current snapshot and provides an honest empty state', () => {
  const state = fixture(), snapshot = JSON.stringify({ ...state, details: [...state.details] });
  assert.equal(renderChainDashboard(state), renderChainDashboard(state));
  assert.equal(JSON.stringify({ ...state, details: [...state.details] }), snapshot);
  const html = renderChainDashboard({ p4: null, devices: [], transports: {}, details: new Map() });
  assert.match(html, /服务状态未读取/); assert.match(html, /尚无已配置 C5/); assert.match(html, /peer 路径未验证/);
  assert.doesNotMatch(html, /badge online/);
});
