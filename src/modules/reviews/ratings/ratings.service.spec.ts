import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { RatingsService } from './ratings.service';
import { PrismaService } from '../../../common/prisma/prisma.service';

describe('RatingsService', () => {
  let service: RatingsService;

  const mockTx = {
    $queryRaw: jest.fn(),
    review: {
      create: jest.fn(),
      findMany: jest.fn(),
    },
    mentorProfile: {
      update: jest.fn(),
    },
  };

  const mockPrisma = {
    mentorship: {
      findUnique: jest.fn(),
    },
    review: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
    },
    mentorProfile: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
    },
    $transaction: jest.fn((cb: (tx: typeof mockTx) => Promise<unknown>) =>
      cb(mockTx),
    ),
  };

  const mockEventEmitter = {
    emit: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RatingsService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: EventEmitter2, useValue: mockEventEmitter },
      ],
    }).compile();

    service = module.get<RatingsService>(RatingsService);
  });

  describe('createReview', () => {
    it('throws NotFoundException when mentorship does not exist', async () => {
      mockPrisma.mentorship.findUnique.mockResolvedValue(null);

      await expect(
        service.createReview('user-1', 'm-1', { rating: 5, comment: 'Great!' }),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws ForbiddenException when caller is not the mentee', async () => {
      mockPrisma.mentorship.findUnique.mockResolvedValue({
        id: 'm-1',
        menteeId: 'other-user',
        mentorId: 'mentor-1',
        status: 'ACTIVE',
      });

      await expect(
        service.createReview('user-1', 'm-1', { rating: 5 }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('throws BadRequestException when mentorship is not ACTIVE or COMPLETED', async () => {
      mockPrisma.mentorship.findUnique.mockResolvedValue({
        id: 'm-1',
        menteeId: 'user-1',
        mentorId: 'mentor-1',
        status: 'PENDING_PAYMENT',
      });

      await expect(
        service.createReview('user-1', 'm-1', { rating: 5 }),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws ConflictException when mentorship is already reviewed', async () => {
      mockPrisma.mentorship.findUnique.mockResolvedValue({
        id: 'm-1',
        menteeId: 'user-1',
        mentorId: 'mentor-1',
        status: 'ACTIVE',
      });
      mockPrisma.review.findFirst.mockResolvedValue({ id: 'rev-1' });

      await expect(
        service.createReview('user-1', 'm-1', { rating: 4 }),
      ).rejects.toThrow(ConflictException);
    });

    it('creates review, updates mentor rating cache, and emits mentorship.reviewed', async () => {
      mockPrisma.mentorship.findUnique.mockResolvedValue({
        id: 'm-1',
        menteeId: 'user-1',
        mentorId: 'mentor-1',
        status: 'COMPLETED',
      });
      mockPrisma.review.findFirst.mockResolvedValue(null);

      const createdReview = {
        id: 'rev-1',
        mentorshipId: 'm-1',
        reviewerId: 'user-1',
        mentorId: 'mentor-1',
        rating: 5,
        comment: 'Very helpful',
      };
      mockTx.review.create.mockResolvedValue(createdReview);
      mockTx.review.findMany.mockResolvedValue([{ rating: 5 }, { rating: 4 }]);
      mockTx.mentorProfile.update.mockResolvedValue({});

      const result = await service.createReview('user-1', 'm-1', {
        rating: 5,
        comment: 'Very helpful',
      });

      expect(mockTx.mentorProfile.update).toHaveBeenCalledWith({
        where: { id: 'mentor-1' },
        data: { ratingAvg: 4.5, reviewCount: 2 },
      });
      expect(mockEventEmitter.emit).toHaveBeenCalledWith(
        'mentorship.reviewed',
        {
          reviewId: 'rev-1',
          mentorshipId: 'm-1',
          mentorId: 'mentor-1',
          menteeId: 'user-1',
          rating: 5,
        },
      );
      expect(result.data).toEqual(createdReview);
      expect(result.mentorStats).toEqual({
        avgRating: '4.5',
        reviewCount: 2,
        breakdown: { '1': 0, '2': 0, '3': 0, '4': 1, '5': 1 },
      });
    });
  });

  describe('getMyReview', () => {
    it('returns null if no review exists yet', async () => {
      mockPrisma.mentorship.findUnique.mockResolvedValue({
        id: 'm-1',
        menteeId: 'user-1',
      });
      mockPrisma.review.findFirst.mockResolvedValue(null);

      const result = await service.getMyReview('user-1', 'm-1');
      expect(result).toEqual({ data: null });
    });
  });

  describe('getMentorReviews', () => {
    it('throws NotFoundException when mentor is not found', async () => {
      mockPrisma.mentorProfile.findFirst.mockResolvedValue(null);

      await expect(service.getMentorReviews('unknown', {})).rejects.toThrow(
        NotFoundException,
      );
    });

    it('returns paginated reviews with breakdown', async () => {
      mockPrisma.mentorProfile.findFirst.mockResolvedValue({ id: 'mentor-1' });
      mockPrisma.review.count.mockResolvedValue(1);
      mockPrisma.review.findMany
        .mockResolvedValueOnce([
          {
            id: 'rev-1',
            rating: 5,
            comment: 'Awesome',
            createdAt: new Date('2026-11-01T00:00:00Z'),
            reviewer: { menteeProfile: { fullName: 'Alice', avatarUrl: null } },
          },
        ])
        .mockResolvedValueOnce([{ rating: 5 }]);

      const result = await service.getMentorReviews('mentor-1', {
        page: 1,
        limit: 10,
      });

      expect(result.data.items).toHaveLength(1);
      expect(result.data.items[0].reviewerName).toBe('Alice');
      expect(result.data.avgRating).toBe('5.0');
      expect(result.data.reviewCount).toBe(1);
    });
  });

  describe('getMyReceivedReviews', () => {
    it('throws NotFoundException when mentor profile is missing', async () => {
      mockPrisma.mentorProfile.findUnique.mockResolvedValue(null);

      await expect(service.getMyReceivedReviews('user-1', {})).rejects.toThrow(
        NotFoundException,
      );
    });
  });
});
