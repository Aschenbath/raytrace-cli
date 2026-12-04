import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let attempt = 0;
async function fixture(t) {
  const folder = mkdtempSync(join(tmpdir(), 'raytrace-lima-download-'));
  const oldHome = process.env.RAYTRACE_HOME;
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const arch = Object.getOwnPropertyDescriptor(process, 'arch');
  process.env.RAYTRACE_HOME = folder;
  Object.defineProperty(process, 'platform', { value: 'linux' });
  Object.defineProperty(process, 'arch', { value: 'x64' });
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    Object.defineProperty(process, 'platform', platform);
    Object.defineProperty(process, 'arch', arch);
    if (oldHome === undefined) delete process.env.RAYTRACE_HOME;
    else process.env.RAYTRACE_HOME = oldHome;
    rmSync(folder, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const { downloadLima } = await import(`../src/lima.mjs?download-test=${attempt++}`);
  const messages = [];
  return { folder, messages, run: () => downloadLima((line) => messages.push(line)) };
}

test('Lima download reports waiting and received bytes, then stops progress after success', async (t) => {
  const { folder, messages, run } = await fixture(t);
  const payload = Buffer.from('synthetic archive');
  t.mock.method(crypto, 'createHash', () => ({
    update(data) { assert.deepEqual(data, payload); return this; },
    digest: () => 'b391ac7fcac2b2a5a1628107756463188ded4d18d3104a40a66a8bb6fec01bcb',
  }));
  const commands = [];
  t.mock.method(childProcess, 'spawnSync', (binary, args, options) => {
    commands.push({ binary, args, options });
    return { status: 0, stdout: 'limactl version 2.2.1', stderr: '' };
  });
  syncBuiltinESMExports();
  t.mock.method(globalThis, 'fetch', async () => {
    t.mock.timers.tick(10_000);
    return {
      ok: true, headers: new Headers({ 'content-length': String(payload.length) }),
      body: (async function* () {
        yield payload.subarray(0, 6);
        t.mock.timers.tick(10_000);
        yield payload.subarray(6);
      })(),
      arrayBuffer: async () => payload,
    };
  });
  const result = await run();
  assert.equal(result.version, '2.2.1');
  assert.ok(messages.some((line) => /10s.*0(?:\.0)? MiB/.test(line)), messages.join('\n'));
  assert.ok(messages.some((line) => /20s.*MiB.*35%/.test(line)), messages.join('\n'));
  assert.ok(commands.every(({ options }) => options.timeout > 0 && options.killSignal === 'SIGKILL'));
  assert.equal(existsSync(join(folder, 'lima', '2.2.1.partial')), false);
  const count = messages.length;
  t.mock.timers.tick(30_000);
  assert.equal(messages.length, count, 'no heartbeat after the download finishes');
});

test('Lima progress works without Content-Length and rejects a mismatched archive', async (t) => {
  const { folder, messages, run } = await fixture(t);
  const payload = Buffer.alloc(1048576, 'x');
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true, headers: new Headers(),
    body: (async function* () { yield payload; t.mock.timers.tick(10_000); })(),
    arrayBuffer: async () => payload,
  }));
  await assert.rejects(run(), /pinned checksum/);
  assert.ok(messages.some((line) => /1\.0 MiB/.test(line)), messages.join('\n'));
  assert.ok(messages.every((line) => !/NaN|Infinity|%/.test(line)), messages.join('\n'));
  assert.equal(existsSync(join(folder, 'lima')), false);
  const count = messages.length;
  t.mock.timers.tick(30_000);
  assert.equal(messages.length, count);
});

test('a Lima body interruption has retry guidance and clears its heartbeat', async (t) => {
  const { messages, run } = await fixture(t);
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true, headers: new Headers(),
    body: (async function* () {
      yield Buffer.from('partial archive');
      t.mock.timers.tick(10_000);
      throw new Error('connection lost');
    })(),
    arrayBuffer: async () => { throw new Error('connection lost'); },
  }));
  await assert.rejects(run(), (error) => {
    assert.match(error.message, /Could not download Lima.*connection lost.*raytrace doctor.*retry/s);
    assert.equal(error.cause?.message, 'connection lost');
    return true;
  });
  const count = messages.length;
  t.mock.timers.tick(30_000);
  assert.equal(messages.length, count);
});

test('a Lima timeout while waiting for headers has bounded recovery guidance', async (t) => {
  const { messages, run } = await fixture(t);
  t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
    assert.ok(signal instanceof AbortSignal);
    t.mock.timers.tick(10_000);
    throw new DOMException('download timed out', 'TimeoutError');
  });
  await assert.rejects(run(), /timed out.*300s.*raytrace doctor.*retry/s);
  const count = messages.length;
  t.mock.timers.tick(30_000);
  assert.equal(messages.length, count);
});

test('a failed Lima extraction removes its partial archive and names the failure', async (t) => {
  const { folder, run } = await fixture(t);
  const payload = Buffer.from('synthetic archive');
  t.mock.method(crypto, 'createHash', () => ({
    update() { return this; },
    digest: () => 'b391ac7fcac2b2a5a1628107756463188ded4d18d3104a40a66a8bb6fec01bcb',
  }));
  t.mock.method(childProcess, 'spawnSync', () => ({
    status: null, error: Object.assign(new Error('spawnSync tar ETIMEDOUT'), { code: 'ETIMEDOUT' }),
  }));
  syncBuiltinESMExports();
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true, headers: new Headers(),
    body: (async function* () { yield payload; })(), arrayBuffer: async () => payload,
  }));
  await assert.rejects(run(), /Could not unpack Lima.*timed out.*60s.*raytrace doctor/s);
  assert.equal(existsSync(join(folder, 'lima', '2.2.1.partial')), false);
});

test('a timeout during the Lima body reports the deadline even when the stream throws AbortError', async (t) => {
  const { messages, run } = await fixture(t);
  const controller = new AbortController();
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    assert.equal(ms, 300_000);
    return controller.signal;
  });
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true, headers: new Headers(),
    body: (async function* () {
      yield Buffer.from('partial archive');
      controller.abort(new DOMException('deadline reached', 'TimeoutError'));
      throw new DOMException('The operation was aborted.', 'AbortError');
    })(),
  }));
  await assert.rejects(run(), /timed out after 300s.*raytrace doctor.*retry/s);
  const count = messages.length;
  t.mock.timers.tick(30_000);
  assert.equal(messages.length, count);
});

test('an HTTP download failure reports its status and leaves no active heartbeat', async (t) => {
  const { messages, run } = await fixture(t);
  t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status: 503 }));
  await assert.rejects(run(), /Could not download Lima.*HTTP 503.*raytrace doctor.*retry/s);
  const count = messages.length;
  t.mock.timers.tick(30_000);
  assert.equal(messages.length, count);
});
