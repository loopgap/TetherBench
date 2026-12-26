import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkUnmappedDap, dapInfoReply } from '../firmware/bridge-p4/tools/hil-dap.ts';
import { HilHttpClient, HilRequestUnknownError } from '../firmware/bridge-p4/tools/hil-recovery.ts';

const identity = 'c5-0123456789ab';
const info = {
  '0001': '000c54657468657242656e636800', '0002': '0016433520776972656c65737320434d5349532d44415000',
  '0003': '0000', '0004': '0006322e312e3200', '00f0': '00023100', '00f1': '000440420f00',
  '00fe': '000101', '00ff': '00020004',
};
const replies = new Map(Object.entries({ ...info, '010001': '0100', '010100': '0100', '010000': '0100', '010200': '01ff', '03': '0300' }));
const disabled = ['0201', '040000000000', '05000102', '0600010002', '080000000000', '090100', '0a',
  '10000000000000', '1140420f00', '120100', '1300', '1d0188', '7f0100ff'];
const invalid = ['0202', '1100000000', '7f017f0103', '07'];

function fixture(override?: (data: string) => { status: number; body: unknown } | undefined,
  { mapped = false, finalChannel = 6 } = {}) {
  const seen: string[] = [];
  const http = new HilHttpClient('http://loopback', { fetch: async (url, init) => {
    const data = init.method === 'GET' ? 'CONFIG' : JSON.parse(String(init.body)).data as string;
    seen.push(data);
    const replacement = override?.(data);
    if (replacement) return { status: replacement.status, json: async () => replacement.body };
    if (data === 'CONFIG') {
      assert.equal(url, 'http://loopback/api/v1/c5/sta');
      assert.equal(new Headers(init.headers).get('X-TetherBench-Transport'), 'p4-peer');
      return { status: 200, json: async () => ({
        info: { id: identity, board: 'esp32c5-n4', protocol: 1, maxPayload: 4096, dapPacket: 1024,
          wifi: { ip: '192.168.4.2', channel: seen.length === 1 ? 6 : finalChannel, ap: false, he20: true },
          leaseActive: true, pendingBoot: false, bandStage: 0, otaAvailable: true },
        pins: [1, 2, 3, 4].map((protocol) => ({ protocol, count: mapped && protocol === 1 ? 2 : 0,
          hz: 0, pins: [-1, -1, -1, -1] })),
        ota: { pendingBoot: false, phase: 0 },
      }) };
    }
    assert.equal(url, 'http://loopback/api/v1/c5/sta/dap');
    assert.equal(init.method, 'POST');
    assert.deepEqual(JSON.parse(String(init.body)), { sessionId: 'owner', transport: 'p4-peer', data });
    const reply = replies.get(data);
    if (reply) return { status: 200, json: async () => ({ data: reply, byteLength: reply.length / 2 }) };
    if (disabled.includes(data)) return { status: 409, json: async () => ({ error: { code: 'probe_8' } }) };
    assert(invalid.includes(data));
    return { status: 422, json: async () => ({ error: { code: 'probe_1' } }) };
  } });
  return { http, seen, run: () => checkUnmappedDap(http, 'sta', identity, 'owner', async () => {}, 6) };
}

test('P4 peer checks all 16 C5 opcodes, distinguishing execution from pin and syntax rejection', async () => {
  for (const [request, response] of Object.entries(info)) assert.equal(dapInfoReply(parseInt(request, 16)), response);
  const { run, seen } = fixture();
  assert.deepEqual(await run(), { executed: ['00', '01', '03'], pinRejected: disabled.map((data) => data.slice(0, 2)),
    executedCount: 3, pinRejectedCount: 13, infoSelectors: 8, invalidRejected: 4, targetIo: false });
  assert.deepEqual(seen, ['CONFIG', ...replies.keys(), ...disabled, ...invalid, '00ff', 'CONFIG']);
});

test('P4 peer never sends DAP before confirming empty pin maps', async () => {
  const { run, seen } = fixture(undefined, { mapped: true });
  await assert.rejects(run(), /all four target pin maps/);
  assert.deepEqual(seen, ['CONFIG']);
});

test('P4 peer refuses to certify DAP after a change from the PING channel', async () => {
  const { run } = fixture(undefined, { finalChannel: 11 });
  await assert.rejects(run(), /channel must match P4 PING channel 6, got 11/);
});

test('P4 peer stops immediately on corrupt INFO, wrong probe status or an unknown transfer', async () => {
  for (const [request, status, body] of [
    ['00f1', 200, { data: '000441420f00', byteLength: 6 }], ['00fe', 200, { data: '000101', byteLength: 4 }],
    ['0201', 409, { error: { code: 'probe_3' } }], ['07', 422, { error: { code: 'probe_5' } }],
    ['05000102', 504, { error: { code: 'p4_outcome_unknown' } }],
  ] as const) {
    const { run, seen, http } = fixture((data) => data === request ? { status, body } : undefined);
    await assert.rejects(run(), HilRequestUnknownError);
    assert.equal(seen.at(-1), request);
    assert.equal(seen.indexOf(request), seen.length - 1);
    assert.equal(http.canContinue, false);
  }
});
