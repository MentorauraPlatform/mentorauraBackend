import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { NotificationType, PayoutStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { COMMISSION_SETTING_KEYS } from '../../commission/rules/rules.service';

export const ALLOWED_PAYOUT_PROVIDERS = [
  'MTN_MOMO',
  'ORANGE_MONEY',
  'BANK_TRANSFER',
] as const;

export type PayoutProviderType = (typeof ALLOWED_PAYOUT_PROVIDERS)[number];

export interface RequestPayoutDto {
  amount: number;
  provider: string;
  accountNumber: string;
  accountName?: string;
  currency?: string;
}

export interface ApprovePayoutOptions {
  transactionRef?: string;
  manualSettlement?: boolean;
  notes?: string;
}

export interface CurrencyBalanceSummary {
  currency: string;
  totalGrossRevenue: number;
  totalNetEarned: number;
  totalWithdrawn: number;
  pendingWithdrawals: number;
  availableBalance: number;
}

@Injectable()
export class AdminPayoutsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * List payouts with pagination and filters
   */
  async getPayouts(query: {
    page?: number;
    limit?: number;
    status?: PayoutStatus;
  }) {
    const page = Math.max(1, Number(query.page || 1));
    const limit = Math.min(100, Math.max(1, Number(query.limit || 20)));
    const skip = (page - 1) * limit;

    const where: Prisma.PayoutWhereInput = {};
    if (query.status) {
      where.status = query.status;
    }

    const [total, payouts] = await Promise.all([
      this.prisma.payout.count({ where }),
      this.prisma.payout.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          mentor: {
            select: {
              id: true,
              fullName: true,
              title: true,
              user: { select: { id: true, email: true } },
            },
          },
        },
      }),
    ]);

    const data = payouts.map((p) => ({
      id: p.id,
      amount: Number(p.amount),
      currency: p.currency,
      provider: p.provider,
      accountNumber: p.accountNumber,
      accountName: p.accountName,
      status: p.status,
      transactionRef: p.transactionRef,
      rejectionReason: p.rejectionReason,
      processedAt: p.processedAt,
      createdAt: p.createdAt,
      mentor: {
        id: p.mentor.id,
        userId: p.mentor.user.id,
        name: p.mentor.fullName,
        fullName: p.mentor.fullName,
        email: p.mentor.user.email,
        title: p.mentor.title,
      },
    }));

    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Aggregated payout statistics via DB groupBy
   */
  async getPayoutStats() {
    const grouped = await this.prisma.payout.groupBy({
      by: ['status', 'currency'],
      _count: { _all: true },
      _sum: { amount: true },
    });

    let pendingAmount = 0;
    let pendingCount = 0;
    let paidAmount = 0;
    let paidCount = 0;
    let rejectedCount = 0;
    let totalCount = 0;

    const byCurrency: Record<
      string,
      {
        pendingAmount: number;
        pendingCount: number;
        paidAmount: number;
        paidCount: number;
        rejectedCount: number;
      }
    > = {};

    for (const row of grouped) {
      const curr = (row.currency || 'XAF').toUpperCase();
      const count = row._count._all;
      const amt = Number(row._sum.amount ?? BigInt(0));
      totalCount += count;

      if (!byCurrency[curr]) {
        byCurrency[curr] = {
          pendingAmount: 0,
          pendingCount: 0,
          paidAmount: 0,
          paidCount: 0,
          rejectedCount: 0,
        };
      }

      if (row.status === PayoutStatus.PENDING) {
        byCurrency[curr].pendingAmount += amt;
        byCurrency[curr].pendingCount += count;
        if (curr === 'XAF') pendingAmount += amt;
        pendingCount += count;
      } else if (row.status === PayoutStatus.PAID) {
        byCurrency[curr].paidAmount += amt;
        byCurrency[curr].paidCount += count;
        if (curr === 'XAF') paidAmount += amt;
        paidCount += count;
      } else if (row.status === PayoutStatus.REJECTED) {
        byCurrency[curr].rejectedCount += count;
        rejectedCount += count;
      }
    }

    return {
      currency: 'XAF',
      pendingAmount,
      pendingCount,
      paidAmount,
      paidCount,
      rejectedCount,
      totalCount,
      byCurrency,
    };
  }

  /**
   * Helper to fetch platform commission rate using standardized key precedence
   */
  private async getCommissionRate(
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<number> {
    const settings = await db.platformSetting.findMany({
      where: {
        key: { in: [...COMMISSION_SETTING_KEYS] },
      },
    });
    const byKey = new Map(settings.map((s) => [s.key, s.value]));
    for (const key of COMMISSION_SETTING_KEYS) {
      const val = byKey.get(key);
      if (val !== undefined) {
        const parsed = parseFloat(val);
        if (!isNaN(parsed) && parsed >= 0 && parsed <= 100) {
          return parsed;
        }
      }
    }
    return 15;
  }

  /**
   * Compute available balance, earnings, and withdrawal metrics for a mentor.
   * Accepts an optional transaction client `tx` so balance reads can run inside a FOR UPDATE lock.
   * Uses snapshotted payment.commissionAmount when present (fallback to current rate for legacy rows),
   * excludes REFUNDED payments (counts status='SUCCESS' only), and groups strictly by currency.
   */
  async getMentorBalance(
    mentorUserId: string,
    currency = 'XAF',
    tx?: Prisma.TransactionClient,
  ) {
    const db = tx ?? this.prisma;
    const targetCurrency = (currency || 'XAF').trim().toUpperCase();

    const mentorProfile = await db.mentorProfile.findUnique({
      where: { userId: mentorUserId },
    });
    if (!mentorProfile) {
      throw new NotFoundException('Mentor profile not found');
    }

    const commissionPercent = await this.getCommissionRate(db);
    const defaultRateBasisPoints = BigInt(Math.round(commissionPercent * 100));

    // Only count settled SUCCESS payments (REFUNDED/FAILED/PENDING are excluded)
    const payments = await db.payment.findMany({
      where: {
        status: 'SUCCESS',
        mentorship: { mentorId: mentorProfile.id },
      },
      select: {
        amount: true,
        currency: true,
        commissionRate: true,
        commissionAmount: true,
      },
    });

    // Sum all non-rejected payouts (PENDING, PROCESSING, PAID)
    const activePayouts = await db.payout.findMany({
      where: {
        mentorId: mentorProfile.id,
        status: { not: PayoutStatus.REJECTED },
      },
      select: {
        amount: true,
        currency: true,
        status: true,
      },
    });

    const currencyTotals = new Map<
      string,
      {
        gross: bigint;
        net: bigint;
        withdrawn: bigint;
        pending: bigint;
      }
    >();

    const ensureBucket = (curr: string) => {
      let bucket = currencyTotals.get(curr);
      if (!bucket) {
        bucket = {
          gross: BigInt(0),
          net: BigInt(0),
          withdrawn: BigInt(0),
          pending: BigInt(0),
        };
        currencyTotals.set(curr, bucket);
      }
      return bucket;
    };

    // Always ensure targetCurrency exists in breakdown
    ensureBucket(targetCurrency);

    for (const p of payments) {
      const curr = (p.currency || 'XAF').trim().toUpperCase();
      const bucket = ensureBucket(curr);
      bucket.gross += p.amount;

      let platformFee: bigint;
      if (p.commissionAmount !== null && p.commissionAmount !== undefined) {
        platformFee = p.commissionAmount;
      } else {
        const bps =
          p.commissionRate !== null && p.commissionRate !== undefined
            ? BigInt(Math.round(p.commissionRate * 100))
            : defaultRateBasisPoints;
        platformFee = (p.amount * bps + BigInt(5000)) / BigInt(10000);
      }

      const netAmount =
        p.amount > platformFee ? p.amount - platformFee : BigInt(0);
      bucket.net += netAmount;
    }

    for (const p of activePayouts) {
      const curr = (p.currency || 'XAF').trim().toUpperCase();
      const bucket = ensureBucket(curr);
      if (p.status === PayoutStatus.PAID) {
        bucket.withdrawn += p.amount;
      } else {
        bucket.pending += p.amount;
      }
    }

    const balancesByCurrency: Record<string, CurrencyBalanceSummary> = {};
    for (const [curr, b] of currencyTotals.entries()) {
      const available =
        b.net > b.withdrawn + b.pending
          ? b.net - b.withdrawn - b.pending
          : BigInt(0);
      balancesByCurrency[curr] = {
        currency: curr,
        totalGrossRevenue: Number(b.gross),
        totalNetEarned: Number(b.net),
        totalWithdrawn: Number(b.withdrawn),
        pendingWithdrawals: Number(b.pending),
        availableBalance: Number(available),
      };
    }

    const primary = balancesByCurrency[targetCurrency];

    const minSetting = await db.platformSetting.findFirst({
      where: { key: 'min_payout_amount' },
    });
    const minPayoutAmount = minSetting
      ? Math.max(100, Number(minSetting.value) || 10000)
      : 10000;

    return {
      currency: targetCurrency,
      mentorId: mentorProfile.id,
      mentorName: mentorProfile.fullName,
      totalGrossRevenue: primary.totalGrossRevenue,
      totalNetEarned: primary.totalNetEarned,
      totalWithdrawn: primary.totalWithdrawn,
      pendingWithdrawals: primary.pendingWithdrawals,
      availableBalance: primary.availableBalance,
      balancesByCurrency,
      minPayoutAmount,
      commissionPercent,
    };
  }

  /**
   * List payouts belonging to the authenticated mentor ordered newest first
   */
  async getMentorPayouts(
    mentorUserId: string,
    query?: { page?: number; limit?: number; status?: PayoutStatus },
  ) {
    const mentorProfile = await this.prisma.mentorProfile.findUnique({
      where: { userId: mentorUserId },
      select: { id: true },
    });

    if (!mentorProfile) {
      throw new NotFoundException('Mentor profile not found');
    }

    const where: Prisma.PayoutWhereInput = {
      mentorId: mentorProfile.id,
    };

    if (query?.status && Object.values(PayoutStatus).includes(query.status)) {
      where.status = query.status;
    }

    const hasPagination =
      query?.page !== undefined || query?.limit !== undefined;
    const page = Math.max(1, Number(query?.page || 1));
    const limit = Math.min(100, Math.max(1, Number(query?.limit || 50)));
    const skip = (page - 1) * limit;

    const payouts = await this.prisma.payout.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      ...(hasPagination ? { skip, take: limit } : {}),
    });

    const formattedPayouts = payouts.map((p) => ({
      id: p.id,
      amount: Number(p.amount),
      currency: p.currency,
      provider: p.provider,
      accountNumber: p.accountNumber,
      accountName: p.accountName,
      status: p.status,
      transactionRef: p.transactionRef,
      rejectionReason: p.rejectionReason,
      processedAt: p.processedAt,
      createdAt: p.createdAt,
    }));

    return { data: formattedPayouts };
  }

  /**
   * Request a new payout with balance verification inside a row-locked transaction
   */
  async requestPayout(mentorUserId: string, dto: RequestPayoutDto) {
    if (!Number.isInteger(dto.amount) || dto.amount < 100) {
      throw new BadRequestException(
        'Payout amount must be an integer of at least 100',
      );
    }

    const normalizedProvider = dto.provider?.trim().toUpperCase();
    if (
      !ALLOWED_PAYOUT_PROVIDERS.includes(
        normalizedProvider as PayoutProviderType,
      )
    ) {
      throw new BadRequestException(
        `Invalid payout provider. Must be one of: ${ALLOWED_PAYOUT_PROVIDERS.join(', ')}`,
      );
    }

    const cleanAccount = dto.accountNumber?.trim();
    if (!cleanAccount || cleanAccount.length < 8) {
      throw new BadRequestException(
        'A valid account or mobile money phone number is required',
      );
    }

    const targetCurrency = (dto.currency || 'XAF').trim().toUpperCase();

    const mentorProfile = await this.prisma.mentorProfile.findUnique({
      where: { userId: mentorUserId },
    });
    if (!mentorProfile) {
      throw new NotFoundException('Mentor profile not found');
    }

    const { payout, availableBalance } = await this.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM mentor_profiles WHERE id = ${mentorProfile.id}::uuid FOR UPDATE`;

        const balance = await this.getMentorBalance(
          mentorUserId,
          targetCurrency,
          tx,
        );

        if (dto.amount < balance.minPayoutAmount) {
          throw new BadRequestException(
            `Minimum withdrawal amount is ${balance.minPayoutAmount.toLocaleString()} ${targetCurrency}`,
          );
        }

        if (dto.amount > balance.availableBalance) {
          throw new BadRequestException(
            `Requested payout amount (${dto.amount.toLocaleString()} ${targetCurrency}) exceeds your available balance (${balance.availableBalance.toLocaleString()} ${targetCurrency})`,
          );
        }

        const created = await tx.payout.create({
          data: {
            mentorId: balance.mentorId,
            amount: BigInt(dto.amount),
            currency: targetCurrency,
            provider: normalizedProvider,
            accountNumber: cleanAccount,
            accountName: dto.accountName || mentorProfile.fullName || 'Mentor',
            status: PayoutStatus.PENDING,
          },
        });

        return { payout: created, availableBalance: balance.availableBalance };
      },
    );

    return {
      message: 'Withdrawal payout request submitted successfully',
      data: {
        id: payout.id,
        amount: Number(payout.amount),
        currency: payout.currency,
        status: payout.status,
        provider: payout.provider,
        accountNumber: payout.accountNumber,
        remainingBalance: availableBalance - dto.amount,
        createdAt: payout.createdAt,
      },
    };
  }

  private resolveDisbursementConfirmation(options?: ApprovePayoutOptions): {
    transactionRef: string;
    disbursementMethod: 'PROVIDER_DISBURSEMENT' | 'MANUAL_SETTLEMENT';
  } {
    const explicitRef = options?.transactionRef?.trim();
    if (explicitRef) {
      return {
        transactionRef: explicitRef,
        disbursementMethod: 'PROVIDER_DISBURSEMENT',
      };
    }

    const isManualConfirmed =
      options?.manualSettlement === true ||
      Boolean(
        options?.notes?.trim().toUpperCase().includes('MANUAL_SETTLEMENT'),
      );

    if (isManualConfirmed) {
      const manualRef = `MANUAL-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      return {
        transactionRef: manualRef,
        disbursementMethod: 'MANUAL_SETTLEMENT',
      };
    }

    throw new BadRequestException(
      'Approval requires either a provider transactionRef or explicit manual settlement confirmation (manualSettlement: true or MANUAL_SETTLEMENT note).',
    );
  }

  /**
   * Approve single payout with atomic conditional update & mentor notification
   */
  async approvePayout(
    adminId: string,
    payoutId: string,
    ipAddress?: string,
    options?: ApprovePayoutOptions,
  ) {
    const { transactionRef, disbursementMethod } =
      this.resolveDisbursementConfirmation(options);

    const updated = await this.prisma.$transaction(async (tx) => {
      const payout = await tx.payout.findUnique({
        where: { id: payoutId },
        include: { mentor: true },
      });

      if (!payout) {
        throw new NotFoundException(`Payout ${payoutId} not found`);
      }

      const processedAt = new Date();
      const updateResult = await tx.payout.updateMany({
        where: {
          id: payoutId,
          status: PayoutStatus.PENDING,
        },
        data: {
          status: PayoutStatus.PAID,
          transactionRef,
          processedAt,
        },
      });

      if (updateResult.count !== 1) {
        throw new ConflictException(
          `Cannot approve payout: current status is ${payout.status} or already processed`,
        );
      }

      await tx.adminAuditLog.create({
        data: {
          adminId,
          action: 'PAYOUT_APPROVED',
          targetId: payoutId,
          ipAddress,
          details: {
            amount: Number(payout.amount),
            currency: payout.currency,
            provider: payout.provider,
            accountNumber: payout.accountNumber,
            mentorId: payout.mentorId,
            mentorName: payout.mentor.fullName,
            disbursementRef: transactionRef,
            disbursementMethod,
            notes: options?.notes?.trim() || null,
          },
        },
      });

      await tx.notification.create({
        data: {
          userId: payout.mentor.userId,
          type: NotificationType.PAYOUT_PROCESSED,
          title: 'Payout Approved & Disbursed',
          message: `Your payout of ${Number(payout.amount).toLocaleString()} ${payout.currency} via ${payout.provider} has been processed (Ref: ${transactionRef}).`,
          data: {
            payoutId: payout.id,
            amount: Number(payout.amount),
            currency: payout.currency,
            provider: payout.provider,
            transactionRef,
            status: PayoutStatus.PAID,
          },
          isRead: false,
        },
      });

      return {
        id: payout.id,
        status: PayoutStatus.PAID,
        transactionRef,
        processedAt,
      };
    });

    return {
      message: 'Payout approved and disbursed successfully',
      data: updated,
    };
  }

  /**
   * Reject single payout with atomic conditional update & mentor notification
   */
  async rejectPayout(
    adminId: string,
    payoutId: string,
    reason: string,
    ipAddress?: string,
  ) {
    if (!reason?.trim()) {
      throw new BadRequestException('Rejection reason is required');
    }

    const trimmedReason = reason.trim();

    const updated = await this.prisma.$transaction(async (tx) => {
      const payout = await tx.payout.findUnique({
        where: { id: payoutId },
        include: { mentor: true },
      });

      if (!payout) {
        throw new NotFoundException(`Payout ${payoutId} not found`);
      }

      const processedAt = new Date();
      const updateResult = await tx.payout.updateMany({
        where: {
          id: payoutId,
          status: PayoutStatus.PENDING,
        },
        data: {
          status: PayoutStatus.REJECTED,
          rejectionReason: trimmedReason,
          processedAt,
        },
      });

      if (updateResult.count !== 1) {
        throw new ConflictException(
          `Cannot reject payout: current status is ${payout.status} or already processed`,
        );
      }

      await tx.adminAuditLog.create({
        data: {
          adminId,
          action: 'PAYOUT_REJECTED',
          targetId: payoutId,
          ipAddress,
          details: {
            reason: trimmedReason,
            amount: Number(payout.amount),
            currency: payout.currency,
          },
        },
      });

      await tx.notification.create({
        data: {
          userId: payout.mentor.userId,
          type: NotificationType.PAYOUT_PROCESSED,
          title: 'Payout Request Rejected',
          message: `Your payout request of ${Number(payout.amount).toLocaleString()} ${payout.currency} was rejected. Reason: ${trimmedReason}`,
          data: {
            payoutId: payout.id,
            amount: Number(payout.amount),
            currency: payout.currency,
            status: PayoutStatus.REJECTED,
            rejectionReason: trimmedReason,
          },
          isRead: false,
        },
      });

      return {
        id: payout.id,
        status: PayoutStatus.REJECTED,
        rejectionReason: trimmedReason,
      };
    });

    return {
      message: 'Payout rejected',
      data: updated,
    };
  }

  /**
   * Batch approve multiple pending payouts atomically inside a transaction
   */
  async batchApprove(
    adminId: string,
    payoutIds: string[],
    ipAddress?: string,
    options?: ApprovePayoutOptions,
  ) {
    if (!payoutIds || payoutIds.length === 0) {
      throw new BadRequestException('No payout IDs provided');
    }

    const baseConfirmation = this.resolveDisbursementConfirmation(options);
    const uniqueIds = Array.from(new Set(payoutIds));

    const approvedPayouts = await this.prisma.$transaction(async (tx) => {
      const pendingPayouts = await tx.payout.findMany({
        where: {
          id: { in: uniqueIds },
          status: PayoutStatus.PENDING,
        },
        include: { mentor: true },
      });

      if (pendingPayouts.length === 0) {
        throw new BadRequestException('No pending payouts found for approval');
      }

      const processedAt = new Date();
      const succeeded: Array<{
        id: string;
        amount: bigint;
        currency: string;
        provider: string;
        mentorUserId: string;
        transactionRef: string;
      }> = [];

      for (let i = 0; i < pendingPayouts.length; i++) {
        const p = pendingPayouts[i];
        const perPayoutRef =
          baseConfirmation.disbursementMethod === 'PROVIDER_DISBURSEMENT'
            ? pendingPayouts.length === 1
              ? baseConfirmation.transactionRef
              : `${baseConfirmation.transactionRef}-${i + 1}`
            : `MANUAL-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

        const res = await tx.payout.updateMany({
          where: {
            id: p.id,
            status: PayoutStatus.PENDING,
          },
          data: {
            status: PayoutStatus.PAID,
            transactionRef: perPayoutRef,
            processedAt,
          },
        });

        if (res.count === 1) {
          succeeded.push({
            id: p.id,
            amount: p.amount,
            currency: p.currency,
            provider: p.provider,
            mentorUserId: p.mentor.userId,
            transactionRef: perPayoutRef,
          });
        }
      }

      if (succeeded.length === 0) {
        throw new ConflictException(
          'All selected payouts were already processed by another request',
        );
      }

      await tx.notification.createMany({
        data: succeeded.map((item) => ({
          userId: item.mentorUserId,
          type: NotificationType.PAYOUT_PROCESSED,
          title: 'Payout Approved & Disbursed',
          message: `Your payout of ${Number(item.amount).toLocaleString()} ${item.currency} via ${item.provider} has been processed (Ref: ${item.transactionRef}).`,
          data: {
            payoutId: item.id,
            amount: Number(item.amount),
            currency: item.currency,
            provider: item.provider,
            transactionRef: item.transactionRef,
            status: PayoutStatus.PAID,
          },
          isRead: false,
        })),
      });

      await tx.adminAuditLog.create({
        data: {
          adminId,
          action: 'PAYOUT_BATCH_APPROVED',
          targetId: adminId,
          ipAddress,
          details: {
            count: succeeded.length,
            payoutIds: succeeded.map((r) => r.id),
            totalAmount: succeeded.reduce(
              (acc, r) => acc + Number(r.amount),
              0,
            ),
            disbursementMethod: baseConfirmation.disbursementMethod,
            notes: options?.notes?.trim() || null,
          },
        },
      });

      return succeeded;
    });

    return {
      message: `Successfully released ${approvedPayouts.length} payouts`,
      approvedCount: approvedPayouts.length,
    };
  }
}
