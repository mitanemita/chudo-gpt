import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const WORKER = fileURLToPath(new URL('./worker.js', import.meta.url));

/** Каждый файл разбирается в отдельном процессе без переменных окружения и с ограничением времени. */
export function runIsolated(buf, opts) {
  return new Promise((resolve) => {
    const child = fork(WORKER, [], {
      env: { PATH: process.env.PATH },
      execArgv: ['--max-old-space-size=384'],
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      detached: true,
    });
    const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} };
    let done = false;
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); kill(); resolve(r); };
    const timer = setTimeout(() => finish({ ok: false, code: 'too_complex' }), opts.timeoutMs);
    child.once('message', finish);
    child.once('error', () => finish({ ok: false, code: 'unavailable' }));
    child.once('exit', () => finish({ ok: false, code: 'corrupt' }));
    child.send({ data: buf, opts });
  });
}
