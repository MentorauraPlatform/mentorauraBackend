import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { CalculationService } from '../../commission/calculation/calculation.service';
import { ZopayAdapter } from '../providers/adapters/zopay.adapter';
import {
  InitiatePaymentDto,
  PaymentMethodProvider,
} from './dto/initiate-payment.dto';

@Injectable()
export class CheckoutService {
  private readonly logger = new Logger(CheckoutService.name);
  private readonly frontendUrl: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly zopayAdapter: ZopayAdapter,
    private readonly calculationService: CalculationService,
    private readonly configService: ConfigService,
    private readonly eventEmitter: EventEmitter2,
  ) {
    const rawFrontendUrl =
      this.configService.get<string>('FRONTEND_URL') || 'http://localhost:3000';
    this.frontendUrl = rawFrontendUrl.split(',')[0].trim().replace(/\/$/, '');
  }

  /**
   * Helper to normalize Cameroonian / regional phone numbers to E.164
   */
  private normalizePhoneNumber(phone: string): string {
    const cleaned = phone.replace(/[\s\-\(\)]/g, '');
    if (cleaned.startsWith('+')) {
      return cleaned;
    }
    if (cleaned.startsWith('237') && cleaned.length === 12) {
      return `+${cleaned}`;
    }
    if (
      cleaned.length === 9 &&
      (cleaned.startsWith('6') || cleaned.startsWith('2'))
    ) {
      return `+237${cleaned}`;
    }
    return `+${cleaned}`;
  }

  /**
   * Validate phone number format before creating any payment record
   */
  private validateMobileMoneyPhone(phone?: string): string {
    if (!phone || !phone.trim()) {
      throw new BadRequestException(
        'Phone number is required for Mobile Money payments.',
      );
    }

    const normalized = this.normalizePhoneNumber(phone.trim());
    if (!/^\+\d{9,15}$/.test(normalized)) {
      throw new BadRequestException(
        'Please provide a valid mobile money phone number (e.g., +2376XXXXXXXX or 6XXXXXXXX).',
      );
    }

    return normalized;
  }

  /**
   * Atomically settle a payment, snapshot commission, activate mentorship, and emit events once.
   */
  private async settlePaymentAtomically(params: {
    paymentId: string;
    mentorshipId: string;
    mentorId: string;
    menteeId: string;
    userId: string;
    amount: bigint;
    currency: string;
    provider: string;
    providerReference?: string | null;
  }): Promise<{ settled: boolean; activated: boolean }> {
    const split = await this.calculationService.calculateSplit(
      params.amount,
      params.mentorId,
      params.currency,
    );

    const { settled, activated } = await this.prisma.$transaction(
      async (tx) => {
        const paymentUpdate = await tx.payment.updateMany({
          where: {
            id: params.paymentId,
            status: { notIn: ['SUCCESS', 'REFUNDED'] },
          },
          data: {
            status: 'SUCCESS',
            ...(params.providerReference
              ? { providerReference: params.providerReference }
              : {}),
            commissionRate: split.commissionRate,
            commissionAmount: split.platformFee,
          },
        });

        if (paymentUpdate.count === 0) {
          return { settled: false, activated: false };
        }

        const mentorshipUpdate = await tx.mentorship.updateMany({
          where: {
            id: params.mentorshipId,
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

    if (settled) {
      if (activated) {
        this.eventEmitter.emit('mentorship.activated', {
          mentorshipId: params.mentorshipId,
          menteeId: params.menteeId,
          mentorId: params.mentorId,
        });
      }

      this.eventEmitter.emit('mentorship.payment.succeeded', {
        paymentId: params.paymentId,
        mentorshipId: params.mentorshipId,
        userId: params.userId,
        amount: Number(params.amount),
        currency: params.currency,
        commissionRate: split.commissionRate,
        commissionAmount: Number(split.platformFee),
        provider: params.provider,
        providerReference: params.providerReference ?? undefined,
      });
    }

    return { settled, activated };
  }

  /**
   * Initiate payment for an accepted mentorship in INTRO status
   */
  async initiatePayment(userId: string, dto: InitiatePaymentDto) {
    // 1. Validate provider and phone number BEFORE touching/creating any Payment record
    if (
      dto.provider !== PaymentMethodProvider.MTN_MOMO &&
      dto.provider !== PaymentMethodProvider.ORANGE_MONEY
    ) {
      throw new BadRequestException(
        'Only MTN Mobile Money and Orange Money payments are supported at this time.',
      );
    }

    const normalizedPhone = this.validateMobileMoneyPhone(dto.phoneNumber);

    // 2. Lock mentorship row and verify ownership, status, and absence of duplicate payments atomically
    const { mentorship, payment, priceAmount, currency } =
      await this.prisma.$transaction(async (tx) => {
        // Lock the mentorship row to prevent concurrent duplicate payment creation
        await tx.$queryRaw`SELECT id FROM mentorships WHERE id = ${dto.mentorshipId}::uuid FOR UPDATE`;

        const foundMentorship = await tx.mentorship.findUnique({
          where: { id: dto.mentorshipId },
          include: {
            plan: true,
            mentor: true,
          },
        });

        if (!foundMentorship) {
          throw new NotFoundException(
            `Mentorship ${dto.mentorshipId} not found`,
          );
        }

        if (foundMentorship.menteeId !== userId) {
          throw new ForbiddenException(
            'You can only initiate payment for your own mentorships.',
          );
        }

        if (foundMentorship.status !== 'INTRO') {
          throw new BadRequestException(
            `Cannot initiate payment for mentorship with status '${foundMentorship.status}'. Only INTRO mentorships can be activated.`,
          );
        }

        if (!foundMentorship.plan) {
          throw new BadRequestException(
            'Associated mentorship plan was not found.',
          );
        }

        // Prevent double charges: reject if already paid or payment currently in progress
        const existingSuccess = await tx.payment.findFirst({
          where: {
            mentorshipId: foundMentorship.id,
            status: 'SUCCESS',
          },
          select: { id: true },
        });
        if (existingSuccess) {
          throw new ConflictException(
            'This mentorship has already been paid for.',
          );
        }

        const activePending = await tx.payment.findFirst({
          where: {
            mentorshipId: foundMentorship.id,
            status: { in: ['PENDING', 'PROCESSING'] },
          },
          select: { id: true, status: true },
        });
        if (activePending) {
          throw new ConflictException(
            `A payment (${activePending.id}) is already in progress for this mentorship. Please complete or check its status before trying again.`,
          );
        }

        const amountNum = Number(foundMentorship.plan.priceAmount);
        if (isNaN(amountNum) || amountNum <= 0) {
          throw new BadRequestException('Mentorship plan price is invalid.');
        }

        const planCurrency = foundMentorship.plan.currency || 'XAF';

        const createdPayment = await tx.payment.create({
          data: {
            mentorshipId: foundMentorship.id,
            userId,
            amount: BigInt(Math.round(amountNum)),
            currency: planCurrency,
            provider: dto.provider,
            status: 'PENDING',
          },
        });

        return {
          mentorship: foundMentorship,
          payment: createdPayment,
          priceAmount: amountNum,
          currency: planCurrency,
        };
      });

    this.logger.log(
      `Initiating payment ${payment.id} for mentorship ${mentorship.id} (${priceAmount} ${currency}) via ${dto.provider}`,
    );

    try {
      const gateway =
        dto.provider === PaymentMethodProvider.MTN_MOMO
          ? 'MTN_MOMO'
          : 'ORANGE_MONEY';

      // Step 1: Create Quote
      const quote = await this.zopayAdapter.createCollectionQuote({
        gateway,
        transaction_type: 'COLLECTION',
        amount: priceAmount.toString(),
        currency,
        payer: {
          msisdn: normalizedPhone,
        },
      });

      // Step 2: Execute Collection
      const collect = await this.zopayAdapter.executeCollection({
        quote_id: quote.quote_id,
        idempotency_key: payment.id,
      });

      if (collect.status === 'SUCCESS') {
        await this.settlePaymentAtomically({
          paymentId: payment.id,
          mentorshipId: mentorship.id,
          mentorId: mentorship.mentorId,
          menteeId: mentorship.menteeId,
          userId,
          amount: payment.amount,
          currency,
          provider: dto.provider,
          providerReference: collect.transaction_id,
        });

        return {
          paymentId: payment.id,
          status: 'SUCCESS',
          provider: dto.provider,
          providerReference: collect.transaction_id,
          instructions:
            gateway === 'MTN_MOMO'
              ? `Payment via MTN MoMo (${normalizedPhone}) completed successfully.`
              : `Payment via Orange Money (${normalizedPhone}) completed successfully.`,
          quote: {
            totalAmount: quote.total_amount,
            fees: quote.fees,
            expiresAt: quote.expires_at,
          },
        };
      }

      const updatedPayment = await this.prisma.payment.update({
        where: { id: payment.id },
        data: {
          providerReference: collect.transaction_id,
          status: 'PROCESSING',
        },
      });

      return {
        paymentId: updatedPayment.id,
        status: updatedPayment.status,
        provider: dto.provider,
        providerReference: collect.transaction_id,
        instructions:
          gateway === 'MTN_MOMO'
            ? `A prompt has been sent to ${normalizedPhone}. Please check your phone and enter your MTN MoMo PIN to approve.`
            : `A prompt has been sent to ${normalizedPhone}. Please check your phone and enter your Orange Money PIN to approve.`,
        quote: {
          totalAmount: quote.total_amount,
          fees: quote.fees,
          expiresAt: quote.expires_at,
        },
      };
    } catch (err: unknown) {
      const error = err as Error;
      this.logger.error(
        `Payment initiation failed: ${error.message}`,
        error.stack,
      );
      // Mark payment as FAILED (only if still PENDING/PROCESSING)
      await this.prisma.payment.updateMany({
        where: {
          id: payment.id,
          status: { in: ['PENDING', 'PROCESSING'] },
        },
        data: { status: 'FAILED' },
      });
      throw new BadRequestException(
        error.message || 'Payment initiation failed. Please try again.',
      );
    }
  }

  /**
   * Get payment status and poll ZoPay if still pending/processing
   */
  async getPaymentStatus(paymentId: string, userId: string) {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      include: {
        mentorship: {
          include: {
            plan: true,
          },
        },
      },
    });

    if (!payment) {
      throw new NotFoundException(`Payment ${paymentId} not found`);
    }

    if (payment.userId !== userId) {
      throw new ForbiddenException(
        'You can only access status for your own payments.',
      );
    }

    // If already in a terminal state in database
    if (
      payment.status === 'SUCCESS' ||
      payment.status === 'FAILED' ||
      payment.status === 'REFUNDED'
    ) {
      return {
        paymentId: payment.id,
        status: payment.status,
        provider: payment.provider,
        providerReference: payment.providerReference,
        mentorshipId: payment.mentorshipId,
        mentorshipStatus: payment.mentorship.status,
        amount: Number(payment.amount),
        currency: payment.currency,
        createdAt: payment.createdAt,
      };
    }

    // If PENDING/PROCESSING and has a providerReference, check with ZoPay gateway
    if (payment.providerReference) {
      try {
        const result = await this.zopayAdapter.getTransactionStatus(
          payment.providerReference,
        );

        if (result?.transaction?.status === 'SUCCESS') {
          await this.settlePaymentAtomically({
            paymentId: payment.id,
            mentorshipId: payment.mentorshipId,
            mentorId: payment.mentorship.mentorId,
            menteeId: payment.mentorship.menteeId,
            userId: payment.userId,
            amount: payment.amount,
            currency: payment.currency,
            provider: payment.provider,
            providerReference: payment.providerReference,
          });

          const refreshed = await this.prisma.payment.findUnique({
            where: { id: payment.id },
            include: { mentorship: { select: { status: true } } },
          });

          return {
            paymentId: payment.id,
            status: refreshed?.status ?? 'SUCCESS',
            provider: payment.provider,
            providerReference: payment.providerReference,
            mentorshipId: payment.mentorshipId,
            mentorshipStatus: refreshed?.mentorship?.status ?? 'ACTIVE',
            amount: Number(payment.amount),
            currency: payment.currency,
            createdAt: payment.createdAt,
          };
        } else if (
          result?.transaction?.status === 'FAILED' ||
          result?.transaction?.status === 'CANCELLED'
        ) {
          await this.prisma.payment.updateMany({
            where: {
              id: payment.id,
              status: { in: ['PENDING', 'PROCESSING'] },
            },
            data: { status: 'FAILED' },
          });

          const refreshed = await this.prisma.payment.findUnique({
            where: { id: payment.id },
            include: { mentorship: { select: { status: true } } },
          });

          return {
            paymentId: payment.id,
            status: refreshed?.status ?? 'FAILED',
            provider: payment.provider,
            providerReference: payment.providerReference,
            mentorshipId: payment.mentorshipId,
            mentorshipStatus:
              refreshed?.mentorship?.status ?? payment.mentorship.status,
            amount: Number(payment.amount),
            currency: payment.currency,
            createdAt: payment.createdAt,
          };
        }
      } catch (checkErr) {
        this.logger.warn(
          `Status check from ZoPay gateway failed for ${payment.providerReference}: ${(checkErr as Error).message}`,
        );
      }
    }

    return {
      paymentId: payment.id,
      status: payment.status,
      provider: payment.provider,
      providerReference: payment.providerReference,
      mentorshipId: payment.mentorshipId,
      mentorshipStatus: payment.mentorship.status,
      amount: Number(payment.amount),
      currency: payment.currency,
      createdAt: payment.createdAt,
    };
  }
}
