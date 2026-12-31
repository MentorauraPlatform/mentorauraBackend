import { Prisma } from '@prisma/client';
import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { SearchMentorsQueryDto } from './dto/search-mentors-query.dto';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class SearchService {
  constructor(private readonly prisma: PrismaService) {}

  async searchMentors(dto: SearchMentorsQueryDto) {
    const page = dto.page ?? 1;
    const limit = Math.min(50, Math.max(1, dto.limit ?? 20));
    const skip = (page - 1) * limit;

    const userFilter: Prisma.UserWhereInput = { isActive: true };

    if (dto.skill && dto.skill.trim().length > 0) {
      const trimmed = dto.skill.trim();
      const skillOr: Prisma.UserSkillWhereInput[] = [
        {
          skill: {
            name: { contains: trimmed, mode: 'insensitive' },
          },
        },
      ];
      if (UUID_REGEX.test(trimmed)) {
        skillOr.unshift({ skillId: trimmed });
      }
      userFilter.userSkills = {
        some: {
          OR: skillOr,
        },
      };
    }

    const whereClause: Prisma.MentorProfileWhereInput = {
      isVerified: true,
      onboardingStatus: 'COMPLETE',
      user: userFilter,
    };

    if (dto.q && dto.q.trim().length > 0) {
      const searchTerm = dto.q.trim();
      whereClause.OR = [
        { fullName: { contains: searchTerm, mode: 'insensitive' } },
        { title: { contains: searchTerm, mode: 'insensitive' } },
        { company: { contains: searchTerm, mode: 'insensitive' } },
        { bio: { contains: searchTerm, mode: 'insensitive' } },
        { areasOfExpertise: { hasSome: [searchTerm] } },
      ];
    }

    if (dto.category && dto.category.trim().length > 0) {
      whereClause.mentorCategories = {
        some: {
          category: {
            slug: dto.category.trim(),
          },
        },
      };
    }

    let orderBy:
      | Prisma.MentorProfileOrderByWithRelationInput
      | Prisma.MentorProfileOrderByWithRelationInput[] = { createdAt: 'desc' };

    if (dto.sort === 'rating') {
      orderBy = [
        { ratingAvg: 'desc' },
        { reviewCount: 'desc' },
        { createdAt: 'desc' },
      ];
    } else if (dto.sort === 'experience') {
      orderBy = [
        { yearsOfExperience: { sort: 'desc', nulls: 'last' } },
        { createdAt: 'desc' },
      ];
    }

    const [total, mentors] = await Promise.all([
      this.prisma.mentorProfile.count({ where: whereClause }),
      this.prisma.mentorProfile.findMany({
        where: whereClause,
        skip,
        take: limit,
        orderBy,
        include: {
          user: {
            select: {
              email: true,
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
      }),
    ]);

    const items = mentors.map((m) => {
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
        userId: m.userId,
        slug: m.slug || m.id,
        fullName: m.fullName,
        title: m.title,
        company: m.company,
        bio: m.bio,
        experience: m.experience,
        areasOfExpertise: m.areasOfExpertise,
        isVerified: m.isVerified,
        startingPrice,
        currency,
        avgRating,
        reviewCount: m.reviewCount,
        skills: skills.slice(0, 5),
        plansCount: activePlans.length,
      };
    });

    return {
      items,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async getMentorBySlugOrId(slugOrId: string) {
    const isUuid = UUID_REGEX.test(slugOrId);
    const mentor = await this.prisma.mentorProfile.findFirst({
      where: {
        OR: isUuid
          ? [{ id: slugOrId }, { slug: slugOrId }]
          : [{ slug: slugOrId }],
        isVerified: true,
        onboardingStatus: 'COMPLETE',
        user: { isActive: true },
      },
      include: {
        user: {
          select: {
            email: true,
            createdAt: true,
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
        reviews: {
          include: {
            reviewer: {
              select: {
                id: true,
                menteeProfile: {
                  select: { fullName: true, avatarUrl: true },
                },
              },
            },
          },
          orderBy: { createdAt: 'desc' },
          take: 10,
        },
        mentorCategories: {
          include: {
            category: true,
          },
        },
      },
    });

    if (!mentor) {
      throw new NotFoundException('Mentor not found or profile incomplete');
    }

    const plans = mentor.plans.map((p) => ({
      ...p,
      priceAmount: Number(p.priceAmount),
    }));

    const avgRating =
      mentor.reviewCount > 0 ? mentor.ratingAvg.toFixed(1) : null;

    const skills = mentor.user.userSkills.map((us) => ({
      id: us.skill.id,
      name: us.skill.name,
      level: us.level,
    }));

    const categories = mentor.mentorCategories.map((mc) => mc.category);

    return {
      id: mentor.id,
      userId: mentor.userId,
      slug: mentor.slug || mentor.id,
      fullName: mentor.fullName,
      title: mentor.title,
      company: mentor.company,
      bio: mentor.bio,
      experience: mentor.experience,
      areasOfExpertise: mentor.areasOfExpertise,
      availability: mentor.availability,
      isVerified: mentor.isVerified,
      avgRating,
      reviewCount: mentor.reviewCount,
      categories,
      skills,
      plans,
      reviews: mentor.reviews.map((r) => ({
        id: r.id,
        rating: r.rating,
        comment: r.comment,
        createdAt: r.createdAt,
        reviewerName: r.reviewer.menteeProfile?.fullName || 'Anonymous Mentee',
        reviewerAvatar: r.reviewer.menteeProfile?.avatarUrl || null,
      })),
    };
  }
}
