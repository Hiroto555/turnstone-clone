import process from 'node:process';

const { startRuntime } = await import(process.argv[2]);
let runtime;
process.on('message', async ({ dataDir, token, step, rootId, boundary, type }) => {
  if (type === 'stop') {
    await runtime.close();
    process.disconnect();
    return;
  }
  runtime = await startRuntime({
    dataDir, token, delegate: () => step, leaseMs: 500, sweepMs: 20,
    onCommit(events) {
      for (const event of events) {
        if (boundary === 'delegation' && event.type === 'delegation.created') process.kill(process.pid, 'SIGKILL');
        if (event.type !== 'run.status') continue;
        if ((boundary === 'poison' && event.runId === rootId && event.status === 'running') ||
            (boundary === 'claim' && event.runId !== rootId && event.status === 'running') ||
            (boundary === 'child' && event.runId !== rootId && event.status === 'succeeded') ||
            (boundary === 'final' && event.runId === rootId && event.status === 'succeeded')) {
          process.kill(process.pid, 'SIGKILL');
        }
      }
    },
  });
  process.send({ type: 'ready', port: runtime.port });
});
