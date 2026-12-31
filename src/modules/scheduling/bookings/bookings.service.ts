import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Cron, CronExpression } from '@nestjs/schedule';
import { randomBytes } from 'crypto';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { Prisma, BookingStatus, NotificationType } from '@prisma/client';
import {
  CreateBookingDto,
  CancelBookingDto,
  NoShowBookingDto,
  RescheduleBookingDto,
  UpdateSessionNotesDto,
} from './dto/booking.dto';
import { CalendarService } from '../calendar/calendar.service';

const MAX_BOOKING_HORIZON_DAYS = 60;
const MIN_ADVANCE_NOTICE_MS = 2 * 60 * 60 * 1000;

@Injectable()
export class BookingsService {
  private readonly logger = new Logger(BookingsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly eventEmitter: EventEmitter2,
    private readonly calendarService: CalendarService,
  ) {}

  private readonly safeMentorshipInclude = {
    plan: true,
    mentor: true,
    mentee: {
      select: {
        id: true,
        email: true,
        role: true,
        isMentor: true,
        menteeProfile: { select: { fullName: true, avatarUrl: true } },
      },
    },
  };

  private validateBookingTiming(scheduledAt: Date): void {
    if (isNaN(scheduledAt.getTime())) {
      throw new BadRequestException('Invalid scheduledAt datetime');
    }

    const nowMs = Date.now();
    if (scheduledAt.getTime() < nowMs + MIN_ADVANCE_NOTICE_MS) {
      throw new BadRequestException(
        'Bookings must be scheduled at least 2 hours in advance to give mentors sufficient preparation time.',
      );
    }

    const maxHorizonMs = MAX_BOOKING_HORIZON_DAYS * 24 * 60 * 60 * 1000;
    if (scheduledAt.getTime() > nowMs + maxHorizonMs) {
      throw new BadRequestException(
        `Bookings cannot be scheduled more than ${MAX_BOOKING_HORIZON_DAYS} days in advance.`,
      );
    }
  }

  private async validateAgainstMentorSchedule(
    mentorId: string,
    rawAvail: Record<string, any> | null,
    scheduledAt: Date,
    durationMinutes: number,
  ): Promise<void> {
    const mentorTimezone =
      (rawAvail &&
        typeof rawAvail.timezone === 'string' &&
        rawAvail.timezone.trim()) ||
      'UTC';

    let mentorLocalDateStr = scheduledAt.toISOString().split('T')[0];
    try {
      mentorLocalDateStr = new Intl.DateTimeFormat('en-CA', {
        timeZone: mentorTimezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(scheduledAt);
    } catch {
      // Fallback to UTC date string
    }

    const utcDateOnly = new Date(scheduledAt.toISOString().split('T')[0]);
    const localDateOnly = new Date(mentorLocalDateStr);
    const isBlackedOut = await this.prisma.blackoutDate.findFirst({
      where: {
        mentorProfileId: mentorId,
        date: { in: [utcDateOnly, localDateOnly] },
      },
    });

    if (isBlackedOut) {
      throw new BadRequestException(
        `The mentor has declared this day as unavailable: ${isBlackedOut.reason || 'Blackout date'}`,
      );
    }

    if (rawAvail && typeof rawAvail === 'object') {
      const normalizedWindows: Array<{
        day: string;
        startTime: string;
        endTime: string;
      }> = [];
      const dayAliases: Record<string, string> = {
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

      if (Array.isArray(rawAvail.slots)) {
        for (const s of rawAvail.slots) {
          if (s && s.day && s.startTime && s.endTime) {
            const dKey =
              dayAliases[String(s.day).toLowerCase()] ??
              String(s.day).toLowerCase();
            normalizedWindows.push({
              day: dKey,
              startTime: String(s.startTime),
              endTime: String(s.endTime),
            });
          }
        }
      } else {
        for (const dKey of [
          'monday',
          'tuesday',
          'wednesday',
          'thursday',
          'friday',
          'saturday',
          'sunday',
        ]) {
          const arr = rawAvail[dKey];
          if (Array.isArray(arr)) {
            for (const w of arr) {
              if (w && (w.start || w.startTime) && (w.end || w.endTime)) {
                normalizedWindows.push({
                  day: dKey,
                  startTime: String(w.start || w.startTime),
                  endTime: String(w.end || w.endTime),
                });
              }
            }
          }
        }
      }

      if (normalizedWindows.length > 0) {
        let targetDayName = scheduledAt
          .toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' })
          .toLowerCase();
        let localMinutesFromMidnight =
          scheduledAt.getUTCHours() * 60 + scheduledAt.getUTCMinutes();
        try {
          targetDayName = scheduledAt
            .toLocaleDateString('en-US', {
              weekday: 'long',
              timeZone: mentorTimezone,
            })
            .toLowerCase();
          const parts = new Intl.DateTimeFormat('en-US', {
            timeZone: mentorTimezone,
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23',
          }).formatToParts(scheduledAt);
          const h =
            Number(parts.find((p) => p.type === 'hour')?.value ?? 0) % 24;
          const m = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
          localMinutesFromMidnight = h * 60 + m;
        } catch {
          // Use UTC fallback
        }
        const reqEndMinutes = localMinutesFromMidnight + durationMinutes;
        const matchesWindow = normalizedWindows.some((w) => {
          if (w.day !== targetDayName) return false;
          const [sh, sm] = w.startTime.split(':').map(Number);
          const [eh, em] = w.endTime.split(':').map(Number);
          const winStart = sh * 60 + sm;
          const winEnd = eh * 60 + em;
          return (
            localMinutesFromMidnight >= winStart && reqEndMinutes <= winEnd
          );
        });

        if (!matchesWindow) {
          throw new BadRequestException(
            'The requested time slot is outside the mentor’s configured availability hours.',
          );
        }
      }
    }
  }

  private async provisionMeetingWithFallback(params: {
    summary: string;
    description: string;
    startTime: Date;
    durationMinutes: number;
    mentorEmail: string;
    menteeEmail: string;
    mentorName: string;
    menteeName: string;
  }): Promise<{ meetingLink: string; calendarEventId: string | null }> {
    try {
      const result = await this.calendarService.createMeeting(params);
      return {
        meetingLink: result.meetingLink,
        calendarEventId: result.calendarEventId ?? null,
      };
    } catch (err: any) {
      this.logger.warn(
        `Calendar provisioning failed after booking commit; falling back to Jitsi: ${err?.message}`,
      );
      return {
        meetingLink: `https://meet.jit.si/mentoraura-${randomBytes(16).toString('hex')}`,
        calendarEventId: null,
      };
    }
  }

  /**
   * Create a new booking slot
   */
  async createBooking(menteeId: string, dto: CreateBookingDto) {
    const mentorship = await this.prisma.mentorship.findUnique({
      where: { id: dto.mentorshipId },
      include: {
        plan: true,
        mentor: {
          include: {
            user: { select: { email: true, isActive: true } },
          },
        },
        mentee: {
          include: {
            menteeProfile: { select: { fullName: true } },
          },
        },
      },
    });

    if (!mentorship) {
      throw new NotFoundException('Mentorship not found');
    }

    if (mentorship.menteeId !== menteeId) {
      throw new ForbiddenException(
        'You are not authorized to book this mentorship',
      );
    }

    if (mentorship.status !== 'INTRO' && mentorship.status !== 'ACTIVE') {
      throw new BadRequestException('Mentorship is not open for booking');
    }

    if (
      !mentorship.mentor.isVerified ||
      mentorship.mentor.onboardingStatus !== 'COMPLETE' ||
      !mentorship.mentor.user?.isActive
    ) {
      throw new BadRequestException(
        'Mentor is not currently verified or available for bookings',
      );
    }

    const scheduledAt = new Date(dto.scheduledAt);
    this.validateBookingTiming(scheduledAt);

    const durationMinutes = dto.durationMinutes ?? 60;
    const rawAvail =
      (mentorship.mentor.availability as Record<string, any> | null) ?? null;
    await this.validateAgainstMentorSchedule(
      mentorship.mentorId,
      rawAvail,
      scheduledAt,
      durationMinutes,
    );

    let booking;
    try {
      booking = await this.prisma.$transaction(async (tx) => {
        // Lock mentor_profiles first, then mentee's users row (deterministic table order) to prevent double-booking
        await tx.$queryRaw`SELECT id FROM mentor_profiles WHERE id = ${mentorship.mentorId}::uuid FOR UPDATE`;
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${menteeId}::uuid FOR UPDATE`;

        const windowStart = new Date(
          scheduledAt.getTime() - 4 * 60 * 60 * 1000,
        );
        const windowEnd = new Date(
          scheduledAt.getTime() + (durationMinutes + 240) * 60 * 1000,
        );
        const nearbyScheduled = await tx.booking.findMany({
          where: {
            OR: [
              { mentorId: mentorship.mentorId },
              { mentorId: mentorship.mentor.userId },
            ],
            status: { notIn: [BookingStatus.CANCELLED] },
            scheduledAt: { gte: windowStart, lte: windowEnd },
          },
          select: { id: true, scheduledAt: true, durationMinutes: true },
        });

        const reqStartMs = scheduledAt.getTime();
        const reqEndMs = reqStartMs + durationMinutes * 60 * 1000;
        const hasConflict = nearbyScheduled.some((b) => {
          const bStart = b.scheduledAt.getTime();
          const bEnd = bStart + (b.durationMinutes || 60) * 60 * 1000;
          return bStart < reqEndMs && bEnd > reqStartMs;
        });

        if (hasConflict) {
          throw new ConflictException(
            'This time slot has already been booked for this mentor. Please select another slot.',
          );
        }

        const menteeOverlap = await tx.booking.findMany({
          where: {
            menteeId,
            status: { notIn: [BookingStatus.CANCELLED] },
            scheduledAt: { gte: windowStart, lte: windowEnd },
          },
          select: { id: true, scheduledAt: true, durationMinutes: true },
        });

        const hasMenteeConflict = menteeOverlap.some((b) => {
          const bStart = b.scheduledAt.getTime();
          const bEnd = bStart + (b.durationMinutes || 60) * 60 * 1000;
          return bStart < reqEndMs && bEnd > reqStartMs;
        });

        if (hasMenteeConflict) {
          throw new ConflictException(
            'You already have another session booked at this time.',
          );
        }

        if (mentorship.status === 'INTRO') {
          const introBookingCount = await tx.booking.count({
            where: {
              mentorshipId: mentorship.id,
              OR: [
                { status: { notIn: [BookingStatus.CANCELLED] } },
                {
                  status: BookingStatus.CANCELLED,
                  cancelledBy: 'MENTEE',
                  cancellationReason: {
                    startsWith: '[Late Cancellation < 24h]',
                  },
                },
              ],
            },
          });

          if (introBookingCount >= 1) {
            throw new BadRequestException(
              'Free intro call has already been booked for this mentorship.',
            );
          }
        }

        if (mentorship.status === 'ACTIVE' && mentorship.plan) {
          const monthStart = new Date(scheduledAt);
          monthStart.setUTCDate(1);
          monthStart.setUTCHours(0, 0, 0, 0);

          const monthEnd = new Date(monthStart);
          monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1);

          const activeMonthBookings = await tx.booking.count({
            where: {
              mentorshipId: mentorship.id,
              scheduledAt: {
                gte: monthStart,
                lt: monthEnd,
              },
              OR: [
                {
                  status: {
                    in: [
                      BookingStatus.SCHEDULED,
                      BookingStatus.COMPLETED,
                      BookingStatus.NO_SHOW,
                    ],
                  },
                },
                {
                  status: BookingStatus.CANCELLED,
                  cancelledBy: 'MENTEE',
                  cancellationReason: {
                    startsWith: '[Late Cancellation < 24h]',
                  },
                },
              ],
            },
          });

          if (activeMonthBookings >= mentorship.plan.sessionsPerMonth) {
            throw new BadRequestException(
              `Session quota reached: you have already booked all ${mentorship.plan.sessionsPerMonth} session(s) included in your ${mentorship.plan.title} plan for this period.`,
            );
          }
        }

        return tx.booking.create({
          data: {
            mentorshipId: mentorship.id,
            mentorId: mentorship.mentorId,
            menteeId,
            scheduledAt,
            durationMinutes,
            status: BookingStatus.SCHEDULED,
          },
          include: {
            mentorship: { include: this.safeMentorshipInclude },
          },
        });
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(
          'This time slot was just booked by another user',
        );
      }
      throw error;
    }

    // Provision meeting link AFTER DB commit so failed bookings never leave orphaned calendar events
    const mentorEmail = mentorship.mentor?.user?.email || '';
    const menteeEmail = mentorship.mentee?.email || '';
    const mentorName = mentorship.mentor?.fullName || 'Mentor';
    const menteeName =
      mentorship.mentee?.menteeProfile?.fullName ||
      menteeEmail.split('@')[0] ||
      'Mentee';
    const planTitle =
      mentorship.plan?.title ||
      (mentorship.status === 'INTRO'
        ? 'Complimentary Intro Session'
        : 'Mentorship Session');

    const { meetingLink, calendarEventId } =
      await this.provisionMeetingWithFallback({
        summary: `Mentorship: ${mentorName} & ${menteeName} (${planTitle})`,
        description: `1-on-1 Mentorship session on MentorAura.\nPlan: ${planTitle}\nMentor: ${mentorName} (${mentorEmail})\nMentee: ${menteeName} (${menteeEmail})`,
        startTime: scheduledAt,
        durationMinutes,
        mentorEmail,
        menteeEmail,
        mentorName,
        menteeName,
      });

    booking = await this.prisma.booking.update({
      where: { id: booking.id },
      data: { meetingLink, calendarEventId },
      include: {
        mentorship: { include: this.safeMentorshipInclude },
      },
    });

    // Mirror into Session entity outside the transaction
    await this.prisma.session
      .create({
        data: {
          id: booking.id,
          mentorshipId: mentorship.id,
          mentorId: mentorship.mentorId,
          menteeId,
          scheduledAt,
          durationMinutes,
          status: BookingStatus.SCHEDULED,
          meetingLink,
        },
      })
      .catch((err) => {
        this.logger.debug(`Session mirror creation notice: ${err?.message}`);
      });

    this.eventEmitter.emit('mentorship.booking.confirmed', {
      bookingId: booking.id,
      mentorshipId: booking.mentorshipId,
      mentorId: booking.mentorId,
      menteeId: booking.menteeId,
      scheduledAt: booking.scheduledAt,
      durationMinutes: booking.durationMinutes,
      meetingLink: booking.meetingLink,
    });

    return { data: booking };
  }

  /**
   * Reschedule a scheduled booking with full availability, conflict check, lock, and calendar update
   */
  async rescheduleBooking(
    bookingId: string,
    userId: string,
    dto: RescheduleBookingDto,
  ) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        mentorship: { include: { plan: true } },
        mentor: {
          include: {
            user: { select: { id: true, email: true, isActive: true } },
          },
        },
        mentee: {
          include: { menteeProfile: { select: { fullName: true } } },
        },
      },
    });

    if (!booking) {
      throw new NotFoundException('Booking not found');
    }

    const isMentee = booking.menteeId === userId;
    const isMentor = booking.mentor.userId === userId;
    if (!isMentee && !isMentor) {
      throw new ForbiddenException(
        'You are not authorized to reschedule this booking',
      );
    }

    if (booking.status !== BookingStatus.SCHEDULED) {
      throw new BadRequestException(
        'Only scheduled bookings can be rescheduled',
      );
    }

    if (
      !booking.mentor.isVerified ||
      booking.mentor.onboardingStatus !== 'COMPLETE' ||
      !booking.mentor.user?.isActive
    ) {
      throw new BadRequestException(
        'Mentor is not currently available for rescheduling',
      );
    }

    const newScheduledAt = new Date(dto.scheduledAt);
    this.validateBookingTiming(newScheduledAt);

    const newDuration = dto.durationMinutes ?? booking.durationMinutes ?? 60;
    const rawAvail =
      (booking.mentor.availability as Record<string, any> | null) ?? null;
    await this.validateAgainstMentorSchedule(
      booking.mentorId,
      rawAvail,
      newScheduledAt,
      newDuration,
    );

    const oldCalendarEventId = booking.calendarEventId;
    const oldScheduledAt = booking.scheduledAt;

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM mentor_profiles WHERE id = ${booking.mentorId}::uuid FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${booking.menteeId}::uuid FOR UPDATE`;

      const windowStart = new Date(
        newScheduledAt.getTime() - 4 * 60 * 60 * 1000,
      );
      const windowEnd = new Date(
        newScheduledAt.getTime() + (newDuration + 240) * 60 * 1000,
      );

      const reqStartMs = newScheduledAt.getTime();
      const reqEndMs = reqStartMs + newDuration * 60 * 1000;

      const mentorNearby = await tx.booking.findMany({
        where: {
          id: { not: bookingId },
          OR: [
            { mentorId: booking.mentorId },
            { mentorId: booking.mentor.userId },
          ],
          status: { notIn: [BookingStatus.CANCELLED] },
          scheduledAt: { gte: windowStart, lte: windowEnd },
        },
        select: { id: true, scheduledAt: true, durationMinutes: true },
      });

      const hasMentorConflict = mentorNearby.some((b) => {
        const bStart = b.scheduledAt.getTime();
        const bEnd = bStart + (b.durationMinutes || 60) * 60 * 1000;
        return bStart < reqEndMs && bEnd > reqStartMs;
      });
      if (hasMentorConflict) {
        throw new ConflictException(
          'This time slot has already been booked for this mentor. Please select another slot.',
        );
      }

      const menteeNearby = await tx.booking.findMany({
        where: {
          id: { not: bookingId },
          menteeId: booking.menteeId,
          status: { notIn: [BookingStatus.CANCELLED] },
          scheduledAt: { gte: windowStart, lte: windowEnd },
        },
        select: { id: true, scheduledAt: true, durationMinutes: true },
      });

      const hasMenteeConflict = menteeNearby.some((b) => {
        const bStart = b.scheduledAt.getTime();
        const bEnd = bStart + (b.durationMinutes || 60) * 60 * 1000;
        return bStart < reqEndMs && bEnd > reqStartMs;
      });
      if (hasMenteeConflict) {
        throw new ConflictException(
          'The mentee already has another session booked at this time.',
        );
      }

      const res = await tx.booking.updateMany({
        where: { id: bookingId, status: BookingStatus.SCHEDULED },
        data: {
          scheduledAt: newScheduledAt,
          durationMinutes: newDuration,
          reminderSentAt: null,
        },
      });
      if (res.count !== 1) {
        throw new ConflictException('Booking is no longer in scheduled status');
      }
    });

    if (oldCalendarEventId) {
      void this.calendarService.deleteMeeting(oldCalendarEventId);
    }

    const mentorEmail = booking.mentor?.user?.email || '';
    const menteeEmail = booking.mentee?.email || '';
    const mentorName = booking.mentor?.fullName || 'Mentor';
    const menteeName =
      booking.mentee?.menteeProfile?.fullName ||
      menteeEmail.split('@')[0] ||
      'Mentee';
    const planTitle = booking.mentorship?.plan?.title || 'Mentorship Session';

    const { meetingLink, calendarEventId } =
      await this.provisionMeetingWithFallback({
        summary: `Mentorship: ${mentorName} & ${menteeName} (${planTitle})`,
        description: `Rescheduled 1-on-1 Mentorship session on MentorAura.\nPlan: ${planTitle}\nMentor: ${mentorName} (${mentorEmail})\nMentee: ${menteeName} (${menteeEmail})`,
        startTime: newScheduledAt,
        durationMinutes: newDuration,
        mentorEmail,
        menteeEmail,
        mentorName,
        menteeName,
      });

    const updated = await this.prisma.booking.update({
      where: { id: bookingId },
      data: { meetingLink, calendarEventId },
      include: {
        mentorship: { include: this.safeMentorshipInclude },
      },
    });

    await this.prisma.session
      .updateMany({
        where: { id: bookingId },
        data: {
          scheduledAt: newScheduledAt,
          durationMinutes: newDuration,
          meetingLink,
        },
      })
      .catch(() => null);

    // Notify the other party in-app
    const recipientUserId = isMentee ? booking.mentor.userId : booking.menteeId;
    const actorName = isMentee ? menteeName : mentorName;
    await this.prisma.notification
      .create({
        data: {
          userId: recipientUserId,
          type: NotificationType.BOOKING_CONFIRMED,
          title: 'Session Rescheduled',
          message: `${actorName} rescheduled your session from ${oldScheduledAt.toUTCString()} to ${newScheduledAt.toUTCString()}.`,
          data: {
            bookingId: updated.id,
            mentorshipId: updated.mentorshipId,
            previousScheduledAt: oldScheduledAt.toISOString(),
            scheduledAt: newScheduledAt.toISOString(),
            meetingLink,
          },
        },
      })
      .catch((err) => {
        this.logger.warn(
          `Failed to create reschedule notification: ${err?.message}`,
        );
      });

    this.eventEmitter.emit('mentorship.booking.rescheduled', {
      bookingId: updated.id,
      mentorshipId: updated.mentorshipId,
      mentorId: updated.mentorId,
      menteeId: updated.menteeId,
      rescheduledBy: isMentee ? 'MENTEE' : 'MENTOR',
      previousScheduledAt: oldScheduledAt,
      scheduledAt: newScheduledAt,
      meetingLink,
    });

    return { data: updated };
  }

  /**
   * Save or update session notes for a booking
   */
  async updateSessionNotes(
    bookingId: string,
    userId: string,
    dto: UpdateSessionNotesDto,
  ) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: { mentor: { select: { userId: true } } },
    });

    if (!booking) {
      throw new NotFoundException('Booking not found');
    }

    if (booking.menteeId !== userId && booking.mentor.userId !== userId) {
      throw new ForbiddenException(
        'You are not authorized to update notes for this booking',
      );
    }

    const updated = await this.prisma.booking.update({
      where: { id: bookingId },
      data: { sessionNotes: dto.sessionNotes },
      include: {
        mentorship: { include: this.safeMentorshipInclude },
      },
    });

    return { data: updated };
  }

  async findMenteeBookings(menteeId: string) {
    const bookings = await this.prisma.booking.findMany({
      where: { menteeId },
      orderBy: { scheduledAt: 'asc' },
      include: {
        mentorship: {
          include: {
            plan: {
              select: {
                id: true,
                title: true,
                priceAmount: true,
                currency: true,
              },
            },
            mentor: {
              select: {
                id: true,
                fullName: true,
                title: true,
                headline: true,
                company: true,
                slug: true,
                user: { select: { id: true, email: true } },
              },
            },
          },
        },
      },
    });

    return { data: bookings };
  }

  async findMentorBookings(userId: string) {
    const mentor = await this.prisma.mentorProfile.findUnique({
      where: { userId },
      select: { id: true },
    });

    if (!mentor) {
      throw new NotFoundException('Mentor profile not found');
    }

    const bookings = await this.prisma.booking.findMany({
      where: { mentorId: mentor.id },
      orderBy: { scheduledAt: 'asc' },
      include: {
        mentee: {
          select: {
            id: true,
            email: true,
            menteeProfile: { select: { fullName: true, avatarUrl: true } },
          },
        },
        mentorship: {
          include: {
            plan: {
              select: {
                id: true,
                title: true,
                priceAmount: true,
                currency: true,
              },
            },
          },
        },
      },
    });

    return { data: bookings };
  }

  async findOne(bookingId: string, userId: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        mentee: { select: { id: true, email: true } },
        mentor: { select: { id: true, fullName: true, userId: true } },
        mentorship: {
          include: {
            plan: {
              select: {
                id: true,
                title: true,
                priceAmount: true,
                currency: true,
              },
            },
          },
        },
      },
    });

    if (!booking) {
      throw new NotFoundException('Booking not found');
    }

    if (booking.menteeId !== userId && booking.mentor.userId !== userId) {
      throw new ForbiddenException(
        'You are not authorized to view this booking',
      );
    }

    return booking;
  }

  /**
   * Cancel booking with atomic status transition and calendar event cleanup
   */
  async cancelBooking(
    bookingId: string,
    userId: string,
    dto?: CancelBookingDto,
  ) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: { mentor: { select: { userId: true, fullName: true } } },
    });

    if (!booking) {
      throw new NotFoundException('Booking not found');
    }

    const isMentee = booking.menteeId === userId;
    const isMentor = booking.mentor.userId === userId;

    if (!isMentee && !isMentor) {
      throw new ForbiddenException(
        'You are not authorized to cancel this booking',
      );
    }

    if (booking.status !== BookingStatus.SCHEDULED) {
      throw new BadRequestException('Only scheduled bookings can be cancelled');
    }

    if (booking.scheduledAt.getTime() <= Date.now()) {
      throw new BadRequestException(
        'Sessions that have already started or passed cannot be cancelled.',
      );
    }

    const hoursUntilSession =
      (booking.scheduledAt.getTime() - Date.now()) / (1000 * 60 * 60);
    const isLateCancellation = hoursUntilSession < 24;

    const cancelledBy = isMentee ? 'MENTEE' : 'MENTOR';
    const reasonPrefix = isLateCancellation ? '[Late Cancellation < 24h] ' : '';
    const fullReason = `${reasonPrefix}${dto?.reason || 'Cancelled by user'}`;

    const res = await this.prisma.booking.updateMany({
      where: { id: bookingId, status: BookingStatus.SCHEDULED },
      data: {
        status: BookingStatus.CANCELLED,
        cancellationReason: fullReason,
        cancelledBy,
        cancelledAt: new Date(),
      },
    });

    if (res.count !== 1) {
      throw new ConflictException('Booking is no longer in scheduled status');
    }

    const updated = await this.prisma.booking.findUniqueOrThrow({
      where: { id: bookingId },
      include: {
        mentorship: { include: this.safeMentorshipInclude },
      },
    });

    await this.prisma.session
      .updateMany({
        where: { id: bookingId, status: BookingStatus.SCHEDULED },
        data: { status: BookingStatus.CANCELLED },
      })
      .catch(() => null);

    if (booking.calendarEventId) {
      void this.calendarService.deleteMeeting(booking.calendarEventId);
    }

    this.eventEmitter.emit('mentorship.booking.cancelled', {
      bookingId: updated.id,
      mentorshipId: updated.mentorshipId,
      mentorId: updated.mentorId,
      menteeId: updated.menteeId,
      cancelledBy,
      isLateCancellation,
      reason: fullReason,
    });

    return { data: updated };
  }

  /**
   * Explicitly complete a session (atomic conditional transition)
   */
  async completeBooking(bookingId: string, userId: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: { mentor: { select: { userId: true, fullName: true } } },
    });

    if (!booking) {
      throw new NotFoundException('Booking not found');
    }

    const isMentee = booking.menteeId === userId;
    const isMentor = booking.mentor.userId === userId;

    if (!isMentee && !isMentor) {
      throw new ForbiddenException(
        'You are not authorized to complete this booking',
      );
    }

    if (booking.status === BookingStatus.COMPLETED) {
      return { data: booking, message: 'Session is already marked completed' };
    }

    if (booking.status !== BookingStatus.SCHEDULED) {
      throw new BadRequestException(
        `Cannot complete a session with status ${booking.status}`,
      );
    }

    if (booking.scheduledAt.getTime() > Date.now()) {
      throw new BadRequestException(
        'Cannot mark a future session as completed before its scheduled start time',
      );
    }

    const res = await this.prisma.booking.updateMany({
      where: { id: bookingId, status: BookingStatus.SCHEDULED },
      data: { status: BookingStatus.COMPLETED },
    });

    if (res.count !== 1) {
      throw new ConflictException('Booking status has already changed');
    }

    const updated = await this.prisma.booking.findUniqueOrThrow({
      where: { id: bookingId },
      include: {
        mentorship: { include: this.safeMentorshipInclude },
      },
    });

    await this.prisma.session
      .updateMany({
        where: { id: bookingId, status: BookingStatus.SCHEDULED },
        data: { status: BookingStatus.COMPLETED },
      })
      .catch(() => null);

    this.eventEmitter.emit('mentorship.booking.completed', {
      bookingId: updated.id,
      mentorshipId: updated.mentorshipId,
      mentorId: updated.mentorId,
      menteeId: updated.menteeId,
      completedAt: new Date(),
    });

    return {
      data: updated,
      message: 'Session successfully marked as completed',
    };
  }

  /**
   * Report no-show for a session (atomic conditional transition)
   */
  async reportNoShow(bookingId: string, userId: string, dto: NoShowBookingDto) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: { mentor: { select: { userId: true, fullName: true } } },
    });

    if (!booking) {
      throw new NotFoundException('Booking not found');
    }

    const isMentee = booking.menteeId === userId;
    const isMentor = booking.mentor.userId === userId;

    if (!isMentee && !isMentor) {
      throw new ForbiddenException(
        'You are not authorized to report no-show for this booking',
      );
    }

    if (booking.status !== BookingStatus.SCHEDULED) {
      throw new BadRequestException(
        `Cannot report no-show for a booking with status ${booking.status}`,
      );
    }

    const minBufferMs = 15 * 60 * 1000;
    if (booking.scheduledAt.getTime() + minBufferMs > Date.now()) {
      throw new BadRequestException(
        'No-show can only be reported at least 15 minutes after session start time',
      );
    }

    const actualReporter = isMentee ? 'MENTEE' : 'MENTOR';
    const reason = `[No-Show reported by ${actualReporter}]: ${dto.reason || 'Did not show up'}`;

    const res = await this.prisma.booking.updateMany({
      where: { id: bookingId, status: BookingStatus.SCHEDULED },
      data: {
        status: BookingStatus.NO_SHOW,
        cancellationReason: reason,
        cancelledBy: actualReporter,
        cancelledAt: new Date(),
      },
    });

    if (res.count !== 1) {
      throw new ConflictException('Booking is no longer in scheduled status');
    }

    const updated = await this.prisma.booking.findUniqueOrThrow({
      where: { id: bookingId },
      include: {
        mentorship: { include: this.safeMentorshipInclude },
      },
    });

    await this.prisma.session
      .updateMany({
        where: { id: bookingId, status: BookingStatus.SCHEDULED },
        data: { status: BookingStatus.NO_SHOW },
      })
      .catch(() => null);

    this.eventEmitter.emit('mentorship.booking.no_show', {
      bookingId: updated.id,
      mentorshipId: updated.mentorshipId,
      mentorId: updated.mentorId,
      menteeId: updated.menteeId,
      reportedBy: actualReporter,
      reason,
    });

    return { data: updated, message: 'Session marked as no-show' };
  }

  /**
   * Automated Cron: Sends BOOKING_REMINDER notifications for sessions starting within 60 minutes.
   */
  @Cron('0 */15 * * * *')
  async sendUpcomingSessionReminders() {
    const now = new Date();
    const horizon = new Date(now.getTime() + 60 * 60 * 1000);

    const upcoming = await this.prisma.booking.findMany({
      where: {
        status: BookingStatus.SCHEDULED,
        reminderSentAt: null,
        scheduledAt: { gt: now, lte: horizon },
      },
      include: {
        mentor: { select: { userId: true, fullName: true } },
        mentee: {
          select: {
            id: true,
            email: true,
            menteeProfile: { select: { fullName: true } },
          },
        },
      },
      take: 100,
    });

    if (upcoming.length === 0) {
      return;
    }

    for (const booking of upcoming) {
      try {
        const claimed = await this.prisma.booking.updateMany({
          where: {
            id: booking.id,
            status: BookingStatus.SCHEDULED,
            reminderSentAt: null,
          },
          data: { reminderSentAt: new Date() },
        });
        if (claimed.count !== 1) {
          continue;
        }

        const mentorName = booking.mentor.fullName;
        const menteeName =
          booking.mentee.menteeProfile?.fullName ||
          booking.mentee.email.split('@')[0];
        const startStr = booking.scheduledAt.toUTCString();

        await this.prisma.notification.createMany({
          data: [
            {
              userId: booking.menteeId,
              type: NotificationType.BOOKING_REMINDER,
              title: 'Upcoming Session Reminder',
              message: `Your session with ${mentorName} starts soon at ${startStr}.`,
              data: {
                bookingId: booking.id,
                mentorshipId: booking.mentorshipId,
                scheduledAt: booking.scheduledAt.toISOString(),
                meetingLink: booking.meetingLink,
              },
            },
            {
              userId: booking.mentor.userId,
              type: NotificationType.BOOKING_REMINDER,
              title: 'Upcoming Session Reminder',
              message: `Your session with ${menteeName} starts soon at ${startStr}.`,
              data: {
                bookingId: booking.id,
                mentorshipId: booking.mentorshipId,
                scheduledAt: booking.scheduledAt.toISOString(),
                meetingLink: booking.meetingLink,
              },
            },
          ],
        });
      } catch (err: any) {
        this.logger.error(
          `Failed to send reminder for booking ${booking.id}: ${err?.message}`,
        );
      }
    }
  }

  /**
   * Automated Cron Sweeper: Transitions past SCHEDULED sessions to COMPLETED
   * Runs every 10 minutes
   */
  @Cron(CronExpression.EVERY_10_MINUTES)
  async sweepPastScheduledSessions() {
    this.logger.debug(
      'Running session lifecycle sweeper for past scheduled bookings...',
    );

    const gracePeriodMinutes = 15;
    const minCutoffTime = new Date(
      Date.now() - (15 + gracePeriodMinutes) * 60 * 1000,
    );

    const candidateBookings = await this.prisma.booking.findMany({
      where: {
        status: BookingStatus.SCHEDULED,
        scheduledAt: { lte: minCutoffTime },
      },
      take: 100,
    });

    const nowMs = Date.now();
    const pastBookings = candidateBookings.filter(
      (b) =>
        b.scheduledAt.getTime() +
          ((b.durationMinutes || 60) + gracePeriodMinutes) * 60 * 1000 <=
        nowMs,
    );

    if (pastBookings.length === 0) {
      return;
    }

    this.logger.log(
      `Found ${pastBookings.length} past scheduled sessions to transition to COMPLETED`,
    );

    const bookingIds = pastBookings.map((b) => b.id);
    try {
      await this.prisma.booking.updateMany({
        where: { id: { in: bookingIds }, status: BookingStatus.SCHEDULED },
        data: { status: BookingStatus.COMPLETED },
      });

      await this.prisma.session
        .updateMany({
          where: { id: { in: bookingIds }, status: BookingStatus.SCHEDULED },
          data: { status: BookingStatus.COMPLETED },
        })
        .catch(() => null);
    } catch (err: any) {
      this.logger.error(`Error in batch session completion: ${err?.message}`);
    }

    for (const booking of pastBookings) {
      try {
        this.eventEmitter.emit('mentorship.booking.completed', {
          bookingId: booking.id,
          mentorshipId: booking.mentorshipId,
          mentorId: booking.mentorId,
          menteeId: booking.menteeId,
          autoCompleted: true,
          completedAt: new Date(),
        });
      } catch (err: any) {
        this.logger.error(
          `Failed to emit auto-completion event for booking ${booking.id}: ${err?.message}`,
        );
      }
    }
  }

  async getBookingQuota(userId: string, mentorshipId: string) {
    const mentorship = await this.prisma.mentorship.findUnique({
      where: { id: mentorshipId },
      include: {
        plan: true,
        mentor: { include: { user: { select: { email: true } } } },
      },
    });

    if (!mentorship) {
      throw new NotFoundException('Mentorship not found');
    }

    if (mentorship.menteeId !== userId && mentorship.mentor.userId !== userId) {
      throw new ForbiddenException(
        'Not authorized to view this mentorship quota',
      );
    }

    if (mentorship.status === 'INTRO') {
      const introBookings = await this.prisma.booking.count({
        where: {
          mentorshipId,
          OR: [
            { status: { notIn: [BookingStatus.CANCELLED] } },
            {
              status: BookingStatus.CANCELLED,
              cancelledBy: 'MENTEE',
              cancellationReason: { startsWith: '[Late Cancellation < 24h]' },
            },
          ],
        },
      });
      return {
        data: {
          status: 'INTRO',
          isIntro: true,
          totalSessionsAllowed: 1,
          sessionsBooked: introBookings,
          sessionsRemaining: Math.max(0, 1 - introBookings),
          canBook: introBookings < 1,
          planTitle: mentorship.plan?.title || 'Complimentary Intro Session',
        },
      };
    }

    const sessionsAllowed = mentorship.plan?.sessionsPerMonth ?? 1;

    const now = new Date();
    const monthStart = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0),
    );
    const monthEnd = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0),
    );

    const bookedThisMonth = await this.prisma.booking.count({
      where: {
        mentorshipId,
        scheduledAt: { gte: monthStart, lt: monthEnd },
        OR: [
          {
            status: {
              in: [
                BookingStatus.SCHEDULED,
                BookingStatus.COMPLETED,
                BookingStatus.NO_SHOW,
              ],
            },
          },
          {
            status: BookingStatus.CANCELLED,
            cancelledBy: 'MENTEE',
            cancellationReason: { startsWith: '[Late Cancellation < 24h]' },
          },
        ],
      },
    });

    const sessionsRemaining = Math.max(0, sessionsAllowed - bookedThisMonth);

    return {
      data: {
        status: mentorship.status,
        isIntro: false,
        totalSessionsAllowed: sessionsAllowed,
        sessionsBooked: bookedThisMonth,
        sessionsRemaining,
        canBook: mentorship.status === 'ACTIVE' && sessionsRemaining > 0,
        planTitle: mentorship.plan?.title || 'Mentorship Plan',
      },
    };
  }
}
