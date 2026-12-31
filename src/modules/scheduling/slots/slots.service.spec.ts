import { BadRequestException } from '@nestjs/common';
import { SlotsService } from './slots.service';
import { PrismaService } from '../../../common/prisma/prisma.service';

describe('SlotsService timezone & DST handling', () => {
  function createService(
    mentor: any,
    bookings: any[] = [],
    blackouts: any[] = [],
  ) {
    const prisma = {
      mentorProfile: { findFirst: jest.fn().mockResolvedValue(mentor) },
      booking: { findMany: jest.fn().mockResolvedValue(bookings) },
      blackoutDate: { findMany: jest.fn().mockResolvedValue(blackouts) },
    } as unknown as PrismaService;
    return new SlotsService(prisma);
  }

  it('rejects inactive/suspended mentors', async () => {
    const service = createService({
      id: 'm1',
      userId: 'u1',
      onboardingStatus: 'COMPLETE',
      isVerified: true,
      user: { isActive: false },
      availability: { timezone: 'UTC', slots: [] },
    });

    await expect(
      service.generateSlots('m1', '2027-06-01', '2027-06-03', 'UTC'),
    ).rejects.toThrow(BadRequestException);
  });

  it('generates exact UTC slots for negative UTC offset (America/New_York) without shifting weekdays', async () => {
    // 2027-06-14 is a Monday in America/New_York (EDT = UTC-4).
    // 09:00-10:00 America/New_York = 13:00:00.000Z
    const service = createService({
      id: 'm1',
      userId: 'u1',
      onboardingStatus: 'COMPLETE',
      isVerified: true,
      user: { isActive: true },
      availability: {
        timezone: 'America/New_York',
        slots: [{ day: 'monday', startTime: '09:00', endTime: '10:00' }],
      },
    });

    const result = await service.generateSlots(
      'm1',
      '2027-06-14',
      '2027-06-14',
      'America/New_York',
    );

    const slots = result.data ?? [];
    expect(slots).toHaveLength(1);
    expect(slots[0].slotUtc).toBe('2027-06-14T13:00:00.000Z');
  });
});
