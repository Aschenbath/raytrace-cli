import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const realSpawn = childProcess.spawn;
const realSpawnSync = childProcess.spawnSync;
let attempt = 0;
async function fixture(t, respond = () => null, childCode = () => 'console.log("step done")') {
  const folder = mkdtempSync(join(tmpdir(), 'raytrace-local-startup-'));
  const oldHome = process.env.RAYTRACE_HOME;
  process.env.RAYTRACE_HOME = folder;
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (oldHome === undefined) delete process.env.RAYTRACE_HOME;
    else process.env.RAYTRACE_HOME = oldHome;
    rmSync(folder, { recursive: true, force: true });
  });
  const calls = [], messages = [];
  t.mock.method(console, 'log', (line) => messages.push(line));
  t.mock.method(childProcess, 'spawnSync', (binary, args, options) => {
    calls.push({ args, options, async: false });
    const special = respond(args, options);
    if (special) return special;
    if (args[0] === '--version') return { status: 0, stdout: 'limactl version 2.2.1' };
    if (args[0] === 'list') return { status: 0, stdout: 'raytrace Running\n', stderr: '' };
    if (args.includes('/etc/raytace/cli-setup')) return { status: 1, stdout: '', stderr: 'not installed' };
    if (args.includes('/opt/raytace/projects.py')) throw new Error('reached sandbox creation');
    return { status: 0, stdout: '', stderr: '' };
  });
  t.mock.method(childProcess, 'spawn', (_binary, args, options) => {
    calls.push({ args, options, async: true });
    return realSpawn(process.execPath, ['-e', childCode(args)], options);
  });
  syncBuiltinESMExports();
  const sandbox = await import(`../src/local-sandbox.mjs?startup-test=${attempt++}`);
  return { ...sandbox, folder, calls, messages,
    run: () => sandbox.create('test', { root: folder, files: [], skipped: [], total: 0, archive: Buffer.alloc(0) }),
  };
}

test('first-run copying reports progress and the installation banner is not duplicated', async (t) => {
  const { calls, messages, run } = await fixture(t);
  await assert.rejects(run(), /reached sandbox creation/);
  const copy = calls.find(({ args }) => args[0] === 'copy');
  assert.equal(copy?.async, true, 'copy uses the progress runner');
  assert.equal(messages.filter((line) => /^Installing gVisor.*(?:\. Progress|\.\.\.)/.test(line)).length, 1);
  const setupCalls = calls.filter(({ args, async }) => !async && args[0] !== '--version' && !args.includes('/opt/raytace/projects.py'));
  assert.ok(setupCalls.length >= 6);
  assert.ok(setupCalls.every(({ options }) => options.timeout > 0 && options.killSignal === 'SIGKILL'),
    JSON.stringify(setupCalls));
});

test('a hung VM status command is stopped with diagnostics and a current log', async (t) => {
  const { folder, vmStatus } = await fixture(t, (args, options) => {
    if (args[0] !== 'list') return null;
    // Exercise the real child timeout without waiting a full production minute.
    assert.ok(options.timeout > 0);
    assert.equal(options.killSignal, 'SIGKILL');
    return realSpawnSync(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { ...options, timeout: 100 });
  });
  assert.throws(() => vmStatus(), /limactl list timed out.*raytrace doctor.*retry/s);
  const log = join(folder, 'logs', 'sandbox-vm.log');
  assert.ok(existsSync(log));
  assert.match(readFileSync(log, 'utf8'), /limactl list/);
});

test('a timed-out setup marker read is not mistaken for a missing installation', async (t) => {
  const { calls, run } = await fixture(t, (args) => args.includes('/etc/raytace/cli-setup') ? {
    status: null, stdout: '', stderr: 'guest did not respond',
    error: Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT' }),
  } : null);
  await assert.rejects(run(), /timed out.*guest did not respond.*raytrace doctor/s);
  assert.ok(!calls.some(({ args }) => args[0] === 'copy'), 'timeout does not start provisioning');
});

test('a failed viewer-token write reports stderr without logging its private input', async (t) => {
  let tokenInput;
  const { folder, run } = await fixture(t, (args, options) => {
    if (!args.some((arg) => arg.includes('cat > /etc/raytace/viewer-token'))) return null;
    tokenInput = options.input;
    return { status: 1, stdout: '', stderr: 'guest storage unavailable' };
  });
  await assert.rejects(run(), /guest storage unavailable.*Full log:.*raytrace doctor/s);
  assert.ok(tokenInput?.trim());
  const log = readFileSync(join(folder, 'logs', 'sandbox-vm.log'), 'utf8');
  assert.match(log, /guest storage unavailable/);
  assert.ok(!log.includes(tokenInput.trim()));
});

test('a failed setup copy reports its output and does not run the installer', async (t) => {
  const { calls, run } = await fixture(t, () => null, (args) => args[0] === 'copy'
    ? 'console.error("copy transport failed"); process.exit(7)' : '');
  await assert.rejects(run(), /Copying.*failed.*copy transport failed.*raytrace doctor/s);
  assert.ok(!calls.some(({ args }) => args.includes('/tmp/raytrace-sandbox-source/setup.py')));
});
