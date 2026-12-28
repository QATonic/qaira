// Stub validation worker: behaves as workerData.files[0].contents says, so the
// parent's limit, cancellation and error handling can be tested without a build.
import { parentPort, workerData } from 'node:worker_threads';

const mode = workerData.files[0].contents;
if (mode === 'report') {
  parentPort.postMessage({
    ok: true,
    report: {
      profile: 'playwright-strict-v1',
      status: 'passed',
      compiler: { performed: true, version: 'stub' },
      diagnostics: [{ code: 'echo', severity: 'warning', message: JSON.stringify(workerData) }],
    },
  });
} else if (mode === 'error') {
  parentPort.postMessage({ ok: false, error: { code: 'qaira.validation.stub', message: 'boom' } });
} else if (mode === 'memory') {
  const hoard = [];
  for (;;) hoard.push(new Array(1_000_000).fill(hoard.length));
} else if (mode === 'hang') {
  setInterval(() => {}, 1_000);
} else if (mode === 'exit') {
  process.exit(3);
}
