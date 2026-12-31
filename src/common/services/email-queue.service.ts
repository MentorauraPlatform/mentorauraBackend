import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import * as nodemailer from 'nodemailer';
import { RedisService } from '../redis/redis.service';

export interface EmailJobPayload {
  from: string;
  to: string;
  subject: string;
  html: string;
  text?: string;
}

export const EMAIL_QUEUE_NAME = 'mentoraura-emails';

@Injectable()
export class EmailQueueService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EmailQueueService.name);
  private readonly transporter: nodemailer.Transporter | null;
  private readonly smtpConfigured: boolean;
  private queue: Queue<EmailJobPayload> | null = null;
  private worker: Worker<EmailJobPayload> | null = null;

  constructor(
    private readonly configService: ConfigService,
    private readonly redisService: RedisService,
  ) {
    const host = this.configService.get<string>('SMTP_HOST');
    const port = Number(this.configService.get<number>('SMTP_PORT', 587));
    const user =
      this.configService.get<string>('EMAIL_HOST_USER') ||
      this.configService.get<string>('SMTP_USER');
    const pass =
      this.configService.get<string>('EMAIL_HOST_PASSWORD') ||
      this.configService.get<string>('SMTP_PASS');

    if (host && user && pass) {
      this.smtpConfigured = true;
      this.transporter = nodemailer.createTransport({
        host,
        port,
        secure: port === 465,
        auth: { user, pass },
      });
    } else {
      this.smtpConfigured = false;
      this.transporter = null;
    }
  }

  async onModuleInit(): Promise<void> {
    const redisUrl = this.redisService.getRedisUrl();
    if (!redisUrl || !this.redisService.isConnected()) {
      this.logger.log(
        'Redis unavailable; EmailQueueService will send emails directly in-process.',
      );
      return;
    }

    try {
      const connection: ConnectionOptions = {
        url: redisUrl,
        maxRetriesPerRequest: null,
        enableOfflineQueue: false,
      };

      this.queue = new Queue<EmailJobPayload>(EMAIL_QUEUE_NAME, {
        connection,
        defaultJobOptions: {
          attempts: 3,
          backoff: {
            type: 'exponential',
            delay: 5000,
          },
          removeOnComplete: 500,
          removeOnFail: 1000,
        },
      });

      this.queue.on('error', (err: Error) => {
        this.logger.warn(`BullMQ email queue error: ${err.message}`);
      });

      this.worker = new Worker<EmailJobPayload>(
        EMAIL_QUEUE_NAME,
        async (job) => {
          await this.deliverDirect(job.data);
        },
        {
          connection: {
            url: redisUrl,
            maxRetriesPerRequest: null,
          },
          concurrency: 5,
        },
      );

      this.worker.on('completed', (job) => {
        this.logger.log(
          `Email job ${job.id} delivered to ${job.data.to} ("${job.data.subject}")`,
        );
      });

      this.worker.on('failed', (job, err) => {
        this.logger.error(
          `Email job ${job?.id ?? 'unknown'} failed for ${job?.data?.to ?? 'unknown'}: ${err.message}`,
        );
      });

      this.worker.on('error', (err: Error) => {
        this.logger.warn(`BullMQ email worker error: ${err.message}`);
      });

      this.logger.log(
        `BullMQ email queue "${EMAIL_QUEUE_NAME}" and worker initialized.`,
      );
    } catch (err: any) {
      this.logger.warn(
        `Failed to initialize BullMQ email queue (${err?.message}); falling back to direct email delivery.`,
      );
      await this.closeBullResources();
    }
  }

  isConfigured(): boolean {
    return this.smtpConfigured && Boolean(this.transporter);
  }

  isQueueActive(): boolean {
    return Boolean(this.queue && this.redisService.isConnected());
  }

  private async deliverDirect(payload: EmailJobPayload): Promise<void> {
    if (!this.transporter) {
      throw new Error('SMTP transporter is not configured');
    }

    await this.transporter.sendMail({
      from: payload.from,
      to: payload.to,
      subject: payload.subject,
      html: payload.html,
      ...(payload.text ? { text: payload.text } : {}),
    });
  }

  async enqueueOrSend(payload: EmailJobPayload): Promise<boolean> {
    if (!this.smtpConfigured || !this.transporter) {
      this.logger.warn(
        `Skipping outbound email to ${payload.to}: SMTP not configured`,
      );
      return false;
    }

    if (this.queue && this.redisService.isConnected()) {
      try {
        await this.queue.add('send-email', payload, {
          attempts: 3,
          backoff: {
            type: 'exponential',
            delay: 5000,
          },
          removeOnComplete: 500,
          removeOnFail: 1000,
        });
        this.logger.log(
          `Enqueued email to ${payload.to} ("${payload.subject}")`,
        );
        return true;
      } catch (err: any) {
        this.logger.warn(
          `Failed to enqueue email to ${payload.to} (${err?.message}); falling back to direct send`,
        );
      }
    }

    try {
      await this.deliverDirect(payload);
      this.logger.log(`Email sent directly to ${payload.to}`);
      return true;
    } catch (err: any) {
      this.logger.error(
        `Failed to send email directly to ${payload.to}: ${err?.message}`,
        err?.stack,
      );
      return false;
    }
  }

  private async closeBullResources(): Promise<void> {
    const worker = this.worker;
    const queue = this.queue;
    this.worker = null;
    this.queue = null;

    if (worker) {
      try {
        await worker.close();
      } catch {
        // Ignore shutdown errors
      }
    }
    if (queue) {
      try {
        await queue.close();
      } catch {
        // Ignore shutdown errors
      }
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.closeBullResources();
  }
}
