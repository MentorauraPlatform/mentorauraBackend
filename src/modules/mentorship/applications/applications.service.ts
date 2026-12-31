import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { CreateMentorshipApplicationDto } from './dto/create-application.dto';
import {
  MentorshipApplication,
  MentorshipApplicationStatus,
} from '@prisma/client';

@Injectable()
export class ApplicationsService {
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

  async applyToPlan(menteeId: string, dto: CreateMentorshipApplicationDto) {
    const plan = await this.prisma.plan.findUnique({
      where: { id: dto.planId },
      include: {
        mentor: {
          include: {
            user: { select: { id: true, isActive: true } },
          },
        },
      },
    });

    if (!plan) {
      throw new NotFoundException('Plan not found');
    }

    if (!plan.isActive) {
      throw new BadRequestException('Plan is not active');
    }

    if (
      !plan.mentor ||
      !plan.mentor.isVerified ||
      plan.mentor.onboardingStatus !== 'COMPLETE' ||
      !plan.mentor.user?.isActive
    ) {
      throw new BadRequestException('Mentor is not available for applications');
    }

    if (plan.mentor.userId === menteeId) {
      throw new BadRequestException(
        'You cannot apply to your own mentorship plan',
      );
    }

    const existingApp: MentorshipApplication | null =
      await this.prisma.mentorshipApplication.findFirst({
        where: {
          menteeId,
          mentorId: plan.mentorId,
          status: MentorshipApplicationStatus.PENDING,
        },
      });

    if (existingApp) {
      throw new ConflictException(
        'You already have a pending application with this mentor.',
      );
    }

    const existingMentorship = await this.prisma.mentorship.findFirst({
      where: {
        menteeId,
        mentorId: plan.mentorId,
        status: { in: ['INTRO', 'ACTIVE', 'PAUSED'] },
      },
    });

    if (existingMentorship) {
      throw new ConflictException(
        existingMentorship.status === 'INTRO'
          ? 'You already have an accepted mentorship awaiting intro call or activation with this mentor.'
          : 'You already have an active mentorship with this mentor.',
      );
    }

    const application = await this.prisma.mentorshipApplication.create({
      data: {
        menteeId,
        mentorId: plan.mentorId,
        planId: dto.planId,
        message: dto.message,
      },
      include: {
        mentee: { select: { id: true, email: true } },
        mentor: { select: { id: true, fullName: true } },
        plan: {
          select: { id: true, title: true, priceAmount: true, currency: true },
        },
      },
    });

    this.eventEmitter.emit('mentorship.application.submitted', {
      applicationId: application.id,
      menteeId,
      mentorId: plan.mentorId,
      planId: dto.planId,
    });

    return { data: application };
  }

  async getMyApplications(menteeId: string) {
    const applications = await this.prisma.mentorshipApplication.findMany({
      where: { menteeId },
      include: {
        mentor: {
          select: { id: true, fullName: true, title: true, company: true },
        },
        plan: {
          select: { id: true, title: true, priceAmount: true, currency: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    const menteeMentorships = await this.prisma.mentorship.findMany({
      where: { menteeId },
      select: { id: true, mentorId: true, planId: true, status: true },
    });

    return {
      data: applications.map((app) => {
        const matchingMentorship = menteeMentorships.find(
          (m) => m.mentorId === app.mentorId && m.planId === app.planId,
        );
        return {
          ...app,
          mentorshipId: matchingMentorship?.id,
          mentorshipStatus: matchingMentorship?.status,
          plan: app.plan
            ? { ...app.plan, priceAmount: Number(app.plan.priceAmount) }
            : app.plan,
        };
      }),
    };
  }

  async getMentorApplications(userId: string) {
    const mentorProfileId = await this.getMentorProfileId(userId);

    const applications = await this.prisma.mentorshipApplication.findMany({
      where: { mentorId: mentorProfileId },
      include: {
        mentee: {
          select: {
            id: true,
            email: true,
            menteeProfile: {
              select: {
                fullName: true,
                avatarUrl: true,
                headline: true,
                goals: true,
              },
            },
          },
        },
        plan: {
          select: { id: true, title: true, priceAmount: true, currency: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return {
      data: applications.map((app) => ({
        ...app,
        plan: app.plan
          ? { ...app.plan, priceAmount: Number(app.plan.priceAmount) }
          : app.plan,
      })),
    };
  }

  async acceptApplication(userId: string, applicationId: string) {
    const mentorProfileId = await this.getMentorProfileId(userId);

    const application = await this.prisma.mentorshipApplication.findUnique({
      where: { id: applicationId },
      include: { plan: true },
    });

    if (!application) {
      throw new NotFoundException('Application not found');
    }

    if (application.mentorId !== mentorProfileId) {
      throw new ForbiddenException(
        'You are not authorized to accept this application',
      );
    }

    if (application.status !== MentorshipApplicationStatus.PENDING) {
      throw new BadRequestException('Application is not in pending status');
    }

    const { accepted, mentorship } = await this.prisma.$transaction(
      async (tx) => {
        const updatedResult = await tx.mentorshipApplication.updateMany({
          where: {
            id: applicationId,
            mentorId: mentorProfileId,
            status: MentorshipApplicationStatus.PENDING,
          },
          data: { status: MentorshipApplicationStatus.ACCEPTED },
        });

        if (updatedResult.count !== 1) {
          throw new ConflictException(
            'Application is no longer in pending status',
          );
        }

        const acceptedApp = await tx.mentorshipApplication.findUniqueOrThrow({
          where: { id: applicationId },
        });

        const newMentorship = await tx.mentorship.create({
          data: {
            menteeId: application.menteeId,
            mentorId: application.mentorId,
            planId: application.planId,
            status: 'INTRO',
          },
        });

        return { accepted: acceptedApp, mentorship: newMentorship };
      },
    );

    this.eventEmitter.emit('mentorship.application.accepted', {
      applicationId: accepted.id,
      mentorshipId: mentorship.id,
      menteeId: application.menteeId,
      mentorId: application.mentorId,
      planId: application.planId,
    });

    return { data: accepted };
  }

  async rejectApplication(
    userId: string,
    applicationId: string,
    reason?: string,
  ) {
    const mentorProfileId = await this.getMentorProfileId(userId);

    const application = await this.prisma.mentorshipApplication.findUnique({
      where: { id: applicationId },
    });

    if (!application) {
      throw new NotFoundException('Application not found');
    }

    if (application.mentorId !== mentorProfileId) {
      throw new ForbiddenException(
        'You are not authorized to reject this application',
      );
    }

    if (application.status !== MentorshipApplicationStatus.PENDING) {
      throw new BadRequestException('Application is not in pending status');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const res = await tx.mentorshipApplication.updateMany({
        where: {
          id: applicationId,
          mentorId: mentorProfileId,
          status: MentorshipApplicationStatus.PENDING,
        },
        data: { status: MentorshipApplicationStatus.REJECTED },
      });

      if (res.count !== 1) {
        throw new ConflictException(
          'Application is no longer in pending status',
        );
      }

      return tx.mentorshipApplication.findUniqueOrThrow({
        where: { id: applicationId },
      });
    });

    const trimmedReason = reason?.trim();

    this.eventEmitter.emit('mentorship.application.rejected', {
      applicationId: updated.id,
      menteeId: application.menteeId,
      mentorId: application.mentorId,
      ...(trimmedReason ? { reason: trimmedReason } : {}),
    });

    return { data: updated };
  }

  async withdrawApplication(menteeId: string, applicationId: string) {
    const application = await this.prisma.mentorshipApplication.findUnique({
      where: { id: applicationId },
    });

    if (!application) {
      throw new NotFoundException('Application not found');
    }

    if (application.menteeId !== menteeId) {
      throw new ForbiddenException(
        'You are not authorized to withdraw this application',
      );
    }

    if (application.status !== MentorshipApplicationStatus.PENDING) {
      throw new BadRequestException('Application is not in pending status');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const res = await tx.mentorshipApplication.updateMany({
        where: {
          id: applicationId,
          menteeId,
          status: MentorshipApplicationStatus.PENDING,
        },
        data: { status: MentorshipApplicationStatus.WITHDRAWN },
      });

      if (res.count !== 1) {
        throw new ConflictException(
          'Application is no longer in pending status',
        );
      }

      return tx.mentorshipApplication.findUniqueOrThrow({
        where: { id: applicationId },
      });
    });

    this.eventEmitter.emit('mentorship.application.withdrawn', {
      applicationId: updated.id,
      menteeId,
    });

    return { data: updated };
  }
}
