import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';

export interface CommissionRule {
  rate: number; // percentage (e.g. 15 for 15%)
  source: 'PLATFORM_DEFAULT' | 'CATEGORY_OVERRIDE' | 'MENTOR_CUSTOM';
}

export const COMMISSION_SETTING_KEYS = [
  'global_commission_rate',
  'platform_commission_percent',
  'commission_percentage',
] as const;

@Injectable()
export class RulesService {
  private readonly logger = new Logger(RulesService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Get effective commission rate for a transaction.
   * Lookup order: global_commission_rate -> platform_commission_percent -> commission_percentage -> 15%
   */
  async getEffectiveRate(_mentorProfileId?: string): Promise<CommissionRule> {
    const settings = await this.prisma.platformSetting.findMany({
      where: {
        key: { in: [...COMMISSION_SETTING_KEYS] },
      },
    });

    const byKey = new Map(settings.map((s) => [s.key, s.value]));

    for (const key of COMMISSION_SETTING_KEYS) {
      const value = byKey.get(key);
      if (value !== undefined) {
        const parsed = parseFloat(value);
        if (!isNaN(parsed) && parsed >= 0 && parsed <= 100) {
          return { rate: parsed, source: 'PLATFORM_DEFAULT' };
        }
      }
    }

    // Default 15% platform commission
    return { rate: 15, source: 'PLATFORM_DEFAULT' };
  }
}
