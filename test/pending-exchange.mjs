import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';

export async function exchangeAfterRevocation(baseUrl, sessionId, data, revoke) {
  const payload = Buffer.from(JSON.stringify({ data }));
  function start(expectContinue) {
    const request = http.request(new URL(`/api/v1/sessions/${encodeURIComponent(sessionId)}/exchange`, baseUrl), {
      method: 'POST', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length,
        Connection: 'close', ...(expectContinue ? { Expect: '100-continue' } : {}) },
    });
    const result = new Promise((resolve, reject) => {
      request.once('error', reject);
      request.once('response', async (response) => {
        try {
          let text = '';
          for await (const chunk of response) text += chunk;
          resolve({ status: response.statusCode, body: JSON.parse(text) });
        } catch (error) { reject(error); }
      });
    });
    const ready = Promise.race([
      expectContinue ? once(request, 'continue').then(() => true)
        : new Promise((resolve, reject) => request.write(payload.subarray(0, 1),
          (error) => error ? reject(error) : resolve(true))),
      result.then(() => false),
    ]);
    if (expectContinue) request.flushHeaders();
    return { request, result, ready };
  }

  let pending = start(true);
  let offset = 0;
  try {
    if (!await pending.ready) {
      assert.equal((await pending.result).status, 417, 'Expect must receive 100 Continue or a final 417');
      pending.request.destroy();
      // Node rejects Expect; keep a normal fixed-length request incomplete instead.
      pending = start(false);
      offset = 1;
      assert.ok(await pending.ready, 'the staged exchange must wait for its remaining body');
    }
    await revoke();
    pending.request.end(payload.subarray(offset));
    return await pending.result;
  } finally { pending.request.destroy(); }
}
