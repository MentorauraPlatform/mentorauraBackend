import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { CalculationService } from '../../commission/calculation/calculation.service';

export interface ZoPayWebhookEvent {
  event: string;
  data: {
    transaction_id?: string;
    id?: string;
    amount?: string | number;
    currency?: string;
    gateway?: string;
    failure_reason?: string;
    metadata?: Record<string, string>;
    [key: string]: unknown;
  };
  timestamp?: string;
}

@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly calculationService: CalculationService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  /**
   * Process incoming webhook event with DB-backed idempotency & atomic settlement
   */
  async handleZoPayWebhook(payload: ZoPayWebhookEvent, deliveryId?: string) {
    this.logger.log(
      `Received webhook event: ${payload.event} (delivery: ${deliveryId || 'none'})`,
    );

    // 1. DB-backed delivery ID deduplication (survives restarts & multiple replicas)
    if (deliveryId) {
      try {
        await this.prisma.webhookDelivery.create({
          data: {
            provider: 'zopay',
            deliveryId,
            event: payload.event || 'unknown',
          },
        });
      } catch (err: unknown) {
        if (
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2002'
        ) {
          this.logger.log(`Duplicate webhook delivery ignored: ${deliveryId}`);
          return { received: true, deduplicated: true };
        }
        throw err;
      }
    }

    const event = payload.event;
    const data = payload.data || {};
    const transactionId = data.transaction_id || data.id;
    const metadataPaymentId = data.metadata?.paymentId;
    const metadataMentorshipId = data.metadata?.mentorshipId;

    if (!transactionId && !metadataPaymentId && !metadataMentorshipId) {
      this.logger.warn(
        'Webhook payload contains no identifier for payment matching',
      );
      return { received: true, ignored: true, reason: 'No identifier found' };
    }

    // 2. Find matching payment record
    let payment = metadataPaymentId
      ? await this.prisma.payment.findUnique({
          where: { id: metadataPaymentId },
          include: { mentorship: true },
        })
      : null;

    if (!payment && transactionId) {
      payment = await this.prisma.payment.findFirst({
        where: { providerReference: transactionId },
        include: { mentorship: true },
      });
    }

    if (!payment && metadataMentorshipId) {
      payment = await this.prisma.payment.findFirst({
        where: {
          mentorshipId: metadataMentorshipId,
          status: { in: ['PENDING', 'PROCESSING'] },
        },
        orderBy: { createdAt: 'desc' },
        include: { mentorship: true },
      });
    }

    if (!payment) {
      this.logger.warn(
        `No payment record matched for transaction ${transactionId || metadataPaymentId || metadataMentorshipId}`,
      );
      return { received: true, unmapped: true };
    }

    // 3. Handle Payment Succeeded
    if (event === 'payment.succeeded') {
      // Verify amount and currency match when provided in webhook payload
      if (
        data.amount !== undefined &&
        data.amount !== null &&
        data.amount !== ''
      ) {
        const parsedAmount = Number(data.amount);
        if (
          !Number.isFinite(parsedAmount) ||
          BigInt(Math.round(parsedAmount)) !== payment.amount
        ) {
          this.logger.error(
            `Webhook amount mismatch for payment ${payment.id}: expected ${payment.amount}, got ${data.amount}`,
          );
          throw new BadRequestException('Webhook payment amount mismatch');
        }
      }

      if (data.currency) {
        if (
          data.currency.trim().toUpperCase() !== payment.currency.toUpperCase()
        ) {
          this.logger.error(
            `Webhook currency mismatch for payment ${payment.id}: expected ${payment.currency}, got ${data.currency}`,
          );
          throw new BadRequestException('Webhook payment currency mismatch');
        }
      }

      // Compute commission snapshot at settlement time
      const split = await this.calculationService.calculateSplit(
        payment.amount,
        payment.mentorship?.mentorId,
        payment.currency,
      );

      // Atomic conditional settlement + mentorship activation inside single transaction
      const { settled, activated } = await this.prisma.$transaction(
        async (tx) => {
          const paymentUpdate = await tx.payment.updateMany({
            where: {
              id: payment.id,
              status: { notIn: ['SUCCESS', 'REFUNDED'] },
            },
            data: {
              status: 'SUCCESS',
              providerReference: transactionId || payment.providerReference,
              commissionRate: split.commissionRate,
              commissionAmount: split.platformFee,
            },
          });

          if (paymentUpdate.count === 0) {
            return { settled: false, activated: false };
          }

          const mentorshipUpdate = await tx.mentorship.updateMany({
            where: {
              id: payment.mentorshipId,
              status: 'INTRO',
            },
            data: {
              status: 'ACTIVE',
              startedAt: new Date(),
            },
          });

          return {
            settled: true,
            activated: mentorshipUpdate.count > 0,
          };
        },
      );

      if (!settled) {
        this.logger.log(
          `Payment ${payment.id} already settled (idempotent callback)`,
        );
        return {
          received: true,
          status: payment.status,
          alreadyProcessed: true,
        };
      }

      this.logger.log(
        `Payment ${payment.id} marked SUCCESS (commission: ${split.commissionRate}% / ${split.platformFee} ${payment.currency}); mentorship activated: ${activated}`,
      );

      if (activated && payment.mentorship) {
        this.eventEmitter.emit('mentorship.activated', {
          mentorshipId: payment.mentorshipId,
          menteeId: payment.mentorship.menteeId,
          mentorId: payment.mentorship.mentorId,
        });
      }

      this.eventEmitter.emit('mentorship.payment.succeeded', {
        paymentId: payment.id,
        mentorshipId: payment.mentorshipId,
        userId: payment.userId,
        amount: Number(payment.amount),
        currency: payment.currency,
        commissionRate: split.commissionRate,
        commissionAmount: Number(split.platformFee),
        provider: payment.provider,
        providerReference: transactionId || payment.providerReference,
      });

      return { received: true, status: 'SUCCESS', activated };
    }

    // 4. Handle Payment Failed (never overwrite SUCCESS or REFUNDED)
    if (event === 'payment.failed') {
      const failResult = await this.prisma.payment.updateMany({
        where: {
          id: payment.id,
          status: { in: ['PENDING', 'PROCESSING'] },
        },
        data: {
          status: 'FAILED',
          providerReference: transactionId || payment.providerReference,
        },
      });

      if (failResult.count === 0) {
        this.logger.log(
          `Ignoring payment.failed for payment ${payment.id} currently in status ${payment.status}`,
        );
        return { received: true, ignored: true, status: payment.status };
      }

      this.logger.warn(
        `Payment ${payment.id} failed: ${data.failure_reason || 'Unknown error'}`,
      );

      this.eventEmitter.emit('mentorship.payment.failed', {
        paymentId: payment.id,
        mentorshipId: payment.mentorshipId,
        userId: payment.userId,
        reason: data.failure_reason,
      });

      return { received: true, status: 'FAILED' };
    }

    this.logger.log(`Unhandled webhook event type: ${event}`);
    return { received: true, unhandled: event };
  }
}
