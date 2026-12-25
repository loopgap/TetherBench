import assert from 'node:assert/strict';
import { validateChainPreflight } from './hil-preflight.ts';
import type { ChainDetail } from './hil-preflight.ts';
import type { HilHttpClient } from './hil-recovery.ts';

// C5 RPC and DAP TCP expose 1024 bytes. Native USB adapts the packet size to 512.
const infoReplies = new Map([
  [1, '000c' + Buffer.from('TetherBench\0').toString('hex')],
  [2, '0016' + Buffer.from('C5 wireless CMSIS-DAP\0').toString('hex')],
  [3, '0000'], [4, '0006' + Buffer.from('2.1.2\0').toString('hex')],
  [0xf0, '00023100'], [0xf1, '000440420f00'], [0xfe, '000101'], [0xff, '00020004'],
]);

export function dapInfoReply(selector: number): string {
  const reply = infoReplies.get(selector);
  assert(reply, 'No C5 DAP_Info expectation for selector ' + selector);
  return reply;
}

// Well-formed C5 commands blocked before execution by tb_dap_execute when SWD is unmapped.
const disabled = ['0201', '040000000000', '05000102', '0600010002', '080000000000', '090100', '0a',
  '10000000000000', '1140420f00', '120100', '1300', '1d0188', '7f0100ff'];
// JTAG, zero clock, nested ExecuteCommands, unsupported TransferAbort.
const invalid = ['0202', '1100000000', '7f017f0103', '07'];

export async function checkUnmappedDap(http: HilHttpClient, profile: string, identity: string, sessionId: string,
  renew: () => Promise<void>, pingChannel: number) {
  const path = 'c5/' + profile;
  async function verifyPins() {
    await renew();
    const detail = await http.request<ChainDetail>(path, 'GET', 'p4-peer');
    validateChainPreflight(detail, identity, false, 'active', pingChannel);
  }
  async function check(data: string, expected: string, status = 200) {
    await renew();
    const reply = await http.request<{ data?: string; byteLength?: number; error?: { code?: string } }>(
      path + '/dap', 'POST', undefined, { sessionId, transport: 'p4-peer', data }, status);
    const matches = status === 200 ? reply?.data === expected && reply.byteLength === expected.length / 2
      : reply?.error?.code === expected;
    if (!matches) throw http.stopUnknown('Unexpected P4 peer DAP response for ' + data + ', expected ' + expected, reply);
  }
  await verifyPins();
  for (const [selector, expected] of infoReplies) await check('00' + selector.toString(16).padStart(2, '0'), expected);
  for (const request of ['010001', '010100', '010000']) await check(request, '0100');
  await check('010200', '01ff'); // HostStatus with an unknown LED selector.
  await check('03', '0300');
  for (const data of disabled) await check(data, 'probe_8', 409);
  for (const data of invalid) await check(data, 'probe_1', 422);
  await check('00ff', dapInfoReply(0xff));
  await verifyPins();
  const executed = ['00', '01', '03'];
  return { executed, executedCount: executed.length, pinRejected: disabled.map((data) => data.slice(0, 2)),
    pinRejectedCount: disabled.length, infoSelectors: infoReplies.size, invalidRejected: invalid.length, targetIo: false };
}
