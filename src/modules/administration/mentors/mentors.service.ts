import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { IsString, MaxLength, MinLength } from 'class-validator';
import { UserRole } from '@prisma/client';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { invalidateAuthUserCache } from '../../identity/auth/strategies/jwt.strategy';

export interface QueryMentorApplicationsDto {
  status?: string;
  q?: string;
  page?: number;
  limit?: number;
}

export class RejectMentorDto {
  @IsString()
  @MinLength(5, {
    message: 'Rejection reason must be at least 5 characters long',
  })
  @MaxLength(1000, {
    message: 'Rejection reason cannot exceed 1000 characters',
  })
  rejectionReason!: string;
}

@Injectable()
export class AdminMentorsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  async getMentorApplications(query: QueryMentorApplicationsDto) {
    const page = Math.max(Number(query.page) || 1, 1);
    const limit = Math.min(100, Math.max(Number(query.limit) || 10, 1));
    const skip = (page - 1) * limit;

    const where: Record<string, unknown> = {};

    if (query.status) {
      const statusUpper = query.status.toUpperCase();
      if (statusUpper === 'SUBMITTED' || statusUpper === 'PENDING') {
        where.onboardingStatus = { in: ['SUBMITTED', 'PENDING'] };
      } else if (statusUpper === 'COMPLETE' || statusUpper === 'VERIFIED') {
        where.OR = [{ onboardingStatus: 'COMPLETE' }, { isVerified: true }];
      } else {
        where.onboardingStatus = statusUpper;
      }
    }

    if (query.q) {
      const searchConditions = [
        { fullName: { contains: query.q, mode: 'insensitive' } },
        { title: { contains: query.q, mode: 'insensitive' } },
        { company: { contains: query.q, mode: 'insensitive' } },
        { user: { email: { contains: query.q, mode: 'insensitive' } } },
      ];
      if (where.OR) {
        where.AND = [{ OR: where.OR }, { OR: searchConditions }];
        delete where.OR;
      } else {
        where.OR = searchConditions;
      }
    }

    const [items, total] = await Promise.all([
      this.prisma.mentorProfile.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          user: {
            select: {
              id: true,
              email: true,
              createdAt: true,
              userSkills: {
                include: { skill: true },
              },
            },
          },
          mentorCategories: {
            include: { category: true },
          },
        },
      }),
      this.prisma.mentorProfile.count({ where }),
    ]);

    return {
      data: items,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async getMentorApplicationDetail(id: string) {
    const mentor = await this.prisma.mentorProfile.findUnique({
      where: { id },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            createdAt: true,
            userSkills: {
              include: { skill: true },
            },
          },
        },
        mentorCategories: {
          include: { category: true },
        },
        plans: true,
        reviews: true,
      },
    });

    if (!mentor) {
      throw new NotFoundException(`Mentor profile with ID '${id}' not found`);
    }

    return { data: mentor };
  }

  async approveMentorApplication(
    adminId: string,
    id: string,
    ipAddress?: string,
  ) {
    const mentor = await this.prisma.mentorProfile.findUnique({
      where: { id },
      include: { user: { select: { email: true, role: true } } },
    });

    if (!mentor) {
      throw new NotFoundException(`Mentor profile with ID '${id}' not found`);
    }

    if (mentor.onboardingStatus === 'INCOMPLETE') {
      throw new BadRequestException(
        'Cannot approve a mentor profile whose onboarding status is INCOMPLETE',
      );
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const updatedProfile = await tx.mentorProfile.update({
        where: { id },
        data: {
          isVerified: true,
          onboardingStatus: 'COMPLETE',
          rejectionReason: null,
        },
      });

      const userUpdateData: { isMentor: boolean; role?: UserRole } = {
        isMentor: true,
      };
      if (!mentor.user?.role || mentor.user.role === UserRole.MENTEE) {
        userUpdateData.role = UserRole.MENTOR;
      }

      await tx.user.update({
        where: { id: mentor.userId },
        data: userUpdateData,
      });

      await tx.adminAuditLog.create({
        data: {
          adminId,
          action: 'MENTOR_APPROVED',
          targetId: id,
          details: {
            mentorId: id,
            userId: mentor.userId,
            email: mentor.user?.email ?? null,
            fullName: updatedProfile.fullName,
          },
          ipAddress: ipAddress || null,
        },
      });

      return updatedProfile;
    });

    invalidateAuthUserCache(mentor.userId);

    this.eventEmitter.emit('mentor.application.approved', {
      mentorProfileId: updated.id,
      userId: updated.userId,
      adminId,
    });

    return { data: updated };
  }

  async rejectMentorApplication(
    adminId: string,
    id: string,
    dto: RejectMentorDto,
    ipAddress?: string,
  ) {
    if (!dto.rejectionReason || dto.rejectionReason.trim().length < 5) {
      throw new BadRequestException(
        'Rejection reason must be at least 5 characters long',
      );
    }

    const mentor = await this.prisma.mentorProfile.findUnique({
      where: { id },
      include: { user: { select: { email: true } } },
    });

    if (!mentor) {
      throw new NotFoundException(`Mentor profile with ID '${id}' not found`);
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const updatedProfile = await tx.mentorProfile.update({
        where: { id },
        data: {
          isVerified: false,
          onboardingStatus: 'REJECTED',
          rejectionReason: dto.rejectionReason.trim(),
        },
      });

      await tx.adminAuditLog.create({
        data: {
          adminId,
          action: 'MENTOR_REJECTED',
          targetId: id,
          details: {
            mentorId: id,
            userId: mentor.userId,
            email: mentor.user?.email ?? null,
            fullName: updatedProfile.fullName,
            reason: dto.rejectionReason.trim(),
          },
          ipAddress: ipAddress || null,
        },
      });

      return updatedProfile;
    });

    this.eventEmitter.emit('mentor.application.rejected', {
      mentorProfileId: updated.id,
      userId: updated.userId,
      reason: dto.rejectionReason.trim(),
      adminId,
    });

    return { data: updated };
  }
}
