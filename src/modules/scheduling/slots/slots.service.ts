import {
  Injectable,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { BookingStatus } from '@prisma/client';

type Slot = {
  slotUtc: string;
  displayTime: string;
};

type AvailabilityEntry = {
  day: string;
  startTime: string;
  endTime: string;
};

type AvailabilityFormatA = Record<
  string,
  Array<{ start: string; end: string }>
>;
type AvailabilityFormatB = {
  timezone?: string;
  slots?: AvailabilityEntry[];
};

const DAY_ALIASES: Record<string, string> = {
  monday: 'monday',
  mon: 'monday',
  tuesday: 'tuesday',
  tue: 'tuesday',
  wednesday: 'wednesday',
  wed: 'wednesday',
  thursday: 'thursday',
  thu: 'thursday',
  friday: 'friday',
  fri: 'friday',
  saturday: 'saturday',
  sat: 'saturday',
  sunday: 'sunday',
  sun: 'sunday',
};

function assertValidTimezone(timezone: string): void {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
  } catch {
    throw new BadRequestException(`Invalid IANA timezone: ${timezone}`);
  }
}

function getZonedDateParts(date: Date, timezone: string) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    weekday: 'long',
  });
  const parts = formatter.formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour: Number(get('hour')) % 24,
    minute: Number(get('minute')),
    second: Number(get('second')),
    weekday: get('weekday').toLowerCase(),
  };
}

/**
 * Converts a local wall-clock (year, month, day, hour, minute) in an IANA timezone
 * into its exact UTC Date, accurately handling DST transitions.
 */
function zonedDateTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timezone: string,
): Date {
  const targetUtcMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guessMs = targetUtcMs;

  for (let i = 0; i < 3; i++) {
    const p = getZonedDateParts(new Date(guessMs), timezone);
    const renderedAsUtcMs = Date.UTC(
      p.year,
      p.month - 1,
      p.day,
      p.hour,
      p.minute,
      p.second,
      0,
    );
    const diffMs = targetUtcMs - renderedAsUtcMs;
    if (diffMs === 0) break;
    guessMs += diffMs;
  }

  return new Date(guessMs);
}

@Injectable()
export class SlotsService {
  constructor(private readonly prisma: PrismaService) {}

  async generateSlots(
    mentorId: string,
    from: string,
    to: string,
    timezone: string,
  ) {
    const isUuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        mentorId,
      );
    const mentor = await this.prisma.mentorProfile.findFirst({
      where: {
        OR: isUuid
          ? [{ id: mentorId }, { userId: mentorId }]
          : [{ slug: mentorId }],
      },
      select: {
        id: true,
        userId: true,
        availability: true,
        onboardingStatus: true,
        isVerified: true,
        user: { select: { isActive: true } },
      },
    });

    if (!mentor) {
      throw new NotFoundException('Mentor not found');
    }

    if (
      !mentor.isVerified ||
      mentor.onboardingStatus !== 'COMPLETE' ||
      !mentor.user?.isActive
    ) {
      throw new BadRequestException('Mentor is not available for booking');
    }

    const rawAvailability =
      (mentor.availability as
        AvailabilityFormatB | AvailabilityFormatA | null) ?? null;
    if (!rawAvailability || typeof rawAvailability !== 'object') {
      return { data: [] };
    }

    const normalized = this.normalizeAvailability(rawAvailability);
    if (normalized.length === 0) {
      return { data: [] };
    }

    assertValidTimezone(timezone);
    const rawTz = (rawAvailability as AvailabilityFormatB).timezone;
    const mentorTimezone =
      typeof rawTz === 'string' && rawTz.trim().length > 0
        ? rawTz.trim()
        : 'UTC';
    assertValidTimezone(mentorTimezone);

    const fromDate = new Date(from);
    const toDate = new Date(to);
    if (
      isNaN(fromDate.getTime()) ||
      isNaN(toDate.getTime()) ||
      toDate < fromDate
    ) {
      throw new BadRequestException('Invalid date range');
    }
    // Include full final day
    toDate.setUTCHours(23, 59, 59, 999);

    const maxWindowMs = 62 * 24 * 60 * 60 * 1000;
    if (toDate.getTime() - fromDate.getTime() > maxWindowMs) {
      throw new BadRequestException('Date range cannot exceed 60 days');
    }

    const durationMs = 60 * 60 * 1000;
    const slots: Slot[] = [];
    const seenUtc = new Set<string>();
    const earliestBookable = new Date(Date.now() + 2 * 60 * 60 * 1000); // 2 hours minimum advance notice

    // Iterate calendar dates in mentorTimezone from start local date through end local date
    const startParts = getZonedDateParts(fromDate, mentorTimezone);
    const endParts = getZonedDateParts(toDate, mentorTimezone);
    const cursor = new Date(
      Date.UTC(startParts.year, startParts.month - 1, startParts.day),
    );
    const endCursor = new Date(
      Date.UTC(endParts.year, endParts.month - 1, endParts.day),
    );

    while (cursor <= endCursor) {
      const year = cursor.getUTCFullYear();
      const month = cursor.getUTCMonth() + 1;
      const day = cursor.getUTCDate();

      // Use noon in mentorTimezone to determine exact weekday without midnight DST ambiguity
      const noonInMentorTz = zonedDateTimeToUtc(
        year,
        month,
        day,
        12,
        0,
        mentorTimezone,
      );
      const dayName = getZonedDateParts(noonInMentorTz, mentorTimezone).weekday;
      const normalizedDay = DAY_ALIASES[dayName] ?? dayName;
      const matchingDaySlots = normalized.filter(
        (s) => s.day === normalizedDay,
      );

      for (const daySlot of matchingDaySlots) {
        const [startHour, startMinute] = daySlot.startTime
          .split(':')
          .map(Number);
        const [endHour, endMinute] = daySlot.endTime.split(':').map(Number);
        if (
          Number.isNaN(startHour) ||
          Number.isNaN(startMinute) ||
          Number.isNaN(endHour) ||
          Number.isNaN(endMinute)
        ) {
          continue;
        }

        const slotStart = zonedDateTimeToUtc(
          year,
          month,
          day,
          startHour,
          startMinute,
          mentorTimezone,
        );
        const slotEnd = zonedDateTimeToUtc(
          year,
          month,
          day,
          endHour,
          endMinute,
          mentorTimezone,
        );

        if (slotStart < slotEnd) {
          let currentSlotMs = slotStart.getTime();
          if (currentSlotMs < fromDate.getTime()) {
            const diff = fromDate.getTime() - currentSlotMs;
            const remainder = diff % durationMs;
            currentSlotMs +=
              diff + (remainder === 0 ? 0 : durationMs - remainder);
          }

          while (
            currentSlotMs + durationMs <= slotEnd.getTime() &&
            currentSlotMs <= toDate.getTime()
          ) {
            if (currentSlotMs >= earliestBookable.getTime()) {
              const dt = new Date(currentSlotMs);
              const iso = dt.toISOString();
              if (!seenUtc.has(iso)) {
                seenUtc.add(iso);
                const displayTime = dt.toLocaleString('en-US', {
                  timeZone: timezone,
                  month: 'short',
                  day: 'numeric',
                  hour: 'numeric',
                  minute: '2-digit',
                });

                slots.push({
                  slotUtc: iso,
                  displayTime,
                });
              }
            }

            currentSlotMs += durationMs;
          }
        }
      }

      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }

    if (slots.length > 0) {
      const queryStart = new Date(fromDate.getTime() - 24 * 60 * 60 * 1000);
      const queryEnd = new Date(toDate.getTime() + 24 * 60 * 60 * 1000);

      const existingBookings = await this.prisma.booking.findMany({
        where: {
          OR: [{ mentorId: mentor.id }, { mentorId: mentor.userId }],
          status: { notIn: [BookingStatus.CANCELLED] },
          scheduledAt: { gte: queryStart, lte: queryEnd },
        },
        select: { scheduledAt: true, durationMinutes: true },
      });

      const blackouts = await this.prisma.blackoutDate.findMany({
        where: {
          mentorProfileId: mentor.id,
          date: {
            gte: queryStart,
            lte: queryEnd,
          },
        },
        select: { date: true },
      });

      const blackoutSet = new Set(
        blackouts.map((b) => {
          const d = new Date(b.date);
          return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
        }),
      );

      const filtered = slots.filter((s) => {
        const dt = new Date(s.slotUtc);
        const slotStartMs = dt.getTime();
        const slotEndMs = slotStartMs + durationMs;

        const hasOverlap = existingBookings.some((b) => {
          const bStart = b.scheduledAt.getTime();
          const bEnd = bStart + (b.durationMinutes || 60) * 60 * 1000;
          return bStart < slotEndMs && bEnd > slotStartMs;
        });
        if (hasOverlap) {
          return false;
        }

        const mentorLocalDateParts = new Intl.DateTimeFormat('en-CA', {
          timeZone: mentorTimezone,
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        }).format(dt);
        const utcDateKey = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
        if (
          blackoutSet.has(mentorLocalDateParts) ||
          blackoutSet.has(utcDateKey)
        ) {
          return false;
        }
        return true;
      });

      return { data: filtered };
    }

    return { data: slots };
  }

  private normalizeAvailability(
    raw: Record<string, unknown>,
  ): AvailabilityEntry[] {
    const entries: AvailabilityEntry[] = [];

    const formatA = raw as AvailabilityFormatA;
    const formatB = raw as AvailabilityFormatB;

    if ('slots' in raw && Array.isArray(formatB.slots)) {
      for (const entry of formatB.slots) {
        if (
          entry &&
          typeof entry === 'object' &&
          'day' in entry &&
          'startTime' in entry &&
          'endTime' in entry
        ) {
          const day =
            DAY_ALIASES[String(entry.day).toLowerCase()] ??
            String(entry.day).toLowerCase();
          entries.push({
            day,
            startTime: String(entry.startTime),
            endTime: String(entry.endTime),
          });
        }
      }
      return entries;
    }

    const dayKeys = [
      'monday',
      'tuesday',
      'wednesday',
      'thursday',
      'friday',
      'saturday',
      'sunday',
    ];
    for (const dayKey of dayKeys) {
      const value = formatA[dayKey];
      if (Array.isArray(value)) {
        for (const window of value) {
          if (
            window &&
            typeof window === 'object' &&
            'start' in window &&
            'end' in window
          ) {
            entries.push({
              day: dayKey,
              startTime: String(window.start),
              endTime: String(window.end),
            });
          }
        }
      }
    }

    return entries;
  }
}
