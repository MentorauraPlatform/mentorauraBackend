import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

type ChannelHandler = (message: string) => void;

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private readonly redisUrl: string | null;
  private client: Redis | null = null;
  private subClient: Redis | null = null;
  private connected = false;
  private readonly handlers = new Map<string, Set<ChannelHandler>>();

  constructor(private readonly configService: ConfigService) {
    const configured = (
      this.configService.get<string>('REDIS_URL') || ''
    ).trim();
    this.redisUrl = configured || null;

    if (!this.redisUrl) {
      this.logger.warn(
        'REDIS_URL is not configured; Redis features will run in local in-memory mode.',
      );
      return;
    }

    this.client = new Redis(this.redisUrl, {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      connectTimeout: 3000,
      retryStrategy: (times: number) => {
        if (times > 3) {
          return null;
        }
        return Math.min(times * 500, 2000);
      },
    });

    this.client.on('ready', () => {
      this.connected = true;
      this.logger.log('Connected to Redis');
    });

    this.client.on('error', (err: Error) => {
      this.connected = false;
      this.logger.warn(`Redis client error: ${err.message}`);
    });

    this.client.on('close', () => {
      this.connected = false;
    });

    this.client.on('end', () => {
      this.connected = false;
    });
  }

  async onModuleInit(): Promise<void> {
    if (!this.client) return;

    try {
      await this.client.connect();
      this.connected = this.client.status === 'ready';
    } catch (err: any) {
      this.connected = false;
      this.logger.warn(
        `Unable to connect to Redis (${err?.message || 'unknown error'}); continuing in degraded in-memory mode.`,
      );
    }
  }

  isConfigured(): boolean {
    return Boolean(this.redisUrl);
  }

  isConnected(): boolean {
    return Boolean(
      this.client && this.connected && this.client.status === 'ready',
    );
  }

  getRedisUrl(): string | null {
    return this.redisUrl;
  }

  getClient(): Redis | null {
    return this.isConnected() ? this.client : null;
  }

  async ping(): Promise<boolean> {
    if (!this.client || !this.isConnected()) {
      return false;
    }
    try {
      const res = await this.client.ping();
      return res === 'PONG';
    } catch {
      return false;
    }
  }

  async publish(channel: string, message: string): Promise<boolean> {
    if (!this.client || !this.isConnected()) {
      return false;
    }
    try {
      await this.client.publish(channel, message);
      return true;
    } catch (err: any) {
      this.logger.warn(
        `Failed to publish to Redis channel ${channel}: ${err?.message}`,
      );
      return false;
    }
  }

  async subscribe(channel: string, handler: ChannelHandler): Promise<void> {
    let set = this.handlers.get(channel);
    const isNewChannel = !set;
    if (!set) {
      set = new Set();
      this.handlers.set(channel, set);
    }
    set.add(handler);

    if (!this.client || !this.isConnected()) {
      return;
    }

    try {
      if (!this.subClient) {
        this.subClient = this.client.duplicate({
          lazyConnect: true,
          maxRetriesPerRequest: 1,
          enableOfflineQueue: false,
          connectTimeout: 3000,
          retryStrategy: (times: number) => (times > 3 ? null : 1000),
        });

        this.subClient.on('error', (err: Error) => {
          this.logger.warn(`Redis subscriber error: ${err.message}`);
        });

        this.subClient.on('message', (chan: string, msg: string) => {
          const channelHandlers = this.handlers.get(chan);
          if (!channelHandlers) return;
          for (const cb of channelHandlers) {
            try {
              cb(msg);
            } catch (err: any) {
              this.logger.error(
                `Error in Redis subscriber handler for ${chan}: ${err?.message}`,
              );
            }
          }
        });

        await this.subClient.connect();
      }

      if (isNewChannel || this.subClient.status === 'ready') {
        await this.subClient.subscribe(channel);
      }
    } catch (err: any) {
      this.logger.warn(
        `Failed to subscribe to Redis channel ${channel}: ${err?.message}`,
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.connected = false;
    this.handlers.clear();

    const clients = [this.subClient, this.client].filter((c): c is Redis =>
      Boolean(c),
    );
    this.subClient = null;
    this.client = null;

    await Promise.all(
      clients.map(async (c) => {
        try {
          if (c.status === 'ready' || c.status === 'connecting') {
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
