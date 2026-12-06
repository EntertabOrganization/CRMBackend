import { createClient } from 'redis';

function createRedisClient(url: string) {
  return createClient({
    url,
    disableOfflineQueue: true,
    commandOptions: { timeout: 2000, rejectInFlight: true },
    socket: { connectTimeout: 2000, reconnectStrategy: false },
  });
}

let connection: Promise<ReturnType<typeof createRedisClient>> | undefined;

export function getRedis() {
  const url = process.env.REDIS_URL?.trim();
  if (!url) return undefined;
  if (!connection) {
    const client = createRedisClient(url);
    const pending = client.connect().then(() => client).catch(error => {
      if (connection === pending) connection = undefined;
      throw error;
    });
    client.on('error', () => {
      if (!client.isOpen && connection === pending) connection = undefined;
    });
    connection = pending;
  }
  return connection;
}
