import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { Prisma } from '@prisma/client';
import { UpdateAvailabilityDto } from './dto/update-availability.dto';

const VALID_WEEKDAYS = new Set([
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
]);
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
const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const MAX_PAYLOAD_BYTES = 16 * 1024;

function parseMinutes(hhmm: string): number {
  if (!TIME_RE.test(hhmm)) {
    throw new BadRequestException(
      `Invalid time format "${hhmm}". Expected HH:MM in 24-hour format.`,
    );
  }
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

@Injectable()
export class AvailabilityService {
  constructor(private readonly prisma: PrismaService) {}

  async getAvailability(userId: string) {
    const mentor = await this.prisma.mentorProfile.findUnique({
      where: { userId },
      select: { id: true, availability: true },
    });

    if (!mentor) {
      throw new NotFoundException('Mentor profile not found');
    }

    return { data: mentor.availability ?? {} };
  }

  private validateAndSanitize(
    dto: UpdateAvailabilityDto,
  ): Record<string, unknown> {
    if (!dto || typeof dto !== 'object') {
      throw new BadRequestException('Availability payload must be an object');
    }

    const serialized = JSON.stringify(dto);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_PAYLOAD_BYTES) {
      throw new BadRequestException(
        'Availability payload exceeds maximum allowed size',
      );
    }

    const sanitized: Record<string, unknown> = {};

    if (dto.timezone !== undefined) {
      const tz = dto.timezone.trim();
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz });
      } catch {
        throw new BadRequestException(`Invalid IANA timezone: ${tz}`);
      }
      sanitized.timezone = tz;
    }

    if (dto.slots !== undefined) {
      if (!Array.isArray(dto.slots) || dto.slots.length > 70) {
        throw new BadRequestException(
          'slots must be an array of at most 70 entries',
        );
      }
      sanitized.slots = dto.slots.map((entry) => {
        const canonicalDay = DAY_ALIASES[String(entry.day).toLowerCase()];
        if (!canonicalDay) {
          throw new BadRequestException(`Invalid weekday: ${entry.day}`);
        }
        const startMin = parseMinutes(entry.startTime);
        const endMin = parseMinutes(entry.endTime);
        if (endMin <= startMin) {
          throw new BadRequestException(
            `endTime (${entry.endTime}) must be after startTime (${entry.startTime}) for ${canonicalDay}`,
          );
        }
        return {
          day: canonicalDay,
          startTime: entry.startTime,
          endTime: entry.endTime,
        };
      });
    }

    for (const dayKey of VALID_WEEKDAYS) {
      const windows = (dto as Record<string, unknown>)[dayKey];
      if (windows !== undefined) {
        if (!Array.isArray(windows) || windows.length > 12) {
          throw new BadRequestException(
            `Availability for ${dayKey} must be an array of at most 12 time windows`,
          );
        }
        sanitized[dayKey] = windows.map((w: { start: string; end: string }) => {
          const startMin = parseMinutes(w.start);
          const endMin = parseMinutes(w.end);
          if (endMin <= startMin) {
            throw new BadRequestException(
              `end (${w.end}) must be after start (${w.start}) for ${dayKey}`,
            );
          }
          return { start: w.start, end: w.end };
        });
      }
    }

    return sanitized;
  }

  async updateAvailability(
    userId: string,
    availability: UpdateAvailabilityDto,
  ) {
    const sanitized = this.validateAndSanitize(availability);

    const mentor = await this.prisma.mentorProfile.findUnique({
      where: { userId },
    });

    if (!mentor) {
      throw new NotFoundException('Mentor profile not found');
    }

    const updated = await this.prisma.mentorProfile.update({
      where: { id: mentor.id },
      data: { availability: sanitized as Prisma.InputJsonValue },
      select: { id: true, availability: true },
    });

    return { data: updated.availability };
  }
}
