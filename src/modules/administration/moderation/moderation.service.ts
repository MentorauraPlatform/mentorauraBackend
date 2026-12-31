import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';
import {
  ModerationStatus,
  ModerationTargetType,
  Prisma,
  UserRole,
} from '@prisma/client';
import { invalidateAuthUserCache } from '../../identity/auth/strategies/jwt.strategy';

export interface GetReportsFilter {
  page?: number;
  limit?: number;
  status?: ModerationStatus;
  targetType?: ModerationTargetType;
}

export interface CreateReportDto {
  targetType: ModerationTargetType;
  targetId: string;
  reason: string;
  details?: string;
}

export interface ModerationActionDto {
  action: 'DELETE_CONTENT' | 'SUSPEND_USER' | 'DISMISS' | 'WARN_USER';
  notes?: string;
}

@Injectable()
export class ModerationService {
  constructor(private readonly prisma: PrismaService) {}

  async getReports(filter: GetReportsFilter) {
    const page = Math.max(1, Number(filter.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(filter.limit) || 20));
    const skip = (page - 1) * limit;

    const where: Prisma.ModerationReportWhereInput = {};

    if (filter.status) {
      where.status = filter.status;
    }

    if (filter.targetType) {
      where.targetType = filter.targetType;
    }

    const [reports, total] = await Promise.all([
      this.prisma.moderationReport.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          reporter: {
            select: {
              id: true,
              email: true,
              role: true,
              menteeProfile: { select: { fullName: true, avatarUrl: true } },
              mentorProfile: { select: { fullName: true } },
            },
          },
        },
      }),
      this.prisma.moderationReport.count({ where }),
    ]);

    // Batch-fetch targets by type (eliminates N+1 queries)
    const messageIds = reports
      .filter((r) => r.targetType === ModerationTargetType.MESSAGE)
      .map((r) => r.targetId);
    const userIds = reports
      .filter((r) => r.targetType === ModerationTargetType.USER_PROFILE)
      .map((r) => r.targetId);
    const reviewIds = reports
      .filter((r) => r.targetType === ModerationTargetType.REVIEW)
      .map((r) => r.targetId);

    const [messages, users, reviews] = await Promise.all([
      messageIds.length > 0
        ? this.prisma.message.findMany({
            where: { id: { in: messageIds } },
            include: {
              sender: {
                select: {
                  id: true,
                  email: true,
                  role: true,
                  menteeProfile: {
                    select: { fullName: true, avatarUrl: true },
                  },
                  mentorProfile: { select: { fullName: true } },
                },
              },
            },
          })
        : Promise.resolve([]),
      userIds.length > 0
        ? this.prisma.user.findMany({
            where: { id: { in: userIds } },
            select: {
              id: true,
              email: true,
              role: true,
              isActive: true,
              mentorProfile: {
                select: {
                  id: true,
                  fullName: true,
                  headline: true,
                  bio: true,
                  isVerified: true,
                },
              },
              menteeProfile: {
                select: {
                  id: true,
                  fullName: true,
                  avatarUrl: true,
                  headline: true,
                },
              },
            },
          })
        : Promise.resolve([]),
      reviewIds.length > 0
        ? this.prisma.review.findMany({
            where: { id: { in: reviewIds } },
            include: {
              reviewer: {
                select: {
                  id: true,
                  email: true,
                  menteeProfile: {
                    select: { fullName: true, avatarUrl: true },
                  },
                },
              },
            },
          })
        : Promise.resolve([]),
    ]);

    const messageMap = new Map(messages.map((m) => [m.id, m] as const));
    const userMap = new Map(users.map((u) => [u.id, u] as const));
    const reviewMap = new Map(reviews.map((r) => [r.id, r] as const));

    const hydrated = reports.map((report) => {
      let targetPreview: any = null;

      if (report.targetType === ModerationTargetType.MESSAGE) {
        const msg = messageMap.get(report.targetId);
        if (msg) {
          const senderName =
            msg.sender.mentorProfile?.fullName ||
            msg.sender.menteeProfile?.fullName ||
            msg.sender.email;
          targetPreview = {
            type: 'MESSAGE',
            id: msg.id,
            content: msg.content,
            createdAt: msg.createdAt,
            sender: {
              id: msg.sender.id,
              name: senderName,
              email: msg.sender.email,
              avatarUrl: msg.sender.menteeProfile?.avatarUrl || null,
            },
          };
        }
      } else if (report.targetType === ModerationTargetType.USER_PROFILE) {
        const user = userMap.get(report.targetId);
        if (user) {
          const name =
            user.mentorProfile?.fullName ||
            user.menteeProfile?.fullName ||
            user.email;
          targetPreview = {
            type: 'USER_PROFILE',
            id: user.id,
            name,
            email: user.email,
            avatarUrl: user.menteeProfile?.avatarUrl || null,
            role: user.role,
            isActive: user.isActive,
            headline:
              user.mentorProfile?.headline || user.menteeProfile?.headline,
            bio: user.mentorProfile?.bio,
          };
        }
      } else if (report.targetType === ModerationTargetType.REVIEW) {
        const review = reviewMap.get(report.targetId);
        if (review) {
          targetPreview = {
            type: 'REVIEW',
            id: review.id,
            rating: review.rating,
            comment: review.comment,
            author: {
              id: review.reviewer.id,
              name:
                review.reviewer.menteeProfile?.fullName ||
                review.reviewer.email,
              avatarUrl: review.reviewer.menteeProfile?.avatarUrl || null,
            },
          };
        }
      }

      const reporterName =
        report.reporter?.mentorProfile?.fullName ||
        report.reporter?.menteeProfile?.fullName ||
        report.reporter?.email ||
        'Unknown';

      return {
        ...report,
        reporter: {
          id: report.reporterId,
          name: reporterName,
          email: report.reporter?.email,
          avatarUrl: report.reporter?.menteeProfile?.avatarUrl || null,
        },
        targetPreview,
      };
    });

    return {
      data: hydrated,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async getStats() {
    const [
      total,
      pending,
      actionTaken,
      dismissed,
      byMessage,
      byProfile,
      byReview,
    ] = await Promise.all([
      this.prisma.moderationReport.count(),
      this.prisma.moderationReport.count({
        where: { status: ModerationStatus.PENDING },
      }),
      this.prisma.moderationReport.count({
        where: { status: ModerationStatus.ACTION_TAKEN },
      }),
      this.prisma.moderationReport.count({
        where: { status: ModerationStatus.DISMISSED },
      }),
      this.prisma.moderationReport.count({
        where: { targetType: ModerationTargetType.MESSAGE },
      }),
      this.prisma.moderationReport.count({
        where: { targetType: ModerationTargetType.USER_PROFILE },
      }),
      this.prisma.moderationReport.count({
        where: { targetType: ModerationTargetType.REVIEW },
      }),
    ]);

    return {
      total,
      pending,
      actionTaken,
      dismissed,
      breakdown: {
        messages: byMessage,
        profiles: byProfile,
        reviews: byReview,
      },
    };
  }

  async createReport(reporterId: string, dto: CreateReportDto) {
    if (!dto.targetType || !dto.targetId || !dto.reason || !dto.reason.trim()) {
      throw new BadRequestException(
        'Target type, target ID, and reason are required',
      );
    }

    // Verify target exists
    if (dto.targetType === ModerationTargetType.MESSAGE) {
      const msg = await this.prisma.message.findUnique({
        where: { id: dto.targetId },
        select: { id: true },
      });
      if (!msg) throw new NotFoundException('Reported message not found');
    } else if (dto.targetType === ModerationTargetType.USER_PROFILE) {
      const user = await this.prisma.user.findUnique({
        where: { id: dto.targetId },
        select: { id: true },
      });
      if (!user) throw new NotFoundException('Reported user not found');
    } else if (dto.targetType === ModerationTargetType.REVIEW) {
      const review = await this.prisma.review.findUnique({
        where: { id: dto.targetId },
        select: { id: true },
      });
      if (!review) throw new NotFoundException('Reported review not found');
    }

    // Prevent duplicate PENDING reports by the same reporter for the same target
    const existingPending = await this.prisma.moderationReport.findFirst({
      where: {
        reporterId,
        targetType: dto.targetType,
        targetId: dto.targetId,
        status: ModerationStatus.PENDING,
      },
      select: { id: true },
    });

    if (existingPending) {
      throw new ConflictException(
        'You already have a pending moderation report for this item',
      );
    }

    const report = await this.prisma.moderationReport.create({
      data: {
        reporterId,
        targetType: dto.targetType,
        targetId: dto.targetId,
        reason: dto.reason.trim(),
        details: dto.details || null,
        status: ModerationStatus.PENDING,
      },
      include: {
        reporter: {
          select: { id: true, email: true },
        },
      },
    });

    return report;
  }

  async takeAction(
    adminId: string,
    reportId: string,
    dto: ModerationActionDto,
    ipAddress?: string,
  ) {
    const report = await this.prisma.moderationReport.findUnique({
      where: { id: reportId },
    });

    if (!report) {
      throw new NotFoundException(
        `Moderation report with ID ${reportId} not found`,
      );
    }

    const newStatus =
      dto.action === 'DISMISS'
        ? ModerationStatus.DISMISSED
        : ModerationStatus.ACTION_TAKEN;

    let suspendedUserId: string | null = null;

    await this.prisma.$transaction(async (tx) => {
      if (dto.action === 'DELETE_CONTENT') {
        if (report.targetType === ModerationTargetType.MESSAGE) {
          await tx.message.deleteMany({ where: { id: report.targetId } });
        } else if (report.targetType === ModerationTargetType.REVIEW) {
          const review = await tx.review.findUnique({
            where: { id: report.targetId },
            select: { id: true, mentorId: true },
          });
          if (review) {
            await tx.$queryRaw`SELECT id FROM mentor_profiles WHERE id = ${review.mentorId}::uuid FOR UPDATE`;
            await tx.review.delete({ where: { id: review.id } });

            const agg = await tx.review.aggregate({
              where: { mentorId: review.mentorId },
              _avg: { rating: true },
              _count: { _all: true },
            });
            const newCount = agg._count._all;
            const newAvg =
              newCount > 0 && agg._avg.rating !== null
                ? Number(agg._avg.rating.toFixed(1))
                : 0.0;

            await tx.mentorProfile.update({
              where: { id: review.mentorId },
              data: {
                ratingAvg: newAvg,
                reviewCount: newCount,
              },
            });
          }
        }
      } else if (dto.action === 'SUSPEND_USER') {
        let userIdToSuspend = report.targetId;

        if (report.targetType === ModerationTargetType.MESSAGE) {
          const msg = await tx.message.findUnique({
            where: { id: report.targetId },
            select: { senderId: true },
          });
          if (msg) userIdToSuspend = msg.senderId;
        } else if (report.targetType === ModerationTargetType.REVIEW) {
          const rev = await tx.review.findUnique({
            where: { id: report.targetId },
            select: { reviewerId: true },
          });
          if (rev) userIdToSuspend = rev.reviewerId;
        }

        if (userIdToSuspend === adminId) {
          throw new BadRequestException(
            'Admins cannot suspend their own account',
          );
        }

        const targetUser = await tx.user.findUnique({
          where: { id: userIdToSuspend },
          select: { role: true },
        });
        if (targetUser?.role === UserRole.SUPER_ADMIN) {
          throw new ForbiddenException('Cannot suspend a SUPER_ADMIN account');
        }
        if (targetUser?.role === UserRole.ADMIN) {
          const caller = await tx.user.findUnique({
            where: { id: adminId },
            select: { role: true },
          });
          if (caller?.role !== UserRole.SUPER_ADMIN) {
            throw new ForbiddenException(
              'Only a SUPER_ADMIN can suspend an ADMIN account',
            );
          }
        }

        await tx.user.updateMany({
          where: { id: userIdToSuspend },
          data: { isActive: false },
        });
        suspendedUserId = userIdToSuspend;
      }

      await tx.moderationReport.update({
        where: { id: reportId },
        data: {
          status: newStatus,
          actionTaken: dto.action,
          notes: dto.notes || null,
          resolvedAt: new Date(),
        },
      });

      await tx.adminAuditLog.create({
        data: {
          adminId,
          action: `MODERATION_${dto.action}`,
          targetId: report.targetId,
          details: {
            targetType: report.targetType,
            reportId,
            action: dto.action,
            notes: dto.notes,
          },
          ipAddress: ipAddress || null,
        },
      });
    });

    if (suspendedUserId) {
      invalidateAuthUserCache(suspendedUserId);
    }

    return {
      message: `Moderation action ${dto.action} successfully applied`,
      status: newStatus,
    };
  }
}
