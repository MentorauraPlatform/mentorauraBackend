import { Test, TestingModule } from '@nestjs/testing';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { PrismaService } from './common/prisma/prisma.service';
import { RedisService } from './common/redis/redis.service';
import { StorageService } from './common/storage/storage.service';

describe('AppController', () => {
  let appController: AppController;
  const mockPrisma = {
    $queryRaw: jest.fn().mockResolvedValue([{ '?column?': 1 }]),
  };
  const mockRedis = {
    isConfigured: jest.fn().mockReturnValue(true),
    ping: jest.fn().mockResolvedValue(true),
  };
  const mockStorage = {
    isCloudConfigured: jest.fn().mockReturnValue(true),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    mockPrisma.$queryRaw.mockResolvedValue([{ '?column?': 1 }]);
    mockRedis.isConfigured.mockReturnValue(true);
    mockRedis.ping.mockResolvedValue(true);
    mockStorage.isCloudConfigured.mockReturnValue(true);

    const app: TestingModule = await Test.createTestingModule({
      controllers: [AppController],
      providers: [
        AppService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: RedisService, useValue: mockRedis },
        { provide: StorageService, useValue: mockStorage },
      ],
    }).compile();

    appController = app.get<AppController>(AppController);
  });

  describe('root', () => {
    it('should return "Hello World!"', () => {
      expect(appController.getHello()).toBe('Hello World!');
    });

    it('should return ok status with database, redis, and storage health', async () => {
      const res = await appController.getHealth();
      expect(res.status).toBe('ok');
      expect(res.database).toBe('connected');
      expect(res.redis).toBe('connected');
      expect(res.storage).toBe('r2');
      expect(mockPrisma.$queryRaw).toHaveBeenCalled();
    });

    it('should report disabled redis and local storage when unconfigured', async () => {
      mockRedis.isConfigured.mockReturnValue(false);
      mockStorage.isCloudConfigured.mockReturnValue(false);

      const res = await appController.getHealth();
      expect(res.status).toBe('ok');
      expect(res.redis).toBe('disabled');
      expect(res.storage).toBe('local');
    });
  });
});
