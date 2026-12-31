import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { Prisma, SkillLevel } from '@prisma/client';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { CreateMenteeProfileDto } from './dto/create-mentee-profile.dto';
import { UpdateMenteeProfileDto } from './dto/update-mentee-profile.dto';
import { UpdateInterestsDto } from './dto/update-interests.dto';
import { UpdateGoalsDto } from './dto/update-goals.dto';
import { UpdateExperienceDto } from './dto/update-experience.dto';
import { UpdateAvailabilityDto } from './dto/update-availability.dto';
import { AddSkillDto } from './dto/add-skill.dto';
import { UpdateSkillDto } from './dto/update-skill.dto';
import { SubmitOnboardingDto } from './dto/submit-onboarding.dto';

@Injectable()
export class OnboardingService {
  constructor(private readonly prisma: PrismaService) {}

  private async getProfileOrThrow(userId: string) {
    const profile = await this.prisma.menteeProfile.findUnique({
      where: { userId },
    });
    if (!profile) throw new NotFoundException('Mentee profile not found');
    return profile;
  }

  private readonly safeUserInclude = {
    user: {
      select: {
        id: true,
        email: true,
        role: true,
        isMentor: true,
        isActive: true,
        isEmailVerified: true,
        createdAt: true,
        updatedAt: true,
        userSkills: { include: { skill: true } },
      },
    },
  };

  async createProfile(userId: string, dto: CreateMenteeProfileDto) {
    const existing = await this.prisma.menteeProfile.findUnique({
      where: { userId },
    });
    if (existing) throw new ConflictException('Mentee profile already exists');

    const profile = await this.prisma.menteeProfile.create({
      data: {
        userId,
        fullName: dto.fullName,
        avatarUrl: dto.avatarUrl,
        headline: dto.headline,
      },
      include: this.safeUserInclude,
    });
    return { data: profile };
  }

  async getMyProfile(userId: string) {
    const profile = await this.prisma.menteeProfile.findUnique({
      where: { userId },
      include: this.safeUserInclude,
    });
    if (!profile) throw new NotFoundException('Mentee profile not found');
    return { data: profile };
  }

  async updateProfile(userId: string, dto: UpdateMenteeProfileDto) {
    await this.getProfileOrThrow(userId);
    const profile = await this.prisma.menteeProfile.update({
      where: { userId },
      data: dto,
      include: this.safeUserInclude,
    });
    return { data: profile };
  }

  async updateInterests(userId: string, dto: UpdateInterestsDto) {
    await this.getProfileOrThrow(userId);
    const profile = await this.prisma.menteeProfile.update({
      where: { userId },
      data: { interests: dto.interests },
    });
    return { data: profile };
  }

  async updateGoals(userId: string, dto: UpdateGoalsDto) {
    const existing = await this.getProfileOrThrow(userId);
    // Keep only completedGoals that still exist in the updated goals
    const filteredCompleted = (existing.completedGoals || []).filter((g) =>
      dto.goals.includes(g),
    );
    const profile = await this.prisma.menteeProfile.update({
      where: { userId },
      data: {
        goals: dto.goals,
        completedGoals: filteredCompleted,
      },
    });
    return { data: profile };
  }

  async toggleGoal(userId: string, goal: string) {
    const profile = await this.getProfileOrThrow(userId);
    const trimmedGoal = (goal || '').trim();
    if (!trimmedGoal) {
      throw new BadRequestException('Goal is required');
    }

    const existingGoals = profile.goals || [];
    if (!existingGoals.includes(trimmedGoal)) {
      throw new BadRequestException(
        'Goal does not exist in your profile learning goals',
      );
    }

    const currentCompleted = profile.completedGoals || [];
    const isCompleted = currentCompleted.includes(trimmedGoal);
    const nextCompleted = isCompleted
      ? currentCompleted.filter((g) => g !== trimmedGoal)
      : [...currentCompleted, trimmedGoal];

    const updated = await this.prisma.menteeProfile.update({
      where: { userId },
      data: { completedGoals: nextCompleted },
    });

    return {
      message: isCompleted
        ? 'Goal marked as in-progress'
        : 'Goal marked as completed',
      data: updated,
    };
  }

  async updateCompletedGoals(userId: string, completedGoals: string[]) {
    await this.getProfileOrThrow(userId);
    const cleaned = (completedGoals || [])
      .map((g) => (typeof g === 'string' ? g.trim() : ''))
      .filter(Boolean);

    const updated = await this.prisma.menteeProfile.update({
      where: { userId },
      data: { completedGoals: cleaned },
    });

    return {
      message: 'Completed goals updated successfully',
      data: updated,
    };
  }

  async updateExperience(userId: string, dto: UpdateExperienceDto) {
    await this.getProfileOrThrow(userId);
    const profile = await this.prisma.menteeProfile.update({
      where: { userId },
      data: dto,
    });
    return { data: profile };
  }

  async updateAvailability(userId: string, dto: UpdateAvailabilityDto) {
    await this.getProfileOrThrow(userId);
    const profile = await this.prisma.menteeProfile.update({
      where: { userId },
      data: { availability: JSON.parse(JSON.stringify(dto.availability)) },
    });
    return { data: profile };
  }

  async addSkill(userId: string, dto: AddSkillDto) {
    await this.getProfileOrThrow(userId);

    const normalizedName = (dto.name || '').trim().replace(/\s+/g, ' ');
    if (!normalizedName) {
      throw new BadRequestException('Skill name cannot be empty');
    }

    let skill = await this.prisma.skill.findFirst({
      where: { name: { equals: normalizedName, mode: 'insensitive' } },
    });

    if (!skill) {
      try {
        skill = await this.prisma.skill.create({
          data: { name: normalizedName },
        });
      } catch (err) {
        if (
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2002'
        ) {
          skill = await this.prisma.skill.findFirst({
            where: { name: { equals: normalizedName, mode: 'insensitive' } },
          });
        } else {
          throw err;
        }
      }
    }

    if (!skill) {
      throw new NotFoundException('Unable to resolve skill');
    }

    const existing = await this.prisma.userSkill.findFirst({
      where: { userId, skillId: skill.id },
    });
    if (existing) throw new ConflictException('Skill already added');

    try {
      const userSkill = await this.prisma.userSkill.create({
        data: {
          userId,
          skillId: skill.id,
          level: dto.level || SkillLevel.BEGINNER,
        },
        include: { skill: true },
      });
      return { data: userSkill };
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException('Skill already added');
      }
      throw err;
    }
  }

  async updateSkill(userId: string, skillId: string, dto: UpdateSkillDto) {
    await this.getProfileOrThrow(userId);

    const userSkill = await this.prisma.userSkill.findFirst({
      where: { userId, skillId },
    });
    if (!userSkill) throw new NotFoundException('Skill not found on profile');

    const updated = await this.prisma.userSkill.update({
      where: { id: userSkill.id },
      data: { level: dto.level },
      include: { skill: true },
    });
    return { data: updated };
  }

  async removeSkill(userId: string, skillId: string) {
    await this.getProfileOrThrow(userId);

    const userSkill = await this.prisma.userSkill.findFirst({
      where: { userId, skillId },
    });
    if (!userSkill) throw new NotFoundException('Skill not found on profile');

    await this.prisma.userSkill.delete({ where: { id: userSkill.id } });
    return { message: 'Skill removed successfully' };
  }

  async submitOnboarding(userId: string, dto: SubmitOnboardingDto) {
    const profile = await this.getProfileOrThrow(userId);

    if (!dto.confirmed) {
      throw new BadRequestException('You must confirm before submitting');
    }

    if (!profile.fullName || !profile.fullName.trim()) {
      throw new BadRequestException(
        'Please complete your full name before submitting onboarding',
      );
    }

    if (
      (!profile.goals || profile.goals.length === 0) &&
      (!profile.interests || profile.interests.length === 0)
    ) {
      throw new BadRequestException(
        'Please add at least one learning goal or interest before completing onboarding',
      );
    }

    if (profile.onboardingCompleted) {
      return { data: profile, message: 'Onboarding completed successfully' };
    }

    const updated = await this.prisma.menteeProfile.update({
      where: { userId },
      data: { onboardingCompleted: true },
    });
    return { data: updated, message: 'Onboarding completed successfully' };
  }
}
