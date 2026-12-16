// Runs block summary requests over HTTP against the real routes, block code and
// Bitcoin Core converter, with a slow, fake RPC client.

jest.mock('../../api/mempool-blocks', () => ({ __esModule: true, default: {} })); // needs the compiled rust module
jest.mock('../../database', () => ({ __esModule: true, default: { query: jest.fn().mockResolvedValue([[]]) } }));
jest.mock('../../api/mempool', () => ({ __esModule: true, default: { getMempool: () => ({}), isInSync: () => true } }));
jest.mock('../../api/websocket-handler', () => ({ __esModule: true, default: {} }));
jest.mock('../../api/backend-info', () => ({ __esModule: true, default: {} })); // starts a timer

const rpc = {
  loading: new Set<string>(), // blocks currently being converted
  maxLoading: 0,
  getBlockCalls: 0,
  lookups: 0,
  delay: 5,
};
const INPUTS = 40;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const script = { hex: '', asm: '', type: 'pubkeyhash', address: 'addr' };

jest.mock('../../api/bitcoin/bitcoin-client', () => ({
  __esModule: true,
  default: {
    getBlock: jest.fn(async (hash: string, verbosity?: number) => {
      const header = { hash, height: 800000, time: 1, confirmations: 10, nTx: INPUTS };
      if (verbosity !== 2) {
        return { ...header, tx: [] };
      }
      rpc.getBlockCalls++;
      return {
        ...header,
        tx: Array.from({ length: INPUTS }, (_, i) => ({
          txid: `${hash.slice(0, 60)}${i.toString().padStart(4, '0')}`, version: 2, locktime: 0, size: 100, weight: 400, confirmations: 10,
          vin: [{ txid: `${hash.slice(0, 60)}ffff`, vout: 0, sequence: 0 }],
          vout: [{ value: 1, n: 0, scriptPubKey: script }],
        })),
      };
    }),
    getRawTransaction: jest.fn(async (txid: string) => {
      const block = txid.slice(0, 60);
      rpc.lookups++;
      rpc.loading.add(block);
      rpc.maxLoading = Math.max(rpc.maxLoading, rpc.loading.size);
      await sleep(rpc.delay);
      rpc.loading.delete(block);
      return { txid, version: 2, locktime: 0, size: 100, weight: 400, confirmations: 20, vin: [{ coinbase: '00', sequence: 0 }], vout: [{ value: 2, n: 0, scriptPubKey: script }] };
    }),
  },
}));
jest.mock('../../api/bitcoin/bitcoin-api-factory', () => {
  const client = jest.requireMock('../../api/bitcoin/bitcoin-client').default;
  let api: any;
  // created on first use: bitcoin-api.ts and blocks.ts import each other
  const lazy = new Proxy({}, {
    get: (_, prop) => {
      api = api ?? new (jest.requireActual('../../api/bitcoin/bitcoin-api').default)(client);
      return typeof api[prop] === 'function' ? api[prop].bind(api) : api[prop];
    }
  });
  return { __esModule: true, default: lazy, bitcoinCoreApi: lazy };
});

import express from 'express';
import http from 'http';
import { AddressInfo } from 'net';
import blocks from '../../api/blocks';
import bitcoinRoutes from '../../api/bitcoin/bitcoin.routes';

const hashOf = (i: number): string => i.toString(16).padStart(8, '0').padEnd(64, 'a');

describe('block summary requests', () => {
  let server: http.Server;
  let port: number;

  function get(hash: string, giveUpAfter?: number): Promise<{ status: number; retryAfter?: string; body: any } | 'gave up'> {
    return new Promise((resolve, reject) => {
      const req = http.get({ port, path: `/api/v1/block/${hash}/summary`, agent: false, headers: { accept: 'application/json' } }, (res) => {
        let data = '';
        res.on('data', (chunk) => data += chunk);
        res.on('end', () => resolve({ status: res.statusCode as number, retryAfter: res.headers['retry-after'], body: JSON.parse(data) }));
      });
      req.on('error', (e) => req.destroyed && giveUpAfter !== undefined ? resolve('gave up') : reject(e));
      if (giveUpAfter !== undefined) {
        setTimeout(() => req.destroy(), giveUpAfter);
      }
    });
  }

  beforeAll(async () => {
    const app = express();
    bitcoinRoutes.initRoutes(app);
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(() => new Promise((resolve) => server.close(resolve)));

  beforeEach(() => {
    Object.assign(rpc, { maxLoading: 0, getBlockCalls: 0, lookups: 0 });
    rpc.loading.clear();
  });

  test('returns the summary of an old block', async () => {
    const res = await get(hashOf(1));
    expect(res).toMatchObject({ status: 200 });
    expect((res as any).body).toHaveLength(INPUTS);
    expect((res as any).body[0]).toMatchObject({ fee: 100000000, vsize: 100, value: 100000000 });
  });

  test('visitors asking for the same block share the work', async () => {
    const results = await Promise.all(Array.from({ length: 30 }, () => get(hashOf(2))));
    expect(results.every((r) => r !== 'gave up' && r.status === 200 && r.body.length === INPUTS)).toBe(true);
    expect(rpc.getBlockCalls).toBe(1);
  });

  test('a burst of different blocks is capped, and the rest are told to retry', async () => {
    const results = await Promise.all(Array.from({ length: 60 }, (_, i) => get(hashOf(100 + i)))) as any[];
    expect(results.filter((r) => r.status === 200)).toHaveLength(20); // 4 running + 16 waiting
    const refused = results.filter((r) => r.status === 503);
    expect(refused).toHaveLength(40);
    expect(refused[0].retryAfter).toBe('30');
    expect(rpc.maxLoading).toBeLessThanOrEqual(4);
  });

  test('work stops when the clients disconnect, and the next visitor is served', async () => {
    const abandoned = await Promise.all(Array.from({ length: 20 }, (_, i) => get(hashOf(1000 + i), 60)));
    expect(abandoned.every((r) => r === 'gave up')).toBe(true);
    await sleep(50);
    const lookupsAfterLeaving = rpc.lookups;
    await sleep(100);
    expect(rpc.lookups).toBe(lookupsAfterLeaving);
    expect(lookupsAfterLeaving).toBeLessThan(20 * INPUTS / 4); // most of the work never happened
    expect(await get(hashOf(2000))).toMatchObject({ status: 200 });
  });

  test('blocks in the memory cache skip the queue', async () => {
    blocks.setBlockSummaries([{ id: hashOf(3000), transactions: [{ txid: 'cached' }] } as any]);
    const abandoned = Array.from({ length: 20 }, (_, i) => get(hashOf(4000 + i), 100));
    await sleep(30);
    expect(await get(hashOf(3000))).toMatchObject({ status: 200, body: [{ txid: 'cached' }] });
    await Promise.all(abandoned);
  });
});
