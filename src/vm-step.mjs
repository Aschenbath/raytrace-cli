import { spawn } from 'node:child_process';
import { closeSync, fstatSync, mkdirSync, openSync, readSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

function logTail(file, from) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(Math.max(size - from, 0), 8192));
    const read = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    const text = buffer.subarray(0, read).toString('utf8').trimEnd().split(/\r\n|[\r\n]/).slice(-12).join('\n');
    return { text, size };
  } catch { return { text: '', size: from }; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** Run a long VM setup step while keeping its output and reporting liveness. */
export async function runVmStep(binary, args, {
  stage, logFile, say = console.log, intervalMs = 10_000, timeoutMs = 30 * 60_000,
} = {}) {
  mkdirSync(dirname(logFile), { recursive: true });
  const fd = openSync(logFile, 'a');
  writeFileSync(fd, `\n=== ${new Date().toISOString()} ${stage} ===\n`);
  // Keep earlier attempts in the full log, but never show them or our header as child output.
  const outputStart = fstatSync(fd).size;
  const started = Date.now();
  say(`${stage}. Progress is in ${logFile}; status updates every ${intervalMs / 1000}s.`);
  let child;
  try { child = spawn(binary, args, { stdio: ['ignore', fd, fd] }); }
  finally { closeSync(fd); }

  await new Promise((resolve, reject) => {
    let timedOut = false;
    let forceKill;
    let lastSize = outputStart;
    let lastOutputAt = started;
    const progress = setInterval(() => {
      const now = Date.now();
      const { text, size } = logTail(logFile, outputStart);
      const growing = size > lastSize;
      if (growing) lastOutputAt = now;
      lastSize = size;
      const activity = size <= outputStart ? 'no log output yet'
        : growing ? 'new log output' : `no new log output for ${Math.floor((now - lastOutputAt) / 1000)}s`;
      const latest = text.split('\n').at(-1);
      say(`${stage}: still running (${Math.floor((now - started) / 1000)}s; ${activity})${latest ? ` — ${latest}` : ''}`);
    }, intervalMs);
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      forceKill = setTimeout(() => child.kill('SIGKILL'), 5_000);
      forceKill.unref();
    }, timeoutMs);
    const cleanup = () => {
      clearInterval(progress);
      clearTimeout(timeout);
      clearTimeout(forceKill);
    };
    const failure = (reason) => new Error(
      `${stage} ${reason}.\n${logTail(logFile, outputStart).text}\nFull log: ${logFile}\n`
      + 'Run `raytrace doctor`, then retry this command to resume VM setup. '
      + 'The existing VM and local sandboxes have been kept.',
    );
    child.once('error', (error) => {
      cleanup();
      reject(failure(`could not start (${error.message})`));
    });
    child.once('close', (code, signal) => {
      cleanup();
      if (timedOut) reject(failure(`timed out after ${Math.round(timeoutMs / 1000)}s`));
      else if (code !== 0) reject(failure(`failed (${signal || `exit ${code}`})`));
      else resolve();
    });
  });
  say(`${stage}: finished (${Math.floor((Date.now() - started) / 1000)}s).`);
}
