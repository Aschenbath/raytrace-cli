import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runVmStep } from '../src/vm-step.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'raytrace-vm-step-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const messages = [];
  return { messages, options: {
    stage: 'Downloading Ubuntu', logFile: join(root, 'logs', 'vm.log'),
    say: (message) => messages.push(message), intervalMs: 20, timeoutMs: 10_000,
  } };
}

test('long VM steps report progress, retain both output streams and stop their timer', async (t) => {
  const { messages, options } = fixture(t);
  await runVmStep(process.execPath, ['-e',
    'console.log("image download 50%"); console.error("provisioning"); setTimeout(() => {}, 120);'], options);
  assert.ok(messages.some((line) => /still running/.test(line)), messages.join('\n'));
  assert.match(messages.at(-1), /finished/);
  const log = readFileSync(options.logFile, 'utf8');
  assert.match(log, /image download 50%/);
  assert.match(log, /provisioning/);
  const count = messages.length;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(messages.length, count, 'no progress after completion');
});

test('a failed VM step reports its output, doctor, log and non-destructive retry', async (t) => {
  const { options } = fixture(t);
  await assert.rejects(runVmStep(process.execPath, ['-e',
    'console.error("image server unavailable"); process.exit(7);'], options), (error) => {
    assert.match(error.message, /failed \(exit 7\)/);
    assert.match(error.message, /image server unavailable/);
    assert.match(error.message, /raytrace doctor/);
    assert.ok(error.message.includes(options.logFile));
    assert.match(error.message, /retry this command to resume/);
    return true;
  });
});

test('a hung VM step is stopped on timeout and can be retried with its log preserved', async (t) => {
  const { options } = fixture(t);
  await assert.rejects(runVmStep(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    ...options, timeoutMs: 150,
  }), /timed out.*[\s\S]*raytrace doctor/);
  await runVmStep(process.execPath, ['-e', 'console.log("resumed")'], options);
  const log = readFileSync(options.logFile, 'utf8');
  assert.equal((log.match(/===/g) || []).length, 4, 'both attempt headers survive');
  assert.match(log, /resumed/);
});

test('failure to start Lima includes recovery guidance', async (t) => {
  const { options } = fixture(t);
  await assert.rejects(runVmStep(join(dirname(options.logFile), 'missing-limactl'), [], options),
    /could not start.*[\s\S]*raytrace doctor/);
});

test('carriage-return progress shows only the latest frame without overwriting the status', async (t) => {
  const { messages, options } = fixture(t);
  await assert.rejects(runVmStep(process.execPath, ['-e',
    'process.stdout.write("download 10%\\rdownload 50%\\rdownload 90%\\r"); setTimeout(() => process.exit(7), 150);'],
  options), (error) => {
    assert.match(error.message, /failed \(exit 7\)/);
    assert.match(error.message, /download 10%\ndownload 50%\ndownload 90%/);
    assert.ok(!error.message.includes('\r'), error.message);
    return true;
  });
  const progress = messages.filter((line) => /still running.*download 90%/.test(line));
  assert.ok(progress.length, messages.join('\n'));
  for (const line of progress) {
    assert.doesNotMatch(line, /download 10%|download 50%|[\r\n]/);
  }
});

test('a silent step reports no output without echoing its stage header or a previous attempt', async (t) => {
  const { messages, options } = fixture(t);
  mkdirSync(dirname(options.logFile), { recursive: true });
  writeFileSync(options.logFile, 'OLD ATTEMPT\nold download failure\n');
  await runVmStep(process.execPath, ['-e', 'setTimeout(() => {}, 150)'], options);
  const progress = messages.filter((line) => /still running/.test(line));
  assert.ok(progress.length, messages.join('\n'));
  for (const line of progress) {
    assert.match(line, /no log output yet/);
    assert.doesNotMatch(line, /===|OLD ATTEMPT|old download failure/);
  }
});

test('progress distinguishes appended bytes from a log that stopped growing, even for repeated lines', async (t) => {
  const { messages, options } = fixture(t);
  const release = join(dirname(options.logFile), 'release');
  let updates = 0;
  let sawQuiet = false;
  await runVmStep(process.execPath, ['-e', `
    const fs = require('node:fs');
    console.log('same progress');
    const timer = setInterval(() => {
      if (!fs.existsSync(process.argv[1])) return;
      clearInterval(timer);
      console.log('same progress');
      setTimeout(() => {}, 100);
    }, 10);
  `, release], {
    ...options,
    say: (line) => {
      messages.push(line);
      if (!/still running/.test(line) || !/same progress/.test(line)) return;
      if (/new log output(?! for)/.test(line)) updates += 1;
      if (/no new log output for/.test(line)) {
        sawQuiet = true;
        writeFileSync(release, 'continue');
      }
    },
    timeoutMs: 3_000,
  });
  assert.ok(sawQuiet, messages.join('\n'));
  assert.ok(updates >= 2, messages.join('\n'));
});

test('immediate failures show only output written by the current attempt', async (t) => {
  const { options } = fixture(t);
  mkdirSync(dirname(options.logFile), { recursive: true });
  writeFileSync(options.logFile, 'OLD ATTEMPT\rold download failure\n');
  await assert.rejects(runVmStep(process.execPath, ['-e',
    'process.stderr.write("current failure\\r"); process.exit(7);'], options), (error) => {
    assert.match(error.message, /current failure/);
    assert.doesNotMatch(error.message, /OLD ATTEMPT|old download failure|===|\r/);
    return true;
  });
  await assert.rejects(runVmStep(join(dirname(options.logFile), 'missing-limactl'), [], options), (error) => {
    assert.match(error.message, /could not start/);
    assert.doesNotMatch(error.message, /OLD ATTEMPT|old download failure|current failure|===/);
    return true;
  });
  assert.match(readFileSync(options.logFile, 'utf8'), /OLD ATTEMPT/);
});

test('an unfinished UTF-8 line is visible before the child writes a newline', async (t) => {
  const { messages, options } = fixture(t);
  mkdirSync(dirname(options.logFile), { recursive: true });
  writeFileSync(options.logFile, 'previous attempt: 下载失败\n');
  await runVmStep(process.execPath, ['-e',
    'process.stdout.write("downloading 下载 50%"); setTimeout(() => {}, 150);'], options);
  assert.ok(messages.some((line) => /still running.*downloading 下载 50%/.test(line)), messages.join('\n'));
  assert.ok(messages.every((line) => !/previous attempt|===/.test(line)), messages.join('\n'));
});

test('failure output keeps only the final twelve frames of a large mixed-delimiter log', async (t) => {
  const { options } = fixture(t);
  await assert.rejects(runVmStep(process.execPath, ['-e', `
    const fs = require('node:fs');
    fs.writeSync(2, 'discarded output '.repeat(1_000) + '\\n');
    for (let i = 0; i < 14; i += 1) fs.writeSync(2, 'frame ' + i + ['\\r', '\\n', '\\r\\n'][i % 3]);
    process.exit(7);
  `], options), (error) => {
    assert.doesNotMatch(error.message, /discarded output|frame [01]\n|\r|===/);
    for (let i = 2; i < 14; i += 1) assert.ok(error.message.includes(`frame ${i}\n`), error.message);
    return true;
  });
});
