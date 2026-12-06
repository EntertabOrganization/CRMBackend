const { spawn } = require('node:child_process');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const children = new Set();
let stopping = false;

function stop(signal = 'SIGTERM') {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill(signal);
  setTimeout(() => {
    for (const child of children) child.kill('SIGKILL');
  }, 20_000).unref();
}

function run(args, env = process.env) {
  const child = spawn(process.execPath, args, { cwd: root, env, stdio: 'inherit' });
  children.add(child);
  return new Promise((resolve, reject) => {
    child.once('error', (error) => {
      children.delete(child);
      reject(error);
    });
    child.once('exit', (code, signal) => {
      children.delete(child);
      resolve(code ?? signal);
    });
  });
}

async function serve(name, args, env) {
  const status = await run(args, env);
  if (!stopping) throw new Error(`${name} exited unexpectedly (${status}).`);
}

async function start() {
  if (process.env.CRM_RUN_MIGRATIONS === 'true') {
    if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL before enabling startup migrations.');
    const status = await run([require.resolve('prisma/build/index.js'), 'migrate', 'deploy']);
    if (stopping) return;
    if (status !== 0) throw new Error(`Prisma migrations failed (${status}).`);
  }

  const env = { ...process.env, PORT: process.env.PORT || '3001' };
  await Promise.all([
    serve('CRM API', [require.resolve('next/dist/bin/next'), 'start', '--hostname', '0.0.0.0'], env),
    serve('CRM worker', ['--import', 'tsx', 'src/server/process-platform/workers.ts'], env),
  ]);
}

process.once('SIGTERM', () => stop());
process.once('SIGINT', () => stop('SIGINT'));
start().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
  stop();
});
