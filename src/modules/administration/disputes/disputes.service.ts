import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';
import {
  DisputeStatus,
  DisputeReason,
  NotificationType,
  Prisma,
} from '@prisma/client';

export interface GetDisputesFilter {
  page?: number;
  limit?: number;
  status?: DisputeStatus;
  reason?: DisputeReason;
  search?: string;
}

export interface CreateDisputeDto {
  title: string;
  description: string;
  reason: DisputeReason;
  bookingId?: string;
  mentorshipId?: string;
  targetUserId?: string;
}

export interface ResolveDisputeDto {
  status: DisputeStatus;
  resolutionNotes: string;
  refundAmount?: number;
}

@Injectable()
export class DisputesService {
  constructor(private readonly prisma: PrismaService) {}

  async getDisputes(filter: GetDisputesFilter) {
    const page = Math.max(1, Number(filter.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(filter.limit) || 20));
    const skip = (page - 1) * limit;

    const where: Prisma.DisputeWhereInput = {};

    if (filter.status) {
      where.status = filter.status;
    }

    if (filter.reason) {
      where.reason = filter.reason;
    }

    if (filter.search) {
      where.OR = [
        { title: { contains: filter.search, mode: 'insensitive' } },
        { description: { contains: filter.search, mode: 'insensitive' } },
        {
          raisedBy: {
            OR: [
              { email: { contains: filter.search, mode: 'insensitive' } },
              {
                menteeProfile: {
                  fullName: { contains: filter.search, mode: 'insensitive' },
                },
              },
              {
                mentorProfile: {
                  fullName: { contains: filter.search, mode: 'insensitive' },
                },
              },
            ],
          },
        },
      ];
    }

    const [disputes, total] = await Promise.all([
      this.prisma.dispute.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          raisedBy: {
            select: {
              id: true,
              email: true,
              role: true,
              menteeProfile: { select: { fullName: true, avatarUrl: true } },
              mentorProfile: { select: { fullName: true } },
            },
          },
          targetUser: {
            select: {
              id: true,
              email: true,
              role: true,
              menteeProfile: { select: { fullName: true, avatarUrl: true } },
              mentorProfile: { select: { fullName: true } },
            },
          },
          booking: {
            select: {
              id: true,
              scheduledAt: true,
              durationMinutes: true,
              status: true,
            },
          },
          mentorship: {
            select: {
              id: true,
              status: true,
              plan: {
                select: {
                  title: true,
                },
              },
            },
          },
        },
      }),
      this.prisma.dispute.count({ where }),
    ]);

    const formatted = disputes.map((d) => {
      const raisedByName =
        d.raisedBy?.mentorProfile?.fullName ||
        d.raisedBy?.menteeProfile?.fullName ||
        d.raisedBy?.email ||
        'Unknown';
      const raisedByAvatar = d.raisedBy?.menteeProfile?.avatarUrl || null;

      const targetUserName = d.targetUser
        ? d.targetUser.mentorProfile?.fullName ||
          d.targetUser.menteeProfile?.fullName ||
          d.targetUser.email
        : null;
      const targetUserAvatar = d.targetUser
        ? d.targetUser.menteeProfile?.avatarUrl || null
        : null;

      return {
        ...d,
        raisedBy: {
          id: d.raisedById,
          name: raisedByName,
          email: d.raisedBy?.email,
          avatarUrl: raisedByAvatar,
          role: d.raisedBy?.role,
        },
        targetUser: d.targetUser
          ? {
              id: d.targetUserId,
              name: targetUserName,
              email: d.targetUser.email,
              avatarUrl: targetUserAvatar,
              role: d.targetUser.role,
            }
          : null,
        refundAmount: d.refundAmount ? Number(d.refundAmount) : null,
      };
    });

    return {
      data: formatted,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async getDisputeById(id: string) {
    const dispute = await this.prisma.dispute.findUnique({
      where: { id },
      include: {
        raisedBy: {
          select: {
            id: true,
            email: true,
            role: true,
            menteeProfile: { select: { fullName: true, avatarUrl: true } },
            mentorProfile: { select: { fullName: true } },
          },
        },
        targetUser: {
          select: {
            id: true,
            email: true,
            role: true,
            menteeProfile: { select: { fullName: true, avatarUrl: true } },
            mentorProfile: { select: { fullName: true } },
          },
        },
        booking: {
          include: {
            mentor: { select: { id: true, fullName: true } },
          },
        },
        mentorship: {
          include: {
            plan: true,
            payments: true,
          },
        },
      },
    });

    if (!dispute) {
      throw new NotFoundException(`Dispute with ID ${id} not found`);
    }

    const raisedByName =
      dispute.raisedBy?.mentorProfile?.fullName ||
      dispute.raisedBy?.menteeProfile?.fullName ||
      dispute.raisedBy?.email ||
      'Unknown';
    const targetUserName = dispute.targetUser
      ? dispute.targetUser.mentorProfile?.fullName ||
        dispute.targetUser.menteeProfile?.fullName ||
        dispute.targetUser.email
      : null;

    return {
      ...dispute,
      raisedBy: {
        id: dispute.raisedById,
        name: raisedByName,
        email: dispute.raisedBy?.email,
        avatarUrl: dispute.raisedBy?.menteeProfile?.avatarUrl || null,
        role: dispute.raisedBy?.role,
      },
      targetUser: dispute.targetUser
        ? {
            id: dispute.targetUserId,
            name: targetUserName,
            email: dispute.targetUser.email,
            avatarUrl: dispute.targetUser.menteeProfile?.avatarUrl || null,
            role: dispute.targetUser.role,
          }
        : null,
      refundAmount: dispute.refundAmount ? Number(dispute.refundAmount) : null,
      mentorship: dispute.mentorship
        ? {
            ...dispute.mentorship,
            payments: dispute.mentorship.payments.map((p) => ({
              ...p,
              amount: Number(p.amount),
            })),
          }
        : null,
    };
  }

  async getDisputeStats() {
    const [total, open, underReview, resolvedRefunded, resolvedRejected] =
      await Promise.all([
        this.prisma.dispute.count(),
        this.prisma.dispute.count({ where: { status: DisputeStatus.OPEN } }),
        this.prisma.dispute.count({
          where: { status: DisputeStatus.UNDER_REVIEW },
        }),
        this.prisma.dispute.count({
          where: { status: DisputeStatus.RESOLVED_REFUNDED },
        }),
        this.prisma.dispute.count({
          where: { status: DisputeStatus.RESOLVED_REJECTED },
        }),
      ]);

    return {
      total,
      open,
      underReview,
      resolvedRefunded,
      resolvedRejected,
      closed: total - (open + underReview),
    };
  }

  async createDispute(userId: string, dto: CreateDisputeDto) {
    if (!dto.title?.trim() || !dto.description?.trim()) {
      throw new BadRequestException('Title and description are required');
    }

    let resolvedTargetUserId = dto.targetUserId;
    let resolvedMentorshipId = dto.mentorshipId || null;

    // Verify caller is actually a party to the referenced booking (prevents IDOR)
    if (dto.bookingId) {
      const booking = await this.prisma.booking.findUnique({
        where: { id: dto.bookingId },
        include: { mentor: { select: { userId: true } } },
      });

      if (!booking) {
        throw new NotFoundException(
          `Booking with ID ${dto.bookingId} not found`,
        );
      }

      const isMentee = booking.menteeId === userId;
      const isMentor = booking.mentor.userId === userId;
      if (!isMentee && !isMentor) {
        throw new ForbiddenException(
          'You are not authorized to open a dispute for a booking you are not part of',
        );
      }

      if (dto.mentorshipId && booking.mentorshipId !== dto.mentorshipId) {
        throw new BadRequestException(
          'Referenced booking does not belong to the specified mentorship',
        );
      }

      resolvedMentorshipId = booking.mentorshipId;
      const otherPartyId = isMentee ? booking.mentor.userId : booking.menteeId;
      if (resolvedTargetUserId && resolvedTargetUserId !== otherPartyId) {
        throw new ForbiddenException(
          'Target user must be the other party to this booking',
        );
      }
      resolvedTargetUserId = otherPartyId;
    }

    // Verify caller is actually a party to the referenced mentorship (prevents IDOR)
    if (dto.mentorshipId) {
      const mentorship = await this.prisma.mentorship.findUnique({
        where: { id: dto.mentorshipId },
        include: { mentor: { select: { userId: true } } },
      });

      if (!mentorship) {
        throw new NotFoundException(
          `Mentorship with ID ${dto.mentorshipId} not found`,
        );
      }

      const isMentee = mentorship.menteeId === userId;
      const isMentor = mentorship.mentor.userId === userId;
      if (!isMentee && !isMentor) {
        throw new ForbiddenException(
          'You are not authorized to open a dispute for a mentorship you are not part of',
        );
      }

      const otherPartyId = isMentee
        ? mentorship.mentor.userId
        : mentorship.menteeId;
      if (resolvedTargetUserId && resolvedTargetUserId !== otherPartyId) {
        throw new ForbiddenException(
          'Target user must be the other party to this mentorship',
        );
      }
      resolvedTargetUserId = otherPartyId;
    }

    const dispute = await this.prisma.dispute.create({
      data: {
        raisedById: userId,
        targetUserId: resolvedTargetUserId || null,
        bookingId: dto.bookingId || null,
        mentorshipId: resolvedMentorshipId,
        title: dto.title.trim(),
        description: dto.description.trim(),
        reason: dto.reason || DisputeReason.OTHER,
        status: DisputeStatus.OPEN,
      },
      include: {
        raisedBy: {
          select: { id: true, email: true },
        },
      },
    });

    return dispute;
  }

  async resolveDispute(
    adminId: string,
    id: string,
    dto: ResolveDisputeDto,
    ipAddress?: string,
  ) {
    if (
      dto.refundAmount !== undefined &&
      (!Number.isInteger(dto.refundAmount) || dto.refundAmount < 0)
    ) {
      throw new BadRequestException(
        'Refund amount must be a non-negative whole integer',
      );
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const dispute = await tx.dispute.findUnique({
        where: { id },
        include: {
          booking: {
            select: { id: true, mentorshipId: true },
          },
        },
      });

      if (!dispute) {
        throw new NotFoundException(`Dispute with ID ${id} not found`);
      }

      if (
        dispute.status !== DisputeStatus.OPEN &&
        dispute.status !== DisputeStatus.UNDER_REVIEW
      ) {
        throw new BadRequestException(
          `Cannot resolve dispute: dispute is already in terminal status '${dispute.status}'`,
        );
      }

      const resolvedAt = new Date();
      const updateResult = await tx.dispute.updateMany({
        where: {
          id,
          status: { in: [DisputeStatus.OPEN, DisputeStatus.UNDER_REVIEW] },
        },
        data: {
          status: dto.status,
          resolutionNotes: dto.resolutionNotes,
          refundAmount:
            dto.refundAmount !== undefined ? BigInt(dto.refundAmount) : null,
          resolvedAt,
        },
      });

      if (updateResult.count !== 1) {
        throw new BadRequestException(
          'Dispute has already been resolved or closed',
        );
      }

      let refundedPaymentsCount = 0;

      // If refunded, cancel booking (if any) and mark mentorship's SUCCESS payment(s) as REFUNDED
      if (dto.status === DisputeStatus.RESOLVED_REFUNDED) {
        if (dispute.bookingId) {
          await tx.booking.update({
            where: { id: dispute.bookingId },
            data: { status: 'CANCELLED' },
          });
        }

        const mentorshipIdToRefund =
          dispute.mentorshipId || dispute.booking?.mentorshipId || null;

        if (mentorshipIdToRefund) {
          const paymentRefundRes = await tx.payment.updateMany({
            where: {
              mentorshipId: mentorshipIdToRefund,
              status: 'SUCCESS',
            },
            data: {
              status: 'REFUNDED',
            },
          });
          refundedPaymentsCount = paymentRefundRes.count;
        }
      }

      // Notify dispute parties with DISPUTE_UPDATE notification
      const partyIds = new Set<string>([dispute.raisedById]);
      if (dispute.targetUserId) {
        partyIds.add(dispute.targetUserId);
      }

      const statusLabel = dto.status.replace(/_/g, ' ');
      await tx.notification.createMany({
        data: Array.from(partyIds).map((uid) => ({
          userId: uid,
          type: NotificationType.DISPUTE_UPDATE,
          title: `Dispute Update: ${statusLabel}`,
          message: `Dispute "${dispute.title}" has been updated to ${statusLabel}.${dto.resolutionNotes ? ` Notes: ${dto.resolutionNotes}` : ''}`,
          data: {
            disputeId: dispute.id,
            status: dto.status,
            refundAmount: dto.refundAmount ?? null,
          },
          isRead: false,
        })),
      });

      // Record audit log
      await tx.adminAuditLog.create({
        data: {
          adminId,
          action: `DISPUTE_${dto.status}`,
          targetId: id,
          details: {
            targetType: 'DISPUTE',
            resolutionNotes: dto.resolutionNotes,
            refundAmount: dto.refundAmount ?? null,
            refundedPaymentsCount,
            previousStatus: dispute.status,
            newStatus: dto.status,
          },
          ipAddress: ipAddress || '127.0.0.1',
        },
      });

      return tx.dispute.findUniqueOrThrow({ where: { id } });
    });

    return {
      message: `Dispute status updated to ${dto.status}`,
      dispute: {
        ...updated,
        refundAmount: updated.refundAmount
          ? Number(updated.refundAmount)
          : null,
      },
    };
  }
}
