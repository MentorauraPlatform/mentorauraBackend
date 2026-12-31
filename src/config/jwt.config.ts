import { Logger } from '@nestjs/common';
import { registerAs } from '@nestjs/config';

const logger = new Logger('JwtConfig');

function resolveSecret(envName: string, devFallback: string): string {
  const isProd = process.env.NODE_ENV === 'production';
  const value = process.env[envName]?.trim();

  if (isProd) {
    if (!value || value.length < 32) {
      throw new Error(
        `CRITICAL SECURITY ERROR: ${envName} must be set and at least 32 characters long in production.`,
      );
    }
    return value;
  }

  if (!value) {
    logger.warn(
      `⚠️ ${envName} is not set. Using insecure development-only fallback! Set a strong >=32 char secret before deploying.`,
    );
    return devFallback;
  }

  if (value.length < 32) {
    logger.warn(
      `⚠️ ${envName} is shorter than 32 characters. Use a strong >=32 char secret in production.`,
    );
  }

  return value;
}

export default registerAs('jwt', () => ({
  secret: resolveSecret(
    'JWT_SECRET',
    'dev-only-jwt-secret-do-not-use-in-production-32ch',
  ),
  expiresIn: process.env.JWT_EXPIRES_IN ?? process.env.JWT_EXPIRY ?? '15m',
  refreshSecret: resolveSecret(
    'JWT_REFRESH_SECRET',
    'dev-only-jwt-refresh-secret-do-not-use-in-prod-32',
  ),
  refreshExpiresIn:
    process.env.JWT_REFRESH_EXPIRES_IN ??
    process.env.JWT_REFRESH_EXPIRY ??
    '7d',
}));
