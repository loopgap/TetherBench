import assert from 'node:assert/strict';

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
