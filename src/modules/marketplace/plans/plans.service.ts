import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { Plan, MentorshipApplicationStatus } from '@prisma/client';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { CreatePlanDto } from './dto/create-plan.dto';
import { UpdatePlanDto } from './dto/update-plan.dto';

@Injectable()
export class PlansService {
  constructor(private readonly prisma: PrismaService) {}

  private serializePlan(plan: Plan) {
    return {
      ...plan,
      priceAmount: Number(plan.priceAmount),
    };
  }

  async findAll(page = 1, limit = 20) {
    const safePage = Math.max(1, Number(page) || 1);
    const safeLimit = Math.min(50, Math.max(1, Number(limit) || 20));
    const skip = (safePage - 1) * safeLimit;

    const where = {
      isActive: true,
      mentor: {
        isVerified: true,
        onboardingStatus: 'COMPLETE',
        user: { isActive: true },
      },
    };

    const [total, plans] = await Promise.all([
      this.prisma.plan.count({ where }),
      this.prisma.plan.findMany({
        where,
        skip,
        take: safeLimit,
        orderBy: { createdAt: 'desc' },
        include: {
          mentor: {
            select: {
              id: true,
              fullName: true,
              title: true,
              company: true,
            },
          },
        },
      }),
    ]);

    return {
      data: plans.map((p) => ({
        ...p,
        priceAmount: Number(p.priceAmount),
      })),
      meta: {
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.ceil(total / safeLimit),
      },
    };
  }

  async createPlan(userId: string, dto: CreatePlanDto) {
    const mentorProfile = await this.prisma.mentorProfile.findUnique({
      where: { userId },
    });

    if (!mentorProfile) {
      throw new NotFoundException('Mentor profile not found');
    }

    if (
      !mentorProfile.isVerified ||
      mentorProfile.onboardingStatus !== 'COMPLETE'
    ) {
      throw new ForbiddenException(
        'Only verified mentors who have completed onboarding can create mentorship plans',
      );
    }

    const plan = await this.prisma.plan.create({
      data: {
        mentorId: mentorProfile.id,
        title: dto.title,
        description: dto.description,
        priceAmount: BigInt(dto.priceAmount),
        currency: dto.currency,
        sessionsPerMonth: dto.sessionsPerMonth ?? 1,
        isActive: true,
      },
    });

    return this.serializePlan(plan);
  }

  async getMentorPlans(userId: string) {
    const mentorProfile = await this.prisma.mentorProfile.findUnique({
      where: { userId },
    });

    if (!mentorProfile) {
      throw new NotFoundException('Mentor profile not found');
    }

    const plans = await this.prisma.plan.findMany({
      where: { mentorId: mentorProfile.id },
      orderBy: { createdAt: 'desc' },
    });

    return plans.map((p) => this.serializePlan(p));
  }

  async updatePlan(userId: string, planId: string, dto: UpdatePlanDto) {
    const mentorProfile = await this.prisma.mentorProfile.findUnique({
      where: { userId },
    });

    if (!mentorProfile) {
      throw new NotFoundException('Mentor profile not found');
    }

    const plan = await this.prisma.plan.findUnique({
      where: { id: planId },
    });

    if (!plan) {
      throw new NotFoundException('Plan not found');
    }

    if (plan.mentorId !== mentorProfile.id) {
      throw new ForbiddenException('You can only update your own plans');
    }

    const mutatingCommercialTerms =
      (dto.priceAmount !== undefined &&
        BigInt(dto.priceAmount) !== plan.priceAmount) ||
      (dto.currency !== undefined && String(dto.currency) !== plan.currency) ||
      (dto.sessionsPerMonth !== undefined &&
        dto.sessionsPerMonth !== plan.sessionsPerMonth);

    if (mutatingCommercialTerms) {
      const [activeMentorships, pendingApplications] = await Promise.all([
        this.prisma.mentorship.count({
          where: {
            planId,
            status: { in: ['INTRO', 'ACTIVE', 'PAUSED'] },
          },
        }),
        this.prisma.mentorshipApplication.count({
          where: {
            planId,
            status: MentorshipApplicationStatus.PENDING,
          },
        }),
      ]);

      if (activeMentorships > 0 || pendingApplications > 0) {
        throw new BadRequestException(
          'Cannot modify price, currency, or sessionsPerMonth on a plan with active mentorships or pending applications. Create a new plan instead.',
        );
      }
    }

    const updated = await this.prisma.plan.update({
      where: { id: planId },
      data: {
        ...(dto.title !== undefined && { title: dto.title }),
        ...(dto.description !== undefined && { description: dto.description }),
        ...(dto.priceAmount !== undefined && {
          priceAmount: BigInt(dto.priceAmount),
        }),
        ...(dto.currency !== undefined && { currency: dto.currency }),
        ...(dto.sessionsPerMonth !== undefined && {
          sessionsPerMonth: dto.sessionsPerMonth,
        }),
        ...(dto.isActive !== undefined && { isActive: dto.isActive }),
      },
    });

    return this.serializePlan(updated);
  }

  async deletePlan(userId: string, planId: string) {
    const mentorProfile = await this.prisma.mentorProfile.findUnique({
      where: { userId },
    });

    if (!mentorProfile) {
      throw new NotFoundException('Mentor profile not found');
    }

    const plan = await this.prisma.plan.findUnique({
      where: { id: planId },
    });

    if (!plan) {
      throw new NotFoundException('Plan not found');
    }

    if (plan.mentorId !== mentorProfile.id) {
      throw new ForbiddenException('You can only delete your own plans');
    }

    const updated = await this.prisma.plan.update({
      where: { id: planId },
      data: { isActive: false },
    });

    return this.serializePlan(updated);
  }

  async getPublicMentorPlans(slugOrId: string) {
    const isUuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        slugOrId,
      );
    const mentorProfile = await this.prisma.mentorProfile.findFirst({
      where: {
        OR: isUuid
          ? [{ id: slugOrId }, { slug: slugOrId }]
          : [{ slug: slugOrId }],
        isVerified: true,
        onboardingStatus: 'COMPLETE',
        user: { isActive: true },
      },
    });

    if (!mentorProfile) {
      throw new NotFoundException('Mentor not found');
    }

    const plans = await this.prisma.plan.findMany({
      where: {
        mentorId: mentorProfile.id,
        isActive: true,
      },
      orderBy: { priceAmount: 'asc' },
    });

    return plans.map((p) => this.serializePlan(p));
  }
}
