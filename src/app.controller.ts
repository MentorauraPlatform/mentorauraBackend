import {
  Controller,
  Get,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AppService } from './app.service';
import { Public } from './common/decorators/public.decorator';
import { PrismaService } from './common/prisma/prisma.service';
import { RedisService } from './common/redis/redis.service';
import { StorageService } from './common/storage/storage.service';

@Controller({ version: '1' })
export class AppController {
  constructor(
    private readonly appService: AppService,
    private readonly prisma: PrismaService,
    @Optional() private readonly redisService?: RedisService,
    @Optional() private readonly storageService?: StorageService,
  ) {}

  @Public()
  @Get('')
  getHello(): string {
    return this.appService.getHello();
  }

  @Public()
  @Get('health')
  async getHealth() {
    const storage: 'r2' | 'local' = this.storageService?.isCloudConfigured()
      ? 'r2'
      : 'local';

    let redis: 'connected' | 'disabled' | 'disconnected' = 'disabled';
    if (this.redisService?.isConfigured()) {
      const ok = await this.redisService.ping();
      redis = ok ? 'connected' : 'disconnected';
    }

    try {
      await this.prisma.$queryRaw`SELECT 1`;
      return {
        status: 'ok',
        database: 'connected',
        redis,
        storage,
        timestamp: new Date().toISOString(),
      };
    } catch {
      throw new ServiceUnavailableException({
        status: 'error',
        database: 'disconnected',
        redis,
        storage,
        timestamp: new Date().toISOString(),
      });
    }
  }
}
