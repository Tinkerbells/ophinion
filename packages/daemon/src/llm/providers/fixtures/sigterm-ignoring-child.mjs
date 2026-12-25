// Test-only harness child: announces readiness, ignores SIGTERM, and keeps the event loop
// alive until a forced kill arrives. It reports each received SIGTERM on stderr so tests can
// synchronize on graceful termination delivery without sleeping.
process.on('SIGTERM', () => {
  process.stderr.write('sigterm-observed\n');
});
process.stdout.write(`${JSON.stringify({ type: 'ready', pid: process.pid })}\n`);
setInterval(() => {}, 60_000);
