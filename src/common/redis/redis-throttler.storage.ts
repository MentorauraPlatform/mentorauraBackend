import { Logger } from '@nestjs/common';
import type { ThrottlerStorage } from '@nestjs/throttler';
import type { ThrottlerStorageRecord } from '@nestjs/throttler/dist/throttler-storage-record.interface';
import { RedisService } from './redis.service';

interface MemoryThrottleEntry {
  totalHits: number;
  expiresAt: number;
  blockExpiresAt: number;
}

const MAX_MEMORY_ENTRIES = 10000;

export class RedisThrottlerStorage implements ThrottlerStorage {
  private readonly logger = new Logger(RedisThrottlerStorage.name);
  private readonly memoryStore = new Map<string, MemoryThrottleEntry>();

  constructor(private readonly redisService: RedisService) {}

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    const client = this.redisService.getClient();
    if (client && this.redisService.isConnected()) {
      try {
        return await this.incrementRedis(
          client,
          key,
          ttl,
          limit,
          blockDuration,
          throttlerName,
        );
      } catch (err: any) {
        this.logger.warn(
          `Redis throttler failed (${err?.message}); falling back to in-memory store`,
        );
      }
    }

    return this.incrementMemory(key, ttl, limit, blockDuration, throttlerName);
  }

  private async incrementRedis(
    client: NonNullable<ReturnType<RedisService['getClient']>>,
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    const hitKey = `mentoraura:throttle:${throttlerName}:${key}`;
    const blockKey = `mentoraura:throttle:block:${throttlerName}:${key}`;

    if (blockDuration > 0) {
      const blockPttl = await client.pttl(blockKey);
      if (blockPttl > 0) {
        const hitPttl = await client.pttl(hitKey);
        return {
          totalHits: limit + 1,
          timeToExpire: Math.ceil(Math.max(hitPttl, 0) / 1000),
          isBlocked: true,
          timeToBlockExpire: Math.ceil(blockPttl / 1000),
        };
      }
    }

    const totalHits = await client.incr(hitKey);
    let pttl: number;

    if (totalHits === 1) {
      await client.pexpire(hitKey, ttl);
      pttl = ttl;
    } else {
      pttl = await client.pttl(hitKey);
      if (pttl < 0) {
        await client.pexpire(hitKey, ttl);
        pttl = ttl;
      }
    }

    let isBlocked = false;
    let timeToBlockExpire = 0;

    if (totalHits > limit && blockDuration > 0) {
      await client.set(blockKey, '1', 'PX', blockDuration);
      isBlocked = true;
      timeToBlockExpire = Math.ceil(blockDuration / 1000);
    }

    return {
      totalHits,
      timeToExpire: Math.ceil(Math.max(pttl, 0) / 1000),
      isBlocked,
      timeToBlockExpire,
    };
  }

  private incrementMemory(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): ThrottlerStorageRecord {
    const now = Date.now();
    const compositeKey = `${throttlerName}:${key}`;

    if (this.memoryStore.size >= MAX_MEMORY_ENTRIES) {
      for (const [k, entry] of this.memoryStore.entries()) {
        if (entry.expiresAt <= now && entry.blockExpiresAt <= now) {
          this.memoryStore.delete(k);
        }
      }
    }

    const existing = this.memoryStore.get(compositeKey);
    if (existing && existing.blockExpiresAt > now) {
      return {
        totalHits: existing.totalHits,
        timeToExpire: Math.ceil(Math.max(existing.expiresAt - now, 0) / 1000),
        isBlocked: true,
        timeToBlockExpire: Math.ceil((existing.blockExpiresAt - now) / 1000),
      };
    }

    let entry: MemoryThrottleEntry;
    if (!existing || existing.expiresAt <= now) {
      entry = {
        totalHits: 1,
        expiresAt: now + ttl,
        blockExpiresAt: 0,
      };
    } else {
      entry = {
        totalHits: existing.totalHits + 1,
        expiresAt: existing.expiresAt,
        blockExpiresAt: existing.blockExpiresAt,
      };
    }

    let isBlocked = false;
    let timeToBlockExpire = 0;

    if (entry.totalHits > limit && blockDuration > 0) {
      entry.blockExpiresAt = now + blockDuration;
      isBlocked = true;
      timeToBlockExpire = Math.ceil(blockDuration / 1000);
    }

    this.memoryStore.set(compositeKey, entry);

    return {
      totalHits: entry.totalHits,
      timeToExpire: Math.ceil(Math.max(entry.expiresAt - now, 0) / 1000),
      isBlocked,
      timeToBlockExpire,
    };
  }
}
