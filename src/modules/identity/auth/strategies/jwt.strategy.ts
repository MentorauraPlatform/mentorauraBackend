import {
  Injectable,
  OnModuleInit,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../../../common/prisma/prisma.service';
import { RedisService } from '../../../../common/redis/redis.service';
import type { Request } from 'express';

export interface JwtPayload {
  sub: string;
  email: string;
  isMentor?: boolean;
  role?: string;
  tokenVersion?: number;
}

export interface ValidatedUser {
  userId: string;
  email: string;
  isMentor: boolean;
  role: string;
}

interface CachedAuthUser extends ValidatedUser {
  tokenVersion: number;
  cachedAt: number;
}

const AUTH_USER_CACHE_TTL_MS = 60 * 1000; // 60 seconds cache
const MAX_AUTH_USER_CACHE_SIZE = 2000;
const authUserCache = new Map<string, CachedAuthUser>();

export const AUTH_INVALIDATE_CHANNEL = 'mentoraura:auth:invalidate';
let redisInvalidationBridge: RedisService | null = null;

export function invalidateAuthUserCache(userId: string) {
  authUserCache.delete(userId);
  if (redisInvalidationBridge?.isConnected()) {
    void redisInvalidationBridge.publish(AUTH_INVALIDATE_CHANNEL, userId);
  }
}

@Injectable()
export class JwtStrategy
  extends PassportStrategy(Strategy, 'jwt')
  implements OnModuleInit
{
  constructor(
    configService: ConfigService,
    private readonly prisma: PrismaService,
    @Optional() private readonly redisService?: RedisService,
  ) {
    const secret = configService.get<string>('jwt.secret');
    if (!secret) {
      throw new Error('JWT_SECRET is not configured');
    }

    const bearerExtractor = ExtractJwt.fromAuthHeaderAsBearerToken();

    super({
      jwtFromRequest: (req: Request): string | null => {
        const bearerToken = bearerExtractor(req);
        if (bearerToken) {
          return bearerToken;
        }

        const cookies = req?.cookies as Record<string, string> | undefined;
        if (cookies?.access_token) {
          return cookies.access_token;
        }

        return null;
      },
      ignoreExpiration: false,
      secretOrKey: secret,
    });

    if (this.redisService) {
      redisInvalidationBridge = this.redisService;
    }
  }

  async onModuleInit(): Promise<void> {
    if (!this.redisService) return;
    redisInvalidationBridge = this.redisService;
    await this.redisService.subscribe(AUTH_INVALIDATE_CHANNEL, (userId) => {
      if (userId) {
        authUserCache.delete(userId);
      }
    });
  }

  async validate(payload: JwtPayload): Promise<ValidatedUser> {
    if (!payload.sub || typeof payload.tokenVersion !== 'number') {
      throw new UnauthorizedException('Invalid token payload');
    }

    const now = Date.now();
    const cached = authUserCache.get(payload.sub);
    if (cached && now - cached.cachedAt < AUTH_USER_CACHE_TTL_MS) {
      if (cached.tokenVersion !== payload.tokenVersion) {
        throw new UnauthorizedException(
          'Session has been revoked. Please log in again.',
        );
      }

      return {
        userId: cached.userId,
        email: cached.email,
        isMentor: cached.isMentor,
        role: cached.role,
      };
    }

    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: {
        id: true,
        email: true,
        role: true,
        isMentor: true,
        isActive: true,
        deletedAt: true,
        tokenVersion: true,
      },
    });

    if (!user || user.deletedAt) {
      authUserCache.delete(payload.sub);
      throw new UnauthorizedException('User account no longer exists');
    }

    if (!user.isActive) {
      authUserCache.delete(payload.sub);
      throw new UnauthorizedException(
        'User account has been suspended or deactivated',
      );
    }

    if (user.tokenVersion !== payload.tokenVersion) {
      authUserCache.delete(payload.sub);
      throw new UnauthorizedException(
        'Session has been revoked. Please log in again.',
      );
    }

    // Derive roles solely from live DB state (never trust stale payload.role)
    const rawRole = user.role?.toLowerCase();
    const role =
      rawRole === 'admin' || rawRole === 'super_admin'
        ? rawRole
        : user.isMentor || rawRole === 'mentor'
          ? 'mentor'
          : 'mentee';

    const result: ValidatedUser = {
      userId: user.id,
      email: user.email,
      isMentor: Boolean(user.isMentor),
      role,
    };

    // Cap cache size to prevent unbounded memory growth
    if (authUserCache.has(payload.sub)) {
      authUserCache.delete(payload.sub);
    } else if (authUserCache.size >= MAX_AUTH_USER_CACHE_SIZE) {
      const oldestKey = authUserCache.keys().next().value;
      if (oldestKey !== undefined) {
        authUserCache.delete(oldestKey);
      }
    }

    authUserCache.set(payload.sub, {
      ...result,
      tokenVersion: user.tokenVersion,
      cachedAt: now,
    });

    return result;
  }
}
