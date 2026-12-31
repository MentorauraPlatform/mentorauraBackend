import { Test, TestingModule } from '@nestjs/testing';
import { ApplicationsService } from './applications.service';
import { PrismaService } from '../../../common/prisma/prisma.service';

describe('Mentor ApplicationsService (Mentee Apply to Become a Mentor)', () => {
  let service: ApplicationsService;
  let prisma: {
    mentorProfile: {
      findUnique: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
    };
    menteeProfile: {
      findUnique: jest.Mock;
    };
    user: {
      update: jest.Mock;
    };
  };

  beforeEach(async () => {
    prisma = {
      mentorProfile: {
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      menteeProfile: {
        findUnique: jest.fn(),
      },
      user: {
        update: jest.fn(),
      },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ApplicationsService,
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();

    service = module.get<ApplicationsService>(ApplicationsService);
  });

  it('returns { data: null, prefill } from MenteeProfile when a mentee has no MentorProfile yet', async () => {
    prisma.mentorProfile.findUnique.mockResolvedValueOnce(null);
    prisma.menteeProfile.findUnique.mockResolvedValueOnce({
      fullName: 'Alice Mentee',
      headline: 'Backend Developer',
      yearsOfExperience: 5,
      avatarUrl: 'https://cdn.example.com/alice.png',
    });

    const result = await service.getMyProfile('mentee-user-1');

    expect(result).toEqual({
      data: null,
      prefill: {
        fullName: 'Alice Mentee',
        headline: 'Backend Developer',
        yearsOfExperience: 5,
        avatarUrl: 'https://cdn.example.com/alice.png',
      },
    });
  });

  it('auto-creates a draft MentorProfile on updateProfile for a mentee without modifying user role', async () => {
    prisma.mentorProfile.findUnique.mockResolvedValueOnce(null);
    prisma.menteeProfile.findUnique.mockResolvedValueOnce({
      fullName: 'Alice Mentee',
      headline: 'Backend Developer',
      yearsOfExperience: 5,
    });
    prisma.mentorProfile.create.mockResolvedValueOnce({
      id: 'mentor-prof-new',
      userId: 'mentee-user-1',
      fullName: 'Alice Mentee',
      title: 'Senior Backend Engineer',
      bio: 'Passionate about distributed systems.',
      areasOfExpertise: ['Node.js'],
      onboardingStatus: 'INCOMPLETE',
      isVerified: false,
    });

    const result = await service.updateProfile('mentee-user-1', {
      title: 'Senior Backend Engineer',
      bio: 'Passionate about distributed systems.',
      areasOfExpertise: ['Node.js'],
    });

    expect(prisma.mentorProfile.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: 'mentee-user-1',
          fullName: 'Alice Mentee',
          title: 'Senior Backend Engineer',
          onboardingStatus: 'INCOMPLETE',
          isVerified: false,
        }),
      }),
    );
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(result.data.onboardingStatus).toBe('INCOMPLETE');
  });

  it('allows a mentee to submit their completed mentor application for admin review', async () => {
    prisma.mentorProfile.findUnique.mockResolvedValueOnce({
      id: 'mentor-prof-new',
      userId: 'mentee-user-1',
      fullName: 'Alice Mentee',
      title: 'Senior Backend Engineer',
      bio: 'Passionate about distributed systems.',
      areasOfExpertise: ['Node.js'],
      onboardingStatus: 'INCOMPLETE',
      isVerified: false,
    });
    prisma.mentorProfile.update.mockResolvedValueOnce({
      id: 'mentor-prof-new',
      userId: 'mentee-user-1',
      onboardingStatus: 'PENDING',
      isVerified: false,
      rejectionReason: null,
    });

    const result = await service.submitOnboarding('mentee-user-1', {
      confirmed: true,
    });

    expect(result.data.onboardingStatus).toBe('PENDING');
    expect(result.data.isVerified).toBe(false);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });
});
