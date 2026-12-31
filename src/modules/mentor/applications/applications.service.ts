import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { CreateMentorApplicationDto } from './dto/create-mentor-application.dto';
import { UpdateMentorProfileDto } from './dto/update-mentor-profile.dto';
import { AddSkillDto } from './dto/add-skill.dto';
import { UpdateSkillDto } from './dto/update-skill.dto';
import { UpdateAvailabilityDto } from './dto/update-availability.dto';
import { SubmitOnboardingDto } from './dto/submit-onboarding.dto';
import { Prisma, SkillLevel } from '@prisma/client';

@Injectable()
export class ApplicationsService {
  constructor(private readonly prisma: PrismaService) {}

  private readonly profileInclude = {
    user: {
      select: {
        id: true,
        email: true,
        isMentor: true,
        isActive: true,
        userSkills: {
          include: {
            skill: true,
          },
        },
      },
    },
  } as const;

  private async getMenteePrefill(userId: string) {
    const menteeProfile = await this.prisma.menteeProfile.findUnique({
      where: { userId },
      select: {
        fullName: true,
        headline: true,
        yearsOfExperience: true,
        avatarUrl: true,
      },
    });

    if (!menteeProfile) {
      return null;
    }

    return {
      fullName: menteeProfile.fullName ?? null,
      headline: menteeProfile.headline ?? null,
      yearsOfExperience: menteeProfile.yearsOfExperience ?? null,
      avatarUrl: menteeProfile.avatarUrl ?? null,
    };
  }

  private async ensureDraftMentorProfile(
    userId: string,
    overrides?: { fullName?: string; title?: string },
  ) {
    const existing = await this.prisma.mentorProfile.findUnique({
      where: { userId },
    });
    if (existing) {
      return existing;
    }

    const menteeProfile = await this.prisma.menteeProfile.findUnique({
      where: { userId },
      select: { fullName: true, headline: true, yearsOfExperience: true },
    });

    return this.prisma.mentorProfile.create({
      data: {
        userId,
        fullName:
          overrides?.fullName?.trim() || menteeProfile?.fullName || 'Mentor',
        title: overrides?.title?.trim() || menteeProfile?.headline || 'Mentor',
        headline: menteeProfile?.headline ?? undefined,
        yearsOfExperience: menteeProfile?.yearsOfExperience ?? undefined,
        onboardingStatus: 'INCOMPLETE',
        isVerified: false,
      },
    });
  }

  async createProfile(userId: string, dto: CreateMentorApplicationDto) {
    const existing = await this.prisma.mentorProfile.findUnique({
      where: { userId },
    });

    if (existing) {
      throw new ConflictException('Mentor profile already exists');
    }

    const profile = await this.prisma.mentorProfile.create({
      data: {
        userId,
        fullName: dto.fullName,
        title: dto.title,
        headline: dto.headline,
        company: dto.company,
        bio: dto.bio,
        experience: dto.experience,
        yearsOfExperience: dto.yearsOfExperience,
        linkedinUrl: dto.linkedinUrl,
        githubUrl: dto.githubUrl,
        cvUrl: dto.cvUrl,
        idDocumentUrl: dto.idDocumentUrl,
        areasOfExpertise: dto.areasOfExpertise ?? [],
      },
      include: this.profileInclude,
    });

    return { data: profile };
  }

  async getMyProfile(userId: string) {
    const profile = await this.prisma.mentorProfile.findUnique({
      where: { userId },
      include: this.profileInclude,
    });

    if (!profile) {
      const prefill = await this.getMenteePrefill(userId);
      return {
        data: null,
        prefill,
      };
    }

    return { data: profile };
  }

  async updateProfile(userId: string, dto: UpdateMentorProfileDto) {
    const existing = await this.prisma.mentorProfile.findUnique({
      where: { userId },
    });

    if (!existing) {
      const menteeProfile = await this.prisma.menteeProfile.findUnique({
        where: { userId },
        select: { fullName: true, headline: true, yearsOfExperience: true },
      });

      const created = await this.prisma.mentorProfile.create({
        data: {
          userId,
          fullName: dto.fullName?.trim() || menteeProfile?.fullName || 'Mentor',
          title: dto.title?.trim() || menteeProfile?.headline || 'Mentor',
          headline: dto.headline ?? menteeProfile?.headline ?? undefined,
          company: dto.company,
          bio: dto.bio,
          experience: dto.experience,
          yearsOfExperience:
            dto.yearsOfExperience ??
            menteeProfile?.yearsOfExperience ??
            undefined,
          linkedinUrl: dto.linkedinUrl,
          githubUrl: dto.githubUrl,
          cvUrl: dto.cvUrl,
          idDocumentUrl: dto.idDocumentUrl,
          areasOfExpertise: dto.areasOfExpertise ?? [],
          onboardingStatus: 'INCOMPLETE',
          isVerified: false,
        },
        include: this.profileInclude,
      });

      return { data: created };
    }

    if (existing.isVerified) {
      const changingIdDoc =
        dto.idDocumentUrl !== undefined &&
        dto.idDocumentUrl !== existing.idDocumentUrl;
      const changingCv =
        dto.cvUrl !== undefined && dto.cvUrl !== existing.cvUrl;
      if (changingIdDoc || changingCv) {
        throw new BadRequestException(
          'Verified mentors cannot modify KYC documents (ID document or CV) directly. Contact support for re-verification.',
        );
      }
    }

    const profile = await this.prisma.mentorProfile.update({
      where: { userId },
      data: {
        fullName: dto.fullName,
        title: dto.title,
        headline: dto.headline,
        company: dto.company,
        bio: dto.bio,
        experience: dto.experience,
        yearsOfExperience: dto.yearsOfExperience,
        linkedinUrl: dto.linkedinUrl,
        githubUrl: dto.githubUrl,
        cvUrl: dto.cvUrl,
        idDocumentUrl: dto.idDocumentUrl,
        areasOfExpertise: dto.areasOfExpertise,
      },
      include: this.profileInclude,
    });

    return { data: profile };
  }

  async addSkill(userId: string, dto: AddSkillDto) {
    await this.ensureDraftMentorProfile(userId);

    const skill = await this.prisma.skill.findUnique({
      where: { id: dto.skillId },
    });

    if (!skill) {
      throw new NotFoundException('Skill not found');
    }

    const existing = await this.prisma.userSkill.findFirst({
      where: {
        userId,
        skillId: dto.skillId,
      },
    });

    if (existing) {
      throw new ConflictException('Skill already added to profile');
    }

    // validate level
    if (!Object.values(SkillLevel).includes(dto.level)) {
      throw new BadRequestException('Invalid skill level');
    }

    const userSkill = await this.prisma.userSkill.create({
      data: {
        userId,
        skillId: dto.skillId,
        level: dto.level,
      },
      include: {
        skill: true,
      },
    });

    return { data: userSkill };
  }

  async updateSkill(userId: string, skillId: string, dto: UpdateSkillDto) {
    const profile = await this.prisma.mentorProfile.findUnique({
      where: { userId },
    });

    if (!profile) {
      throw new NotFoundException('Mentor profile not found');
    }

    const userSkill = await this.prisma.userSkill.findFirst({
      where: {
        userId,
        skillId,
      },
    });

    if (!userSkill) {
      throw new NotFoundException('Skill not found on profile');
    }

    const updated = await this.prisma.userSkill.update({
      where: { id: userSkill.id },
      data: {
        level: dto.level,
      },
      include: {
        skill: true,
      },
    });

    return { data: updated };
  }

  async removeSkill(userId: string, skillId: string) {
    const profile = await this.prisma.mentorProfile.findUnique({
      where: { userId },
    });

    if (!profile) {
      throw new NotFoundException('Mentor profile not found');
    }

    const userSkill = await this.prisma.userSkill.findFirst({
      where: {
        userId,
        skillId,
      },
    });

    if (!userSkill) {
      throw new NotFoundException('Skill not found on profile');
    }

    await this.prisma.userSkill.delete({
      where: { id: userSkill.id },
    });

    return { message: 'Skill removed successfully' };
  }

  async updateAvailability(userId: string, dto: UpdateAvailabilityDto) {
    await this.ensureDraftMentorProfile(userId);

    const availabilityValue:
      Prisma.InputJsonValue | typeof Prisma.JsonNull | undefined =
      dto.availability === undefined
        ? undefined
        : dto.availability === null
          ? Prisma.JsonNull
          : (JSON.parse(
              JSON.stringify(dto.availability),
            ) as Prisma.InputJsonValue);

    const updated = await this.prisma.mentorProfile.update({
      where: { userId },
      data: {
        availability: availabilityValue,
      },
    });

    return { data: updated };
  }

  async submitOnboarding(userId: string, dto: SubmitOnboardingDto) {
    const profile = await this.prisma.mentorProfile.findUnique({
      where: { userId },
    });

    if (!profile) {
      throw new NotFoundException('Mentor profile not found');
    }

    if (profile.onboardingStatus === 'PENDING') {
      throw new BadRequestException('Onboarding already submitted');
    }

    if (profile.onboardingStatus === 'COMPLETE') {
      throw new BadRequestException('Onboarding already complete');
    }

    if (!dto.confirmed) {
      throw new BadRequestException('You must confirm before submitting');
    }

    const missingFields: string[] = [];
    if (!profile.fullName || !profile.fullName.trim()) {
      missingFields.push('fullName');
    }
    if (!profile.title || !profile.title.trim()) {
      missingFields.push('title');
    }
    if (!profile.bio || !profile.bio.trim()) {
      missingFields.push('bio');
    }
    if (!profile.areasOfExpertise || profile.areasOfExpertise.length === 0) {
      missingFields.push('areasOfExpertise');
    }
    if (missingFields.length > 0) {
      throw new BadRequestException(
        `Please complete required profile fields before submitting: ${missingFields.join(', ')}`,
      );
    }

    const updated = await this.prisma.mentorProfile.update({
      where: { userId },
      data: {
        onboardingStatus: 'PENDING',
        rejectionReason: null,
      },
    });

    return { data: updated, message: 'Onboarding submitted successfully' };
  }

  async getAllSkills() {
    const skills = await this.prisma.skill.findMany({
      orderBy: { name: 'asc' },
      select: { id: true, name: true },
    });

    return skills;
  }
}
