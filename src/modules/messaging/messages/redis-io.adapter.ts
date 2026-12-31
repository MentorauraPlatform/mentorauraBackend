import { INestApplicationContext, Logger } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import Redis from 'ioredis';
import type { ServerOptions } from 'socket.io';

export class RedisIoAdapter extends IoAdapter {
  private readonly adapterLogger = new Logger(RedisIoAdapter.name);
  private adapterConstructor: ReturnType<typeof createAdapter> | null = null;
  private pubClient: Redis | null = null;
  private subClient: Redis | null = null;

  constructor(appOrHttpServer?: INestApplicationContext) {
    super(appOrHttpServer);
  }

  async connectToRedis(redisUrl?: string): Promise<boolean> {
    const trimmed = (redisUrl || '').trim();
    if (!trimmed) {
      this.adapterLogger.warn(
        'REDIS_URL is not configured; Socket.IO using default in-memory adapter.',
      );
      return false;
    }

    const pub = new Redis(trimmed, {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      connectTimeout: 3000,
      retryStrategy: (times: number) => (times > 2 ? null : 500),
    });
    const sub = pub.duplicate();

    pub.on('error', (err: Error) => {
      this.adapterLogger.warn(`Socket.IO Redis pub error: ${err.message}`);
    });
    sub.on('error', (err: Error) => {
      this.adapterLogger.warn(`Socket.IO Redis sub error: ${err.message}`);
    });

    try {
      await Promise.all([pub.connect(), sub.connect()]);
      this.pubClient = pub;
      this.subClient = sub;
      this.adapterConstructor = createAdapter(pub, sub);
      this.adapterLogger.log(
        'Socket.IO Redis adapter connected and enabled for multi-replica broadcasts.',
      );
      return true;
    } catch (err: any) {
      this.adapterLogger.warn(
        `Unable to connect Socket.IO Redis adapter (${err?.message || 'unknown error'}); falling back to default in-memory adapter.`,
      );
      pub.disconnect();
      sub.disconnect();
      this.pubClient = null;
      this.subClient = null;
      this.adapterConstructor = null;
      return false;
    }
  }

  override createIOServer(port: number, options?: ServerOptions): any {
    const server = super.createIOServer(port, options);
    if (this.adapterConstructor) {
      server.adapter(this.adapterConstructor);
    }
    return server;
  }

  override async close(
    server: Parameters<IoAdapter['close']>[0],
  ): Promise<void> {
    await super.close(server);

    const clients = [this.pubClient, this.subClient].filter((c): c is Redis =>
      Boolean(c),
    );
    this.pubClient = null;
    this.subClient = null;

    await Promise.all(
      clients.map(async (c) => {
        try {
          if (c.status === 'ready') {
            await c.quit();
          } else {
            c.disconnect();
          }
        } catch {
          c.disconnect();
        }
      }),
    );
  }
}
