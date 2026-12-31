import * as Sentry from '@sentry/node';
import { Logger } from '@nestjs/common';

const logger = new Logger('Sentry');
let sentryEnabled = false;

export function initSentry(): boolean {
  const dsn = (process.env.SENTRY_DSN || '').trim();
  if (!dsn) {
    return false;
  }

  Sentry.init({
    dsn,
    environment: process.env.NODE_ENV || 'development',
    tracesSampleRate: 0.2,
  });

  sentryEnabled = true;
  logger.log(
    `Sentry initialized (environment: ${process.env.NODE_ENV || 'development'})`,
  );
  return true;
}

export function isSentryEnabled(): boolean {
  return sentryEnabled;
}

export function captureSentryException(
  exception: unknown,
  extra?: Record<string, unknown>,
): void {
  if (!sentryEnabled) {
    return;
  }

  Sentry.captureException(exception, extra ? { extra } : undefined);
}
