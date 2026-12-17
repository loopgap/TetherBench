import { PROTOCOLS } from './control-model.ts';

type Transport = 'wifi' | 'p4-local' | 'p4-peer';
interface Info {
  id: string;
  wifi: { ap: boolean; ip: string | null; channel: number; rssi: number; he20?: boolean | null } | null;
}
interface Device {
  id: string;
  name: string;
  host: string | null;
  connected: boolean;
  info: Info | null;
  lastSeenAt: string | null;
  error: string | null;
}
interface Detail { info: Info; pins: readonly { protocol: number; count: number; hz: number; pins: readonly number[] }[] }
interface Bridge {
  portOpen: boolean;
  port: { path: string; usbSpeed: string } | null;
  linkState: 'unchecked' | 'ready' | 'offline';
  ap: { role: string; channel: number; rssiDbm: number } | null;
}
export interface ChainDashboardState {
  p4: Bridge | null;
  devices: readonly Device[];
  transports: Readonly<Record<string, Transport>>;
  details: ReadonlyMap<string, Detail>;
  p4Error?: string | null;
  gatewayOnline?: boolean | null;
}

export const escape = (value: unknown): string => String(value ?? '—').replace(/[&<>"']/g,
  (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character] ?? character);
const badge = (text: string, online = false): string => `<span class="badge${online ? ' online' : ''}">${escape(text)}</span>`;
export const facts = (rows: ReadonlyArray<readonly [string, unknown]>): string => '<dl class="facts">'
  + rows.map(([label, value]) => `<dt>${escape(label)}</dt><dd>${escape(value)}</dd>`).join('') + '</dl>';
const routes: Record<Transport, string> = {
  wifi: 'Gateway 直连 C5 Wi-Fi',
  'p4-local': 'Gateway / P4 业务 USB / AP C5',
  'p4-peer': 'Gateway / P4 业务 USB / AP C5 / 无线 / STA C5',
};
const boundRoute = (device: Device): Transport | null => device.host === 'p4-local' || device.host === 'p4-peer'
  ? device.host : device.host ? 'wifi' : null;

export function deviceConnectionState(device: Device, state: Pick<ChainDashboardState, 'p4' | 'transports' | 'p4Error' | 'gatewayOnline'>): string {
  const { p4, transports, p4Error, gatewayOnline } = state;
  if (gatewayOnline === false) return '状态待刷新';
  const route = Object.hasOwn(transports, device.id) ? transports[device.id] : 'wifi';
  if (route !== 'wifi' && (p4Error || !p4?.portOpen || p4.linkState !== 'ready' || !p4.ap)) return 'P4 未就绪';
  if (!device.connected) return '离线';
  if (boundRoute(device) !== route) return '路径待刷新';
  if (!device.info) return '身份未读取';
  if (route !== 'wifi' && (!device.info.wifi || device.info.wifi.ap !== (route === 'p4-local'))) return '角色不匹配';
  return '在线';
}

export function renderChainDashboard(state: ChainDashboardState): string {
  const { p4, devices, transports, details, gatewayOnline, p4Error } = state;
  const selectedRoute = (device: Device): Transport => Object.hasOwn(transports, device.id) ? transports[device.id] : 'wifi';
  const usbOpen = gatewayOnline !== false && !p4Error && p4?.portOpen === true;
  const bridgeReady = usbOpen && p4?.linkState === 'ready' && p4.ap !== null;
  const deviceState = (device: Device): string => deviceConnectionState(device, state);
  const apDevices = devices.filter((device) => selectedRoute(device) === 'p4-local' && deviceState(device) === '在线');
  const staDevices = devices.filter((device) => selectedRoute(device) === 'p4-peer' && deviceState(device) === '在线');
  const steps: Array<{ name: string; status: string; online?: boolean; description: string }> = [
    { name: '电脑 / Gateway', status: gatewayOnline === true ? '最近请求成功' : gatewayOnline === false ? '最近请求失败' : '服务状态未读取',
      online: gatewayOnline === true, description: '浏览器使用本机 Gateway；页面已加载不等于服务当前可达。' },
    { name: 'P4 业务 USB', status: p4Error ? '状态读取失败' : !p4 ? '未读取' : usbOpen ? '端口已打开' : '未连接',
      online: usbOpen, description: '应用 CDC 承载数据；FS 编程口不作为这条路径的替代。' },
    { name: 'AP C5', status: apDevices.length ? '身份最近响应' : bridgeReady ? '上次 PING 成功，当前未复测' : usbOpen && p4?.linkState === 'offline' ? '链路离线' : '链路未验证',
      online: apDevices.length > 0, description: apDevices.length ? '已读取身份：' + apDevices.map((device) => device.info!.id).join('、')
        : '尚未通过 p4-local 读取 AP 身份；PING 不提供硬件 ID。' },
    { name: 'STA C5 / 无线段', status: staDevices.length ? staDevices.length + ' 台在线'
      : usbOpen && p4?.linkState === 'offline' ? 'AP 链路离线，STA 待验证' : 'peer 路径未验证',
      online: staDevices.length > 0, description: staDevices.length ? '经 p4-peer 读取身份：' + staDevices.map((device) => device.info!.id).join('、')
        : '需要已绑定 p4-peer、身份与 STA 角色一致的设备响应。' },
  ];
  const path = '<ol class="connection-steps" aria-label="电脑至 STA C5 的 P4 路径">' + steps.map((step, index) =>
    `<li><span class="step-number" aria-hidden="true">${index + 1}</span><div><strong>${escape(step.name)}</strong> ${badge(step.status, step.online)}<p>${escape(step.description)}</p></div></li>`).join('') + '</ol>';
  const cards = devices.map((device) => {
    const status = deviceState(device), detail = details.get(device.id), info = device.info ?? detail?.info;
    const cached = status !== '在线';
    const actual = boundRoute(device);
    const matchingDetail = detail && (!device.info || detail.info.id === device.info.id) ? detail : undefined;
    const protocols = Object.entries(PROTOCOLS).map(([key, protocol]) => {
      const id = Number(key), configuration = matchingDetail?.pins.find((item) => item.protocol === id);
      const label = !configuration ? '配置未读取' : configuration.count > 0 ? '已配置' : '未配置';
      const mapping = configuration && configuration.count > 0 ? configuration.pins.slice(0, configuration.count)
        .map((pin, index) => `${protocol.roles[index]} GPIO ${pin}`).join('；') + `；${configuration.hz} ${id === 2 ? 'baud' : 'Hz'}` : '';
      return `<dt>${protocol.name}</dt><dd>${badge(label + (cached && configuration ? '（缓存）' : ''))} ${badge('硬件未验收')}${mapping ? `<p>${escape(mapping)}</p>` : ''}</dd>`;
    }).join('');
    const href = (view: string): string => escape('#/devices/' + encodeURIComponent(device.id) + '/' + view);
    return `<article class="control-panel" aria-label="${escape(device.name)}的连接与协议"><h4>${escape(device.name)}</h4>${badge(status, status === '在线')}`
      + facts([['设备硬件 ID', info?.id], ['设备角色', !info?.wifi ? '未读取' : (info.wifi.ap ? 'AP C5' : 'STA C5') + (cached ? '（缓存）' : '')],
        ['Wi-Fi 6 HE20', !info?.wifi || info.wifi.he20 == null ? '未报告' : info.wifi.he20 ? '已协商' : '未协商'],
        ['选择路径', routes[selectedRoute(device)]], ['当前响应路径', actual ? routes[actual] : '尚未读取'], ['最近响应', device.lastSeenAt],
        ['详情来源', cached ? '缓存；不表示设备当前在线' : matchingDetail ? '最近读取的 INFO / CONFIG' : '设备列表；尚未读取 CONFIG']])
      + (device.error ? `<p class="inline-message error">${escape(device.error)}</p>` : '')
      + `<h5>协议配置（上次读取）与硬件验收</h5><dl class="facts" aria-label="${escape(device.name)}的协议配置与验收">${protocols}</dl>`
      + `<nav class="form-actions" aria-label="${escape(device.name)}的操作入口"><a class="button button-secondary" href="${href('overview')}">查看 ${escape(device.name)}</a><a class="button button-secondary" href="${href('pins')}">配置 ${escape(device.name)} 引脚</a></nav></article>`;
  }).join('');
  return '<section class="control-panel chain-dashboard" aria-label="连接与验收看板"><h3>连接与验收看板</h3>'
    + '<p>连接状态来自现有刷新，不额外轮询或执行联测。离线详情按缓存展示；INFO、PING 和 CONFIG 均不代表目标协议硬件验收通过。</p>'
    + '<div class="panel-grid"><div><h4>P4 与无线连接路径</h4>' + path + '</div><div><h4>当前链路诊断</h4>'
    + facts([['已选业务端口', p4?.port?.path], ['USB 速度', !p4?.port?.usbSpeed || p4.port.usbSpeed === 'not-reported' ? '未报告' : p4.port.usbSpeed],
      ['AP 角色报告', p4?.ap?.role], ['AP 信道', p4?.ap?.channel], ['AP RSSI', p4?.ap ? p4.ap.rssiDbm + ' dBm' : null],
      ['诊断来源', bridgeReady ? '上次 PING 缓存；刷新状态不会重新 PING' : p4?.ap ? '缓存；当前链路未验证' : '尚未读取 PING']])
    + '<p>端口打开不等于 PING 成功；PING 不验证 STA 身份、目标总线、USB 有效带宽或目标 MCU。</p>'
    + (p4Error ? `<p class="inline-message error">${escape(p4Error)}</p>` : '') + '</div></div>'
    + (devices.length ? '<div class="panel-grid">' + cards + '</div>' : '<p class="empty-state">尚无已配置 C5。请先完成本机配对，再在设备管理中发现设备。</p>') + '</section>';
}
