// Stub validation worker: behaves as the received files[0].contents says, so the
// parent's limit, cancellation and error handling can be tested without a build.
process.once('disconnect', () => process.exit(0));
process.once('message', (input) => {
  const mode = input.files[0].contents;
  const reply = (message) => process.send(message, () => process.exit(0));
  const echo = (value) =>
    reply({
      ok: true,
      report: {
        profile: 'playwright-strict-v1',
        status: 'passed',
        compiler: { performed: true, version: 'stub' },
        diagnostics: [{ code: 'echo', severity: 'warning', message: JSON.stringify(value) }],
      },
    });
  if (mode === 'report') {
    echo(input);
  } else if (mode === 'env') {
    echo(process.env);
  } else if (mode === 'error') {
    reply({ ok: false, error: { code: 'qaira.validation.stub', message: 'boom' } });
  } else if (mode === 'memory') {
    const hoard = [];
    for (;;) hoard.push(new Array(1_000_000).fill(hoard.length));
  } else if (mode === 'abort-memory') {
    // What V8 does when a background thread hits the heap limit (Windows CI, 2026-12-28).
    process.stderr.write(
      'FATAL ERROR: LocalHeap: allocation failed Allocation failed - JavaScript heap out of memory\n',
      () => process.abort(),
    );
  } else if (mode === 'hang') {
    setInterval(() => {}, 1_000);
  } else if (mode === 'exit') {
    process.exit(3);
  }
});
