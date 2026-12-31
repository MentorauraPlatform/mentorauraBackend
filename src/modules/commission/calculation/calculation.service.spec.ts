import { CalculationService } from './calculation.service';
import { RulesService } from '../rules/rules.service';

describe('CalculationService', () => {
  it('rounds commission split half-up accurately using BigInt math', async () => {
    const rulesService = {
      getEffectiveRate: jest
        .fn()
        .mockResolvedValue({ rate: 15, source: 'global' }),
    } as unknown as RulesService;

    const service = new CalculationService(rulesService);

    // 15% of 1000 = 150
    const exact = await service.calculateSplit(BigInt(1000), undefined, 'XAF');
    expect(exact.platformFee).toBe(BigInt(150));
    expect(exact.netMentorAmount).toBe(BigInt(850));

    // 15% of 1005 = 150.75 -> rounds half-up to 151 (not truncated to 150)
    const roundedUp = await service.calculateSplit(
      BigInt(1005),
      undefined,
      'XAF',
    );
    expect(roundedUp.platformFee).toBe(BigInt(151));
    expect(roundedUp.netMentorAmount).toBe(BigInt(854));

    // 15% of 1002 = 150.30 -> rounds to 150
    const roundedDown = await service.calculateSplit(
      BigInt(1002),
      undefined,
      'XAF',
    );
    expect(roundedDown.platformFee).toBe(BigInt(150));
    expect(roundedDown.netMentorAmount).toBe(BigInt(852));
  });
});
