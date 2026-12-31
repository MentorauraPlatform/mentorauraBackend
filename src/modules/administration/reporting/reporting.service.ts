import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { COMMISSION_SETTING_KEYS } from '../../commission/rules/rules.service';

export interface CurrencySummaryEntry {
  currency: string;
  gmv: number;
  platformCommission: number;
  mentorVolume: number;
  refundedVolume: number;
  countsByStatus: Record<string, number>;
}

export interface FinancialSummaryDto {
  currency: string;
  // Primary frontend contract fields
  gmv: number;
  platformCommission: number;
  mentorVolume: number;
  totalTransactions: number;
  successfulTransactions: number;
  breakdown: {
    byProvider: Record<string, { count: number; volume: number }>;
    byStatus: Record<string, number>;
    byCurrency: Record<string, CurrencySummaryEntry>;
  };
  monthlyTrends: {
    month: string;
    gmv: number;
    commission: number;
    transactions: number;
  }[];
  // Backward compatible fields
  totalGmv: number;
  platformCommissionPercent: number;
  totalPlatformRevenue: number;
  netMentorEarnings: number;
  totalTransactionsCount: number;
  successfulTransactionsCount: number;
  pendingTransactionsCount: number;
  failedTransactionsCount: number;
  refundedTransactionsCount: number;
  providerBreakdown: {
    provider: string;
    count: number;
    amount: number;
  }[];
  monthlyTrend: {
    month: string;
    gmv: number;
    platformRevenue: number;
    count: number;
  }[];
}

interface MonthlyTrendRow {
  month: string;
  gmv: bigint;
  commission_sum: bigint | null;
  legacy_gmv: bigint | null;
  tx_count: bigint;
}

@Injectable()
export class ReportingService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Get Platform Commission Rate using standardized setting key precedence
   */
  async getCommissionRate(): Promise<number> {
    const settings = await this.prisma.platformSetting.findMany({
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
   * Aggregate platform revenue and transaction metrics using DB groupBy & aggregate queries
   */
  async getFinancialSummary(): Promise<FinancialSummaryDto> {
    const commissionPercent = await this.getCommissionRate();
    const rateBasisPoints = BigInt(Math.round(commissionPercent * 100));

    const sixMonthsAgo = new Date();
    sixMonthsAgo.setUTCDate(1);
    sixMonthsAgo.setUTCHours(0, 0, 0, 0);
    sixMonthsAgo.setUTCMonth(sixMonthsAgo.getUTCMonth() - 5);

    const [
      statusCurrencyGroups,
      legacySuccessByCurrency,
      providerGroups,
      monthlyRows,
    ] = await Promise.all([
      // 1. Group all payments by status and currency
      this.prisma.payment.groupBy({
        by: ['status', 'currency'],
        _count: { _all: true },
        _sum: { amount: true, commissionAmount: true },
      }),
      // 2. Sum legacy SUCCESS payments that have no snapshotted commissionAmount
      this.prisma.payment.groupBy({
        by: ['currency'],
        where: {
          status: 'SUCCESS',
          commissionAmount: null,
        },
        _sum: { amount: true },
      }),
      // 3. Provider breakdown for SUCCESS payments
      this.prisma.payment.groupBy({
        by: ['provider', 'currency'],
        where: { status: 'SUCCESS' },
        _count: { _all: true },
        _sum: { amount: true },
      }),
      // 4. Monthly trend (last 6 months, DB-side aggregation)
      this.prisma.$queryRaw<MonthlyTrendRow[]>`
        SELECT
          TO_CHAR(DATE_TRUNC('month', created_at AT TIME ZONE 'UTC'), 'YYYY-MM') AS month,
          COALESCE(SUM(amount), 0)::bigint AS gmv,
          COALESCE(SUM(commission_amount), 0)::bigint AS commission_sum,
          COALESCE(SUM(CASE WHEN commission_amount IS NULL THEN amount ELSE 0 END), 0)::bigint AS legacy_gmv,
          COUNT(*)::bigint AS tx_count
        FROM payments
        WHERE status = 'SUCCESS' AND created_at >= ${sixMonthsAgo}
        GROUP BY DATE_TRUNC('month', created_at AT TIME ZONE 'UTC')
        ORDER BY DATE_TRUNC('month', created_at AT TIME ZONE 'UTC') ASC
      `,
    ]);

    const legacyAmountByCurrency = new Map<string, bigint>();
    for (const row of legacySuccessByCurrency) {
      const curr = (row.currency || 'XAF').toUpperCase();
      legacyAmountByCurrency.set(
        curr,
        (legacyAmountByCurrency.get(curr) ?? BigInt(0)) +
          (row._sum.amount ?? BigInt(0)),
      );
    }

    let totalTransactions = 0;
    let successfulCount = 0;
    let pendingCount = 0;
    let processingCount = 0;
    let failedCount = 0;
    let refundedCount = 0;

    const byCurrencyMap = new Map<
      string,
      {
        gmv: bigint;
        snapshottedCommission: bigint;
        refundedVolume: bigint;
        countsByStatus: Record<string, number>;
      }
    >();

    for (const row of statusCurrencyGroups) {
      const curr = (row.currency || 'XAF').toUpperCase();
      const status = (row.status || 'UNKNOWN').toUpperCase();
      const count = row._count._all;
      const amt = row._sum.amount ?? BigInt(0);
      const commSum = row._sum.commissionAmount ?? BigInt(0);

      totalTransactions += count;

      let entry = byCurrencyMap.get(curr);
      if (!entry) {
        entry = {
          gmv: BigInt(0),
          snapshottedCommission: BigInt(0),
          refundedVolume: BigInt(0),
          countsByStatus: {},
        };
        byCurrencyMap.set(curr, entry);
      }

      entry.countsByStatus[status] =
        (entry.countsByStatus[status] || 0) + count;

      if (status === 'SUCCESS') {
        successfulCount += count;
        entry.gmv += amt;
        entry.snapshottedCommission += commSum;
      } else if (status === 'PENDING') {
        pendingCount += count;
      } else if (status === 'PROCESSING') {
        processingCount += count;
      } else if (status === 'REFUNDED') {
        refundedCount += count;
        entry.refundedVolume += amt;
      } else if (status === 'FAILED') {
        failedCount += count;
      } else {
        failedCount += count;
      }
    }

    const byCurrency: Record<string, CurrencySummaryEntry> = {};
    for (const [curr, entry] of byCurrencyMap.entries()) {
      const legacyGmv = legacyAmountByCurrency.get(curr) ?? BigInt(0);
      const legacyCommission =
        (legacyGmv * rateBasisPoints + BigInt(5000)) / BigInt(10000);
      const totalCommission = entry.snapshottedCommission + legacyCommission;
      const mentorVol =
        entry.gmv > totalCommission ? entry.gmv - totalCommission : BigInt(0);

      byCurrency[curr] = {
        currency: curr,
        gmv: Number(entry.gmv),
        platformCommission: Number(totalCommission),
        mentorVolume: Number(mentorVol),
        refundedVolume: Number(entry.refundedVolume),
        countsByStatus: entry.countsByStatus,
      };
    }

    // Primary currency summary (defaults to XAF, or first present currency if no XAF rows)
    const primaryCurrency = byCurrency['XAF']
      ? 'XAF'
      : Object.keys(byCurrency)[0] || 'XAF';
    const primarySummary = byCurrency[primaryCurrency] || {
      currency: 'XAF',
      gmv: 0,
      platformCommission: 0,
      mentorVolume: 0,
      refundedVolume: 0,
      countsByStatus: {},
    };

    const providerMap = new Map<string, { count: number; amount: number }>();
    for (const row of providerGroups) {
      const prov = row.provider || 'OTHER';
      const existing = providerMap.get(prov) || { count: 0, amount: 0 };
      existing.count += row._count._all;
      existing.amount += Number(row._sum.amount ?? BigInt(0));
      providerMap.set(prov, existing);
    }

    const providerBreakdown = Array.from(providerMap.entries()).map(
      ([provider, data]) => ({
        provider,
        count: data.count,
        amount: data.amount,
      }),
    );

    const byProviderRecord: Record<string, { count: number; volume: number }> =
      {};
    for (const [provider, data] of providerMap.entries()) {
      byProviderRecord[provider] = { count: data.count, volume: data.amount };
    }

    const monthlyTrend = monthlyRows.slice(-6).map((row) => {
      const gmvBig = BigInt(row.gmv ?? 0);
      const snapComm = BigInt(row.commission_sum ?? 0);
      const legacyGmv = BigInt(row.legacy_gmv ?? 0);
      const legacyComm =
        (legacyGmv * rateBasisPoints + BigInt(5000)) / BigInt(10000);
      const totalComm = Number(snapComm + legacyComm);
      return {
        month: row.month,
        gmv: Number(gmvBig),
        platformRevenue: totalComm,
        count: Number(row.tx_count ?? 0),
      };
    });

    const monthlyTrends = monthlyTrend.map((t) => ({
      month: t.month,
      gmv: t.gmv,
      commission: t.platformRevenue,
      transactions: t.count,
    }));

    return {
      currency: primaryCurrency,
      // Frontend matching keys
      gmv: primarySummary.gmv,
      platformCommission: primarySummary.platformCommission,
      mentorVolume: primarySummary.mentorVolume,
      totalTransactions,
      successfulTransactions: successfulCount,
      breakdown: {
        byProvider: byProviderRecord,
        byStatus: {
          SUCCESS: successfulCount,
          PENDING: pendingCount,
          PROCESSING: processingCount,
          FAILED: failedCount,
          REFUNDED: refundedCount,
        },
        byCurrency,
      },
      monthlyTrends,

      // Backward-compatible fields
      totalGmv: primarySummary.gmv,
      platformCommissionPercent: commissionPercent,
      totalPlatformRevenue: primarySummary.platformCommission,
      netMentorEarnings: primarySummary.mentorVolume,
      totalTransactionsCount: totalTransactions,
      successfulTransactionsCount: successfulCount,
      pendingTransactionsCount: pendingCount + processingCount,
      failedTransactionsCount: failedCount,
      refundedTransactionsCount: refundedCount,
      providerBreakdown,
      monthlyTrend,
    };
  }

  /**
   * Paginated transaction history for financial audit
   */
  async getTransactions(query: {
    page?: number;
    limit?: number;
    status?: string;
    provider?: string;
  }) {
    const page = Math.max(1, Number(query.page || 1));
    const limit = Math.min(100, Math.max(1, Number(query.limit || 20)));
    const skip = (page - 1) * limit;

    const commissionPercent = await this.getCommissionRate();
    const defaultBps = BigInt(Math.round(commissionPercent * 100));

    const where: any = {};
    if (query.status) {
      const statusUpper = query.status.toUpperCase();
      if (statusUpper === 'COMPLETED') {
        where.status = 'SUCCESS';
      } else {
        where.status = statusUpper;
      }
    }
    if (query.provider) {
      where.provider = query.provider.toUpperCase();
    }

    const [total, payments] = await Promise.all([
      this.prisma.payment.count({ where }),
      this.prisma.payment.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          user: {
            select: {
              id: true,
              email: true,
              menteeProfile: { select: { fullName: true } },
            },
          },
          mentorship: {
            include: {
              mentor: {
                select: {
                  id: true,
                  fullName: true,
                  user: { select: { email: true } },
                },
              },
              plan: { select: { title: true } },
            },
          },
        },
      }),
    ]);

    const data = payments.map((p) => {
      const amount = Number(p.amount);
      let platformFeeBig: bigint;
      if (p.commissionAmount !== null && p.commissionAmount !== undefined) {
        platformFeeBig = p.commissionAmount;
      } else {
        const bps =
          p.commissionRate !== null && p.commissionRate !== undefined
            ? BigInt(Math.round(p.commissionRate * 100))
            : defaultBps;
        platformFeeBig = (p.amount * bps + BigInt(5000)) / BigInt(10000);
      }
      const platformFee = Number(platformFeeBig);
      const mentorEarnings = Math.max(0, amount - platformFee);
      const menteeName =
        p.user.menteeProfile?.fullName || p.user.email.split('@')[0];
      const mentorName = p.mentorship?.mentor?.fullName || 'General Mentor';
      const planTitle = p.mentorship?.plan?.title || 'Mentorship Plan';

      return {
        id: p.id,
        amount,
        currency: p.currency,
        provider: p.provider,
        status: p.status,
        providerReference: p.providerReference,
        providerTxId: p.providerReference || p.id,
        commissionRate: p.commissionRate ?? commissionPercent,
        platformFee,
        mentorEarnings,
        createdAt: p.createdAt,
        mentee: {
          id: p.user.id,
          email: p.user.email,
          name: menteeName,
        },
        user: {
          id: p.user.id,
          email: p.user.email,
          name: menteeName,
        },
        mentor: p.mentorship?.mentor
          ? {
              id: p.mentorship.mentor.id,
              name: mentorName,
              fullName: mentorName,
              email: p.mentorship.mentor.user.email,
            }
          : null,
        mentorship: {
          id: p.mentorship?.id || '',
          mentorName,
          planTitle,
        },
        planTitle,
      };
    });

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
}
