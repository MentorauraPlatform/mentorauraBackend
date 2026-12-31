import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';

@Injectable()
export class DiscoveryService {
  constructor(private readonly prisma: PrismaService) {}

  async getFeaturedMentors() {
    const mentors = await this.prisma.mentorProfile.findMany({
      where: {
        isVerified: true,
        onboardingStatus: 'COMPLETE',
        user: { isActive: true },
      },
      take: 6,
      orderBy: [{ ratingAvg: 'desc' }, { createdAt: 'desc' }],
      include: {
        user: {
          select: {
            userSkills: {
              include: {
                skill: true,
              },
            },
          },
        },
        plans: {
          where: { isActive: true },
          orderBy: { priceAmount: 'asc' },
        },
      },
    });

    return mentors.map((m) => {
      const activePlans = m.plans.map((p) => ({
        ...p,
        priceAmount: Number(p.priceAmount),
      }));

      const startingPrice =
        activePlans.length > 0 ? activePlans[0].priceAmount : null;
      const currency = activePlans.length > 0 ? activePlans[0].currency : 'XAF';
      const avgRating = m.reviewCount > 0 ? m.ratingAvg.toFixed(1) : null;

      const skills = m.user.userSkills.map((us) => ({
        id: us.skill.id,
        name: us.skill.name,
        level: us.level,
      }));

      return {
        id: m.id,
        slug: m.slug || m.id,
        fullName: m.fullName,
        title: m.title,
        company: m.company,
        bio: m.bio,
        isVerified: m.isVerified,
        startingPrice,
        currency,
        avgRating,
        reviewCount: m.reviewCount,
        skills: skills.slice(0, 3),
      };
    });
  }

  async getPlatformStats() {
    const [mentorCount, sessionCount, reviewAgg] = await Promise.all([
      this.prisma.mentorProfile.count({
        where: {
          isVerified: true,
          onboardingStatus: 'COMPLETE',
          user: { isActive: true },
        },
      }),
      this.prisma.booking.count({
        where: { status: 'COMPLETED' },
      }),
      this.prisma.review.aggregate({
        _avg: { rating: true },
        _count: { _all: true },
      }),
    ]);

    const avgRating = reviewAgg._avg.rating;
    const satisfactionRate =
      reviewAgg._count._all > 0 && avgRating !== null
        ? Math.round((avgRating / 5) * 100)
        : 0;

    return {
      activeMentors: mentorCount,
      completedSessions: sessionCount,
      satisfactionRate,
    };
  }
}
