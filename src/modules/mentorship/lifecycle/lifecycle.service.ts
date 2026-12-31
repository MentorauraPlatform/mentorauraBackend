import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  BookingStatus,
  MentorshipApplicationStatus,
  MentorshipStatus,
  NotificationType,
} from '@prisma/client';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { CreateMentorshipGoalDto } from './dto/mentorship-actions.dto';

type MentorshipRole = 'mentee' | 'mentor';

const GOAL_EDITABLE_STATUSES: MentorshipStatus[] = [
  MentorshipStatus.INTRO,
  MentorshipStatus.ACTIVE,
  MentorshipStatus.PAUSED,
];

const APPLICATION_EXPIRY_DAYS = 14;
const UNPAID_INTRO_EXPIRY_DAYS = 30;
const AUTO_EXPIRE_REASON =
  'Automatically expired after 30 days without payment';

@Injectable()
export class LifecycleService {
  private readonly logger = new Logger(LifecycleService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  private async getMentorProfileId(userId: string): Promise<string> {
    const profile = await this.prisma.mentorProfile.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!profile) {
      throw new NotFoundException('Mentor profile not found');
    }
    return profile.id;
  }

  async getMentorship(
    mentorshipId: string,
    userId: string,
    _role?: MentorshipRole,
  ) {
    const mentorship = await this.prisma.mentorship.findUnique({
      where: { id: mentorshipId },
      include: {
        mentee: { select: { id: true, email: true } },
        mentor: {
          select: {
            id: true,
            userId: true,
            fullName: true,
            title: true,
            company: true,
          },
        },
        plan: {
          select: { id: true, title: true, priceAmount: true, currency: true },
        },
        bookings: {
          orderBy: { scheduledAt: 'desc' },
          select: {
            id: true,
            scheduledAt: true,
            durationMinutes: true,
            status: true,
            meetingLink: true,
            createdAt: true,
          },
        },
        goals: {
          orderBy: [{ isCompleted: 'asc' }, { createdAt: 'desc' }],
        },
      },
    });

    if (
      !mentorship ||
      (mentorship.menteeId !== userId && mentorship.mentor?.userId !== userId)
    ) {
      throw new NotFoundException('Mentorship not found');
    }

    return mentorship;
  }

  async getMenteeMentorships(menteeId: string) {
    const mentorships = await this.prisma.mentorship.findMany({
      where: { menteeId },
      include: {
        mentor: {
          select: { id: true, fullName: true, title: true, company: true },
        },
        plan: {
          select: { id: true, title: true, priceAmount: true, currency: true },
        },
        bookings: {
          orderBy: { scheduledAt: 'desc' },
          select: {
            id: true,
            scheduledAt: true,
            durationMinutes: true,
            status: true,
            meetingLink: true,
            createdAt: true,
          },
        },
        goals: {
          orderBy: [{ isCompleted: 'asc' }, { createdAt: 'desc' }],
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return {
      data: mentorships.map((m) => ({
        ...m,
        plan: m.plan
          ? { ...m.plan, priceAmount: Number(m.plan.priceAmount) }
          : m.plan,
      })),
    };
  }

  async getMentorMentorships(userId: string) {
    const mentorProfileId = await this.getMentorProfileId(userId);

    const mentorships = await this.prisma.mentorship.findMany({
      where: { mentorId: mentorProfileId },
      include: {
        mentee: {
          select: {
            id: true,
            email: true,
            menteeProfile: {
              select: {
                id: true,
                fullName: true,
                avatarUrl: true,
                headline: true,
                goals: true,
                completedGoals: true,
              },
            },
          },
        },
        plan: {
          select: { id: true, title: true, priceAmount: true, currency: true },
        },
        goals: {
          orderBy: [{ isCompleted: 'asc' }, { createdAt: 'desc' }],
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return {
      data: mentorships.map((m) => ({
        ...m,
        plan: m.plan
          ? { ...m.plan, priceAmount: Number(m.plan.priceAmount) }
          : m.plan,
      })),
    };
  }

  async activateMentorship(
    mentorshipId: string,
    userId: string,
    role?: MentorshipRole,
    skipPaymentCheck = false,
  ) {
    const mentorship = await this.getMentorship(mentorshipId, userId, role);

    if (mentorship.status !== 'INTRO') {
      throw new BadRequestException(
        `Cannot activate mentorship with status '${mentorship.status}'. Only INTRO mentorships can be activated.`,
      );
    }

    const planPrice = mentorship.plan ? Number(mentorship.plan.priceAmount) : 0;
    if (!skipPaymentCheck && planPrice > 0) {
      const paidRecord = await this.prisma.payment.findFirst({
        where: {
          mentorshipId,
          status: 'SUCCESS',
        },
        select: { id: true },
      });
      if (!paidRecord) {
        throw new BadRequestException(
          'A confirmed payment is required before activating this mentorship plan.',
        );
      }
    }

    const updated = await this.prisma.mentorship.update({
      where: { id: mentorshipId },
      data: {
        status: 'ACTIVE',
        startedAt: new Date(),
      },
    });

    this.eventEmitter.emit('mentorship.activated', {
      mentorshipId: updated.id,
      menteeId: updated.menteeId,
      mentorId: updated.mentorId,
    });

    return { data: updated };
  }

  async completeMentorship(
    mentorshipId: string,
    userId: string,
    role?: MentorshipRole,
  ) {
    const mentorship = await this.getMentorship(mentorshipId, userId, role);

    if (mentorship.status !== 'ACTIVE') {
      throw new BadRequestException(
        `Cannot complete mentorship with status '${mentorship.status}'. Only ACTIVE mentorships can be completed.`,
      );
    }

    const updated = await this.prisma.mentorship.update({
      where: { id: mentorshipId },
      data: {
        status: 'COMPLETED',
        endedAt: new Date(),
      },
    });

    this.eventEmitter.emit('mentorship.completed', {
      mentorshipId: updated.id,
      menteeId: updated.menteeId,
      mentorId: updated.mentorId,
    });

    return { data: updated };
  }

  async cancelMentorship(
    mentorshipId: string,
    userId: string,
    role?: MentorshipRole,
    reason?: string,
  ) {
    const mentorship = await this.getMentorship(mentorshipId, userId, role);

    if (
      mentorship.status !== 'INTRO' &&
      mentorship.status !== 'ACTIVE' &&
      mentorship.status !== 'PAUSED'
    ) {
      throw new BadRequestException(
        `This mentorship cannot be cancelled from its current state '${mentorship.status}'.`,
      );
    }

    const actualCancelledBy: MentorshipRole =
      mentorship.mentor?.userId === userId ? 'mentor' : 'mentee';
    const now = new Date();

    const updated = await this.prisma.$transaction(async (tx) => {
      const cancelled = await tx.mentorship.update({
        where: { id: mentorshipId },
        data: {
          status: 'CANCELLED',
          cancellationReason: reason ?? null,
          endedAt: now,
        },
      });

      await tx.booking.updateMany({
        where: {
          mentorshipId,
          status: BookingStatus.SCHEDULED,
          scheduledAt: { gte: now },
        },
        data: {
          status: BookingStatus.CANCELLED,
          cancellationReason: reason ?? 'Mentorship cancelled',
          cancelledBy: actualCancelledBy,
          cancelledAt: now,
        },
      });

      return cancelled;
    });

    this.eventEmitter.emit('mentorship.cancelled', {
      mentorshipId: updated.id,
      menteeId: updated.menteeId,
      mentorId: updated.mentorId,
      reason,
      cancelledBy: actualCancelledBy,
    });

    return { data: updated };
  }

  async pauseMentorship(mentorshipId: string, userId: string) {
    const mentorship = await this.getMentorship(mentorshipId, userId, 'mentor');

    if (mentorship.mentor?.userId !== userId) {
      throw new ForbiddenException('Only the mentor can pause this mentorship');
    }

    if (mentorship.status !== 'ACTIVE') {
      throw new BadRequestException(
        `Cannot pause mentorship with status '${mentorship.status}'. Only ACTIVE mentorships can be paused.`,
      );
    }

    const updated = await this.prisma.mentorship.update({
      where: { id: mentorshipId },
      data: { status: 'PAUSED' },
    });

    this.eventEmitter.emit('mentorship.paused', {
      mentorshipId: updated.id,
      mentorId: updated.mentorId,
    });

    return { data: updated };
  }

  async resumeMentorship(mentorshipId: string, userId: string) {
    const mentorship = await this.getMentorship(mentorshipId, userId, 'mentor');

    if (mentorship.mentor?.userId !== userId) {
      throw new ForbiddenException(
        'Only the mentor can resume this mentorship',
      );
    }

    if (mentorship.status !== 'PAUSED') {
      throw new BadRequestException(
        `Cannot resume mentorship with status '${mentorship.status}'. Only PAUSED mentorships can be resumed.`,
      );
    }

    const updated = await this.prisma.mentorship.update({
      where: { id: mentorshipId },
      data: { status: 'ACTIVE' },
    });

    this.eventEmitter.emit('mentorship.resumed', {
      mentorshipId: updated.id,
      mentorId: updated.mentorId,
    });

    return { data: updated };
  }

  async getMyAssignedGoals(userId: string) {
    const mentorships = await this.prisma.mentorship.findMany({
      where: {
        menteeId: userId,
        status: {
          in: [
            MentorshipStatus.INTRO,
            MentorshipStatus.ACTIVE,
            MentorshipStatus.PAUSED,
            MentorshipStatus.COMPLETED,
          ],
        },
        goals: { some: {} },
      },
      include: {
        mentor: {
          select: {
            id: true,
            slug: true,
            fullName: true,
            title: true,
            company: true,
          },
        },
        plan: {
          select: { title: true },
        },
        goals: {
          orderBy: [{ isCompleted: 'asc' }, { createdAt: 'desc' }],
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return {
      data: mentorships.map((m) => ({
        mentorshipId: m.id,
        mentorshipStatus: m.status,
        planTitle: m.plan?.title || 'Mentorship Plan',
        mentor: m.mentor,
        goals: m.goals,
      })),
    };
  }

  async getMentorshipGoals(mentorshipId: string, userId: string) {
    const mentorship = await this.prisma.mentorship.findUnique({
      where: { id: mentorshipId },
      include: {
        mentor: { select: { userId: true } },
      },
    });

    if (!mentorship) {
      throw new NotFoundException('Mentorship not found');
    }

    if (
      mentorship.menteeId !== userId &&
      mentorship.mentor?.userId !== userId
    ) {
      throw new ForbiddenException(
        'You are not authorized to view goals for this mentorship',
      );
    }

    const goals = await this.prisma.mentorshipGoal.findMany({
      where: { mentorshipId },
      orderBy: [{ isCompleted: 'asc' }, { createdAt: 'desc' }],
    });

    return { data: goals };
  }

  async addMentorshipGoal(
    mentorshipId: string,
    userId: string,
    dto: CreateMentorshipGoalDto,
  ) {
    const mentorship = await this.prisma.mentorship.findUnique({
      where: { id: mentorshipId },
      include: {
        mentor: { select: { id: true, userId: true, fullName: true } },
      },
    });

    if (!mentorship) {
      throw new NotFoundException('Mentorship not found');
    }

    if (mentorship.mentor?.userId !== userId) {
      throw new ForbiddenException(
        'You are not authorized to add learning goals to this mentorship',
      );
    }

    if (!GOAL_EDITABLE_STATUSES.includes(mentorship.status)) {
      throw new BadRequestException(
        `Cannot add learning goals for a mentorship with status '${mentorship.status}'.`,
      );
    }

    const title = typeof dto.title === 'string' ? dto.title.trim() : '';
    if (!title) {
      throw new BadRequestException('Learning goal title cannot be empty');
    }

    const trimmedDescription =
      typeof dto.description === 'string' ? dto.description.trim() : '';
    const description = trimmedDescription || null;

    const created = await this.prisma.mentorshipGoal.create({
      data: {
        mentorshipId,
        mentorId: mentorship.mentorId,
        menteeId: mentorship.menteeId,
        title,
        description,
      },
    });

    this.eventEmitter.emit('mentorship.goal.assigned', {
      mentorshipId,
      goalId: created.id,
      menteeId: mentorship.menteeId,
      mentorName: mentorship.mentor.fullName,
      goalTitle: created.title,
    });

    return { data: created };
  }

  async toggleMentorshipGoal(
    mentorshipId: string,
    goalId: string,
    userId: string,
  ) {
    const mentorship = await this.prisma.mentorship.findUnique({
      where: { id: mentorshipId },
      include: {
        mentor: { select: { userId: true } },
      },
    });

    if (!mentorship) {
      throw new NotFoundException('Mentorship not found');
    }

    if (
      mentorship.menteeId !== userId &&
      mentorship.mentor?.userId !== userId
    ) {
      throw new ForbiddenException(
        'You are not authorized to update goals for this mentorship',
      );
    }

    const goal = await this.prisma.mentorshipGoal.findUnique({
      where: { id: goalId },
    });

    if (!goal || goal.mentorshipId !== mentorshipId) {
      throw new NotFoundException('Learning goal not found');
    }

    const nextIsCompleted = !goal.isCompleted;
    const updated = await this.prisma.mentorshipGoal.update({
      where: { id: goalId },
      data: {
        isCompleted: nextIsCompleted,
        completedAt: nextIsCompleted ? new Date() : null,
      },
    });

    return { data: updated };
  }

  async deleteMentorshipGoal(
    mentorshipId: string,
    goalId: string,
    userId: string,
  ) {
    const mentorship = await this.prisma.mentorship.findUnique({
      where: { id: mentorshipId },
      include: {
        mentor: { select: { userId: true } },
      },
    });

    if (!mentorship) {
      throw new NotFoundException('Mentorship not found');
    }

    if (mentorship.mentor?.userId !== userId) {
      throw new ForbiddenException(
        'You are not authorized to delete learning goals for this mentorship',
      );
    }

    const goal = await this.prisma.mentorshipGoal.findUnique({
      where: { id: goalId },
    });

    if (!goal || goal.mentorshipId !== mentorshipId) {
      throw new NotFoundException('Learning goal not found');
    }

    await this.prisma.mentorshipGoal.delete({
      where: { id: goalId },
    });

    return { message: 'Learning goal deleted' };
  }

  async updateMenteeGoals(
    mentorshipId: string,
    userId: string,
    goals: string[],
  ) {
    const mentorProfileId = await this.getMentorProfileId(userId);

    const mentorship = await this.prisma.mentorship.findUnique({
      where: { id: mentorshipId },
      include: {
        mentor: { select: { fullName: true } },
      },
    });

    if (!mentorship) {
      throw new NotFoundException(`Mentorship ${mentorshipId} not found`);
    }

    if (mentorship.mentorId !== mentorProfileId) {
      throw new ForbiddenException(
        'You are not authorized to update goals for this mentee',
      );
    }

    if (!GOAL_EDITABLE_STATUSES.includes(mentorship.status)) {
      throw new BadRequestException(
        `Cannot update learning goals for a mentorship with status '${mentorship.status}'.`,
      );
    }

    const cleanedGoals = Array.from(
      new Set(
        (goals || [])
          .map((g) => (typeof g === 'string' ? g.trim() : ''))
          .filter(Boolean),
      ),
    );

    const existingGoals = await this.prisma.mentorshipGoal.findMany({
      where: { mentorshipId },
    });

    const cleanedSet = new Set(cleanedGoals);
    const existingTitleSet = new Set(existingGoals.map((g) => g.title));

    const toDeleteIds = existingGoals
      .filter((g) => !cleanedSet.has(g.title))
      .map((g) => g.id);

    const toCreateTitles = cleanedGoals.filter(
      (title) => !existingTitleSet.has(title),
    );

    if (toDeleteIds.length > 0) {
      await this.prisma.mentorshipGoal.deleteMany({
        where: { id: { in: toDeleteIds } },
      });
    }

    if (toCreateTitles.length > 0) {
      await this.prisma.mentorshipGoal.createMany({
        data: toCreateTitles.map((title) => ({
          mentorshipId,
          mentorId: mentorship.mentorId,
          menteeId: mentorship.menteeId,
          title,
        })),
      });
    }

    const updatedGoals = await this.prisma.mentorshipGoal.findMany({
      where: { mentorshipId },
      orderBy: [{ isCompleted: 'asc' }, { createdAt: 'desc' }],
    });

    const goalTitles = updatedGoals.map((g) => g.title);
    const completedGoalTitles = updatedGoals
      .filter((g) => g.isCompleted)
      .map((g) => g.title);

    this.eventEmitter.emit('mentorship.goals.updated', {
      mentorshipId: mentorship.id,
      mentorId: mentorship.mentorId,
      menteeId: mentorship.menteeId,
      goals: goalTitles,
      completedGoals: completedGoalTitles,
    });

    return {
      message: 'Learning goals successfully updated for mentee',
      data: {
        goals: goalTitles,
        completedGoals: completedGoalTitles,
        items: updatedGoals,
      },
    };
  }

  /**
   * Hourly cron job to expire stale mentorship applications (PENDING > 14 days)
   * and unpaid INTRO mentorships (> 30 days with zero SUCCESS payments).
   */
  @Cron(CronExpression.EVERY_HOUR)
  async expireStaleMentorshipsAndApplications(): Promise<{
    expiredApplications: number;
    expiredMentorships: number;
  }> {
    const now = new Date();
    let expiredApplications = 0;
    let expiredMentorships = 0;

    try {
      // 1. Mark PENDING applications older than 14 days as WITHDRAWN and notify mentee
      const applicationCutoff = new Date(
        now.getTime() - APPLICATION_EXPIRY_DAYS * 24 * 60 * 60 * 1000,
      );

      const staleApplications =
        await this.prisma.mentorshipApplication.findMany({
          where: {
            status: MentorshipApplicationStatus.PENDING,
            createdAt: { lt: applicationCutoff },
          },
          select: {
            id: true,
            menteeId: true,
            mentorId: true,
            mentor: { select: { fullName: true } },
            plan: { select: { title: true } },
          },
        });

      for (const app of staleApplications) {
        const updated = await this.prisma.mentorshipApplication.updateMany({
          where: {
            id: app.id,
            status: MentorshipApplicationStatus.PENDING,
          },
          data: {
            status: MentorshipApplicationStatus.WITHDRAWN,
          },
        });

        if (updated.count > 0) {
          expiredApplications += 1;
          try {
            const mentorName = app.mentor?.fullName || 'the mentor';
            const planTitle = app.plan?.title || 'mentorship plan';
            await this.prisma.notification.create({
              data: {
                userId: app.menteeId,
                type: NotificationType.SYSTEM,
                title: 'Mentorship Application Expired',
                message: `Your application to ${mentorName} (${planTitle}) was automatically withdrawn after ${APPLICATION_EXPIRY_DAYS} days without a response.`,
                data: {
                  applicationId: app.id,
                  mentorId: app.mentorId,
                },
              },
            });
          } catch (notifErr: any) {
            this.logger.warn(
              `Failed to create expiry notification for application ${app.id}: ${notifErr?.message}`,
            );
          }
        }
      }

      // 2. Cancel unpaid INTRO mentorships older than 30 days (zero SUCCESS payments)
      const mentorshipCutoff = new Date(
        now.getTime() - UNPAID_INTRO_EXPIRY_DAYS * 24 * 60 * 60 * 1000,
      );

      const staleMentorships = await this.prisma.mentorship.findMany({
        where: {
          status: MentorshipStatus.INTRO,
          createdAt: { lt: mentorshipCutoff },
          payments: {
            none: {
              status: 'SUCCESS',
            },
          },
        },
        select: {
          id: true,
          menteeId: true,
          mentorId: true,
        },
      });

      for (const mentorship of staleMentorships) {
        const cancelledCount = await this.prisma.$transaction(async (tx) => {
          const result = await tx.mentorship.updateMany({
            where: {
              id: mentorship.id,
              status: MentorshipStatus.INTRO,
            },
            data: {
              status: MentorshipStatus.CANCELLED,
              cancellationReason: AUTO_EXPIRE_REASON,
              endedAt: now,
            },
          });

          if (result.count > 0) {
            await tx.booking.updateMany({
              where: {
                mentorshipId: mentorship.id,
                status: BookingStatus.SCHEDULED,
                scheduledAt: { gte: now },
              },
              data: {
                status: BookingStatus.CANCELLED,
                cancellationReason: AUTO_EXPIRE_REASON,
                cancelledBy: 'system',
                cancelledAt: now,
              },
            });
          }

          return result.count;
        });

        if (cancelledCount > 0) {
          expiredMentorships += 1;
          this.eventEmitter.emit('mentorship.cancelled', {
            mentorshipId: mentorship.id,
            menteeId: mentorship.menteeId,
            mentorId: mentorship.mentorId,
            reason: AUTO_EXPIRE_REASON,
            cancelledBy: 'system',
          });
        }
      }

      if (expiredApplications > 0 || expiredMentorships > 0) {
        this.logger.log(
          `Stale mentorship cleanup completed: withdrawnApplications=${expiredApplications}, cancelledUnpaidIntroMentorships=${expiredMentorships}`,
        );
      }
    } catch (err: any) {
      this.logger.error(
        `Error during expireStaleMentorshipsAndApplications cron: ${err?.message}`,
        err?.stack,
      );
    }

    return { expiredApplications, expiredMentorships };
  }
}
