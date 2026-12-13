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
  const env = { ...process.env, APP_ENV: process.env.APP_ENV || 'production', PORT: process.env.PORT || '3001' };
  for (const key of ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET']) {
    if (Buffer.byteLength(env[key] ?? '') < 32 || env[key].startsWith('replace-with-')) {
      throw new Error(`Set ${key} to a random secret of at least 32 bytes.`);
    }
  }
  if (env.JWT_ACCESS_SECRET === env.JWT_REFRESH_SECRET) throw new Error('Use different JWT access and refresh secrets.');

  if (env.EVOLUTION_API_URL || env.EVOLUTION_API_KEY || env.WHATSAPP_CREDENTIALS_KEY) {
    for (const urlKey of ['EVOLUTION_API_URL', 'PUBLIC_API_URL']) {
      const value = (env[urlKey] ?? '').trim();
      let parsed;
      try { parsed = new URL(value); } catch { parsed = null; }
      if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
        throw new Error(`Set ${urlKey} to a valid http or https URL when WhatsApp Web is enabled.`);
      }
    }
    const evoKey = (env.EVOLUTION_API_KEY ?? '').trim();
    if (!evoKey || evoKey.startsWith('replace-with-')) {
      throw new Error('Set EVOLUTION_API_KEY when WhatsApp Web is enabled.');
    }
    const credsKey = (env.WHATSAPP_CREDENTIALS_KEY ?? '').trim();
    if (credsKey.length < 32 || credsKey.startsWith('replace-with-')) {
      throw new Error('Set WHATSAPP_CREDENTIALS_KEY to a random secret of at least 32 characters.');
    }
  }

  if (process.env.CRM_RUN_MIGRATIONS === 'true') {
    if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL before enabling startup migrations.');
    const status = await run([require.resolve('prisma/build/index.js'), 'migrate', 'deploy']);
    if (stopping) return;
    if (status !== 0) throw new Error(`Prisma migrations failed (${status}).`);
  }

  if (stopping) return;
  const status = await run(['--import', 'tsx', 'Script/Seeding/SyncBillingPrices.ts'], env);
  if (stopping) return;
  if (status !== 0) throw new Error('Billing price synchronization failed.');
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
