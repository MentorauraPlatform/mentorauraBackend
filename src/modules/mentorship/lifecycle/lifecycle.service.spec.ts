jest.mock('@nestjs/schedule', () => ({
  Cron: () => () => {},
  CronExpression: {
    EVERY_HOUR: '0 * * * *',
  },
}));

import { Test, TestingModule } from '@nestjs/testing';
import { LifecycleService } from './lifecycle.service';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';

describe('LifecycleService', () => {
  let service: LifecycleService;
  let prisma: any;
  let eventEmitter: any;

  const mockPrisma = {
    mentorProfile: {
      findUnique: jest.fn(),
    },
    mentorship: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    mentorshipApplication: {
      findMany: jest.fn(),
      updateMany: jest.fn(),
    },
    mentorshipGoal: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      createMany: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      deleteMany: jest.fn(),
    },
    notification: {
      create: jest.fn(),
    },
    booking: {
      updateMany: jest.fn(),
    },
    $transaction: jest.fn(),
  };

  const mockEventEmitter = {
    emit: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        LifecycleService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: EventEmitter2, useValue: mockEventEmitter },
      ],
    }).compile();

    service = module.get<LifecycleService>(LifecycleService);
    prisma = module.get<PrismaService>(PrismaService);
    eventEmitter = module.get<EventEmitter2>(EventEmitter2);
  });

  describe('getMentorship', () => {
    it('should resolve mentee ownership using menteeId', async () => {
      mockPrisma.mentorship.findUnique.mockResolvedValue({
        id: 'm-1',
        menteeId: 'user-mentee-1',
        mentorId: 'mentor-prof-1',
        mentor: { id: 'mentor-prof-1', userId: 'user-mentor-1' },
        status: 'ACTIVE',
      });

      const result = await service.getMentorship(
        'm-1',
        'user-mentee-1',
        'mentee',
      );

      expect(prisma.mentorship.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'm-1' },
        }),
      );
      expect(result.id).toBe('m-1');
    });

    it('should resolve mentor ownership by mentor.userId', async () => {
      mockPrisma.mentorship.findUnique.mockResolvedValue({
        id: 'm-1',
        menteeId: 'user-mentee-1',
        mentorId: 'mentor-prof-1',
        mentor: { id: 'mentor-prof-1', userId: 'user-mentor-1' },
        status: 'ACTIVE',
      });

      const result = await service.getMentorship(
        'm-1',
        'user-mentor-1',
        'mentor',
      );

      expect(prisma.mentorship.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'm-1' },
        }),
      );
      expect(result.id).toBe('m-1');
    });

    it('should throw NotFoundException if mentorship does not exist', async () => {
      mockPrisma.mentorship.findUnique.mockResolvedValue(null);

      await expect(
        service.getMentorship('m-99', 'user-mentee-1', 'mentee'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('State Machine Transitions', () => {
    describe('activateMentorship (INTRO -> ACTIVE)', () => {
      it('should activate INTRO mentorship successfully', async () => {
        mockPrisma.mentorship.findUnique.mockResolvedValue({
          id: 'm-1',
          menteeId: 'user-mentee-1',
          mentor: { id: 'mentor-prof-1', userId: 'user-mentor-1' },
          status: 'INTRO',
        });
        mockPrisma.mentorship.update.mockResolvedValue({
          id: 'm-1',
          status: 'ACTIVE',
        });

        const result = await service.activateMentorship(
          'm-1',
          'user-mentee-1',
          'mentee',
        );

        expect(result.data.status).toBe('ACTIVE');
        expect(eventEmitter.emit).toHaveBeenCalledWith(
          'mentorship.activated',
          expect.objectContaining({ mentorshipId: 'm-1' }),
        );
      });

      it('should throw BadRequestException if status is not INTRO', async () => {
        mockPrisma.mentorship.findUnique.mockResolvedValue({
          id: 'm-1',
          menteeId: 'user-mentee-1',
          mentor: { id: 'mentor-prof-1', userId: 'user-mentor-1' },
          status: 'ACTIVE',
        });

        await expect(
          service.activateMentorship('m-1', 'user-mentee-1', 'mentee'),
        ).rejects.toThrow(BadRequestException);
      });
    });

    describe('pauseMentorship (ACTIVE -> PAUSED)', () => {
      it('should pause ACTIVE mentorship', async () => {
        mockPrisma.mentorship.findUnique.mockResolvedValue({
          id: 'm-1',
          menteeId: 'user-mentee-1',
          mentorId: 'mentor-prof-1',
          mentor: { id: 'mentor-prof-1', userId: 'user-mentor-1' },
          status: 'ACTIVE',
        });
        mockPrisma.mentorship.update.mockResolvedValue({
          id: 'm-1',
          status: 'PAUSED',
        });

        const result = await service.pauseMentorship('m-1', 'user-mentor-1');

        expect(result.data.status).toBe('PAUSED');
        expect(eventEmitter.emit).toHaveBeenCalledWith(
          'mentorship.paused',
          expect.objectContaining({ mentorshipId: 'm-1' }),
        );
      });

      it('should throw BadRequestException if trying to pause non-ACTIVE mentorship', async () => {
        mockPrisma.mentorship.findUnique.mockResolvedValue({
          id: 'm-1',
          menteeId: 'user-mentee-1',
          mentorId: 'mentor-prof-1',
          mentor: { id: 'mentor-prof-1', userId: 'user-mentor-1' },
          status: 'INTRO',
        });

        await expect(
          service.pauseMentorship('m-1', 'user-mentor-1'),
        ).rejects.toThrow(BadRequestException);
      });
    });

    describe('resumeMentorship (PAUSED -> ACTIVE)', () => {
      it('should resume PAUSED mentorship', async () => {
        mockPrisma.mentorship.findUnique.mockResolvedValue({
          id: 'm-1',
          menteeId: 'user-mentee-1',
          mentorId: 'mentor-prof-1',
          mentor: { id: 'mentor-prof-1', userId: 'user-mentor-1' },
          status: 'PAUSED',
        });
        mockPrisma.mentorship.update.mockResolvedValue({
          id: 'm-1',
          status: 'ACTIVE',
        });

        const result = await service.resumeMentorship('m-1', 'user-mentor-1');

        expect(result.data.status).toBe('ACTIVE');
        expect(eventEmitter.emit).toHaveBeenCalledWith(
          'mentorship.resumed',
          expect.objectContaining({ mentorshipId: 'm-1' }),
        );
      });

      it('should throw BadRequestException if trying to resume non-PAUSED mentorship', async () => {
        mockPrisma.mentorship.findUnique.mockResolvedValue({
          id: 'm-1',
          menteeId: 'user-mentee-1',
          mentorId: 'mentor-prof-1',
          mentor: { id: 'mentor-prof-1', userId: 'user-mentor-1' },
          status: 'ACTIVE',
        });

        await expect(
          service.resumeMentorship('m-1', 'user-mentor-1'),
        ).rejects.toThrow(BadRequestException);
      });
    });

    describe('completeMentorship (ACTIVE -> COMPLETED)', () => {
      it('should complete ACTIVE mentorship', async () => {
        mockPrisma.mentorship.findUnique.mockResolvedValue({
          id: 'm-1',
          menteeId: 'user-mentee-1',
          mentor: { id: 'mentor-prof-1', userId: 'user-mentor-1' },
          status: 'ACTIVE',
        });
        mockPrisma.mentorship.update.mockResolvedValue({
          id: 'm-1',
          status: 'COMPLETED',
        });

        const result = await service.completeMentorship(
          'm-1',
          'user-mentee-1',
          'mentee',
        );

        expect(result.data.status).toBe('COMPLETED');
        expect(eventEmitter.emit).toHaveBeenCalledWith(
          'mentorship.completed',
          expect.objectContaining({ mentorshipId: 'm-1' }),
        );
      });

      it('should reject completing mentorship from PAUSED state', async () => {
        mockPrisma.mentorship.findUnique.mockResolvedValue({
          id: 'm-1',
          menteeId: 'user-mentee-1',
          mentor: { id: 'mentor-prof-1', userId: 'user-mentor-1' },
          status: 'PAUSED',
        });

        await expect(
          service.completeMentorship('m-1', 'user-mentee-1', 'mentee'),
        ).rejects.toThrow(BadRequestException);
      });
    });

    describe('cancelMentorship (INTRO/ACTIVE/PAUSED -> CANCELLED)', () => {
      it('should cancel mentorship and record cancellation reason', async () => {
        mockPrisma.mentorship.findUnique.mockResolvedValue({
          id: 'm-1',
          menteeId: 'user-mentee-1',
          mentor: { id: 'mentor-prof-1', userId: 'user-mentor-1' },
          status: 'ACTIVE',
        });
        const txMock = {
          mentorship: {
            update: jest.fn().mockResolvedValue({
              id: 'm-1',
              menteeId: 'user-mentee-1',
              mentorId: 'mentor-prof-1',
              status: 'CANCELLED',
              cancellationReason: 'Schedule conflict',
            }),
          },
          booking: {
            updateMany: jest.fn().mockResolvedValue({ count: 0 }),
          },
        };
        mockPrisma.$transaction.mockImplementation(async (cb: any) =>
          cb(txMock),
        );

        const result = await service.cancelMentorship(
          'm-1',
          'user-mentee-1',
          'mentee',
          'Schedule conflict',
        );

        expect(result.data.status).toBe('CANCELLED');
        expect(txMock.mentorship.update).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              status: 'CANCELLED',
              cancellationReason: 'Schedule conflict',
            }),
          }),
        );
        expect(txMock.booking.updateMany).toHaveBeenCalled();
        expect(eventEmitter.emit).toHaveBeenCalledWith(
          'mentorship.cancelled',
          expect.objectContaining({
            mentorshipId: 'm-1',
            reason: 'Schedule conflict',
          }),
        );
      });

      it('should reject cancelling COMPLETED mentorship', async () => {
        mockPrisma.mentorship.findUnique.mockResolvedValue({
          id: 'm-1',
          menteeId: 'user-mentee-1',
          mentor: { id: 'mentor-prof-1', userId: 'user-mentor-1' },
          status: 'COMPLETED',
        });

        await expect(
          service.cancelMentorship(
            'm-1',
            'user-mentee-1',
            'mentee',
            'Too late',
          ),
        ).rejects.toThrow(BadRequestException);
      });
    });

    describe('expireStaleMentorshipsAndApplications (Cron)', () => {
      it('withdraws stale PENDING applications (>14d) with notification and cancels unpaid INTRO mentorships (>30d)', async () => {
        mockPrisma.mentorshipApplication.findMany.mockResolvedValue([
          {
            id: 'app-stale-1',
            menteeId: 'mentee-1',
            mentorId: 'mentor-1',
            mentor: { fullName: 'Dr. Jane' },
            plan: { title: 'Career Growth' },
          },
        ]);
        mockPrisma.mentorshipApplication.updateMany.mockResolvedValue({
          count: 1,
        });
        mockPrisma.notification.create.mockResolvedValue({ id: 'notif-1' });

        mockPrisma.mentorship.findMany.mockResolvedValue([
          {
            id: 'mentorship-stale-1',
            menteeId: 'mentee-2',
            mentorId: 'mentor-2',
          },
        ]);

        const txMock = {
          mentorship: {
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          },
          booking: {
            updateMany: jest.fn().mockResolvedValue({ count: 2 }),
          },
        };
        mockPrisma.$transaction.mockImplementation(async (cb: any) =>
          cb(txMock),
        );

        const result = await service.expireStaleMentorshipsAndApplications();

        expect(result).toEqual({
          expiredApplications: 1,
          expiredMentorships: 1,
        });
        expect(
          mockPrisma.mentorshipApplication.updateMany,
        ).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { id: 'app-stale-1', status: 'PENDING' },
            data: { status: 'WITHDRAWN' },
          }),
        );
        expect(mockPrisma.notification.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              userId: 'mentee-1',
              title: 'Mentorship Application Expired',
            }),
          }),
        );
        expect(txMock.mentorship.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              status: 'CANCELLED',
              cancellationReason:
                'Automatically expired after 30 days without payment',
            }),
          }),
        );
        expect(txMock.booking.updateMany).toHaveBeenCalled();
        expect(eventEmitter.emit).toHaveBeenCalledWith(
          'mentorship.cancelled',
          expect.objectContaining({
            mentorshipId: 'mentorship-stale-1',
            cancelledBy: 'system',
          }),
        );
      });
    });
  });

  describe('Mentorship Learning Goals', () => {
    describe('addMentorshipGoal', () => {
      it('creates a trimmed goal, emits mentorship.goal.assigned, and returns the created goal', async () => {
        mockPrisma.mentorship.findUnique.mockResolvedValue({
          id: 'm-1',
          menteeId: 'user-mentee-1',
          mentorId: 'mentor-prof-1',
          status: 'ACTIVE',
          mentor: {
            id: 'mentor-prof-1',
            userId: 'user-mentor-1',
            fullName: 'Dr. Jane Mentor',
          },
        });
        const createdGoal = {
          id: 'goal-1',
          mentorshipId: 'm-1',
          mentorId: 'mentor-prof-1',
          menteeId: 'user-mentee-1',
          title: 'Build a NestJS API',
          description: 'Cover auth and testing',
          isCompleted: false,
          completedAt: null,
        };
        mockPrisma.mentorshipGoal.create.mockResolvedValue(createdGoal);

        const result = await service.addMentorshipGoal('m-1', 'user-mentor-1', {
          title: '  Build a NestJS API  ',
          description: '  Cover auth and testing  ',
        });

        expect(mockPrisma.mentorshipGoal.create).toHaveBeenCalledWith({
          data: {
            mentorshipId: 'm-1',
            mentorId: 'mentor-prof-1',
            menteeId: 'user-mentee-1',
            title: 'Build a NestJS API',
            description: 'Cover auth and testing',
          },
        });
        expect(eventEmitter.emit).toHaveBeenCalledWith(
          'mentorship.goal.assigned',
          {
            mentorshipId: 'm-1',
            goalId: 'goal-1',
            menteeId: 'user-mentee-1',
            mentorName: 'Dr. Jane Mentor',
            goalTitle: 'Build a NestJS API',
          },
        );
        expect(result).toEqual({ data: createdGoal });
      });

      it('rejects adding a goal when caller is not the assigned mentor', async () => {
        mockPrisma.mentorship.findUnique.mockResolvedValue({
          id: 'm-1',
          menteeId: 'user-mentee-1',
          mentorId: 'mentor-prof-1',
          status: 'ACTIVE',
          mentor: {
            id: 'mentor-prof-1',
            userId: 'user-mentor-1',
            fullName: 'Dr. Jane Mentor',
          },
        });

        await expect(
          service.addMentorshipGoal('m-1', 'user-other-mentor', {
            title: 'Unauthorized goal',
          }),
        ).rejects.toThrow(ForbiddenException);
        expect(mockPrisma.mentorshipGoal.create).not.toHaveBeenCalled();
      });

      it('rejects adding a goal to a CANCELLED mentorship', async () => {
        mockPrisma.mentorship.findUnique.mockResolvedValue({
          id: 'm-1',
          menteeId: 'user-mentee-1',
          mentorId: 'mentor-prof-1',
          status: 'CANCELLED',
          mentor: {
            id: 'mentor-prof-1',
            userId: 'user-mentor-1',
            fullName: 'Dr. Jane Mentor',
          },
        });

        await expect(
          service.addMentorshipGoal('m-1', 'user-mentor-1', {
            title: 'Should fail',
          }),
        ).rejects.toThrow(BadRequestException);
        expect(mockPrisma.mentorshipGoal.create).not.toHaveBeenCalled();
      });

      it('rejects adding a goal to a COMPLETED mentorship', async () => {
        mockPrisma.mentorship.findUnique.mockResolvedValue({
          id: 'm-1',
          menteeId: 'user-mentee-1',
          mentorId: 'mentor-prof-1',
          status: 'COMPLETED',
          mentor: {
            id: 'mentor-prof-1',
            userId: 'user-mentor-1',
            fullName: 'Dr. Jane Mentor',
          },
        });

        await expect(
          service.addMentorshipGoal('m-1', 'user-mentor-1', {
            title: 'Should fail',
          }),
        ).rejects.toThrow(BadRequestException);
      });

      it('rejects empty whitespace-only title', async () => {
        mockPrisma.mentorship.findUnique.mockResolvedValue({
          id: 'm-1',
          menteeId: 'user-mentee-1',
          mentorId: 'mentor-prof-1',
          status: 'INTRO',
          mentor: {
            id: 'mentor-prof-1',
            userId: 'user-mentor-1',
            fullName: 'Dr. Jane Mentor',
          },
        });

        await expect(
          service.addMentorshipGoal('m-1', 'user-mentor-1', {
            title: '   ',
          }),
        ).rejects.toThrow(BadRequestException);
      });
    });

    describe('toggleMentorshipGoal', () => {
      it('allows mentee to mark an incomplete goal as completed', async () => {
        mockPrisma.mentorship.findUnique.mockResolvedValue({
          id: 'm-1',
          menteeId: 'user-mentee-1',
          mentor: { userId: 'user-mentor-1' },
        });
        mockPrisma.mentorshipGoal.findUnique.mockResolvedValue({
          id: 'goal-1',
          mentorshipId: 'm-1',
          isCompleted: false,
          completedAt: null,
        });
        mockPrisma.mentorshipGoal.update.mockResolvedValue({
          id: 'goal-1',
          mentorshipId: 'm-1',
          isCompleted: true,
          completedAt: new Date(),
        });

        const result = await service.toggleMentorshipGoal(
          'm-1',
          'goal-1',
          'user-mentee-1',
        );

        expect(mockPrisma.mentorshipGoal.update).toHaveBeenCalledWith({
          where: { id: 'goal-1' },
          data: {
            isCompleted: true,
            completedAt: expect.any(Date),
          },
        });
        expect(result.data.isCompleted).toBe(true);
      });

      it('allows mentor to uncomplete a completed goal', async () => {
        mockPrisma.mentorship.findUnique.mockResolvedValue({
          id: 'm-1',
          menteeId: 'user-mentee-1',
          mentor: { userId: 'user-mentor-1' },
        });
        mockPrisma.mentorshipGoal.findUnique.mockResolvedValue({
          id: 'goal-1',
          mentorshipId: 'm-1',
          isCompleted: true,
          completedAt: new Date(),
        });
        mockPrisma.mentorshipGoal.update.mockResolvedValue({
          id: 'goal-1',
          mentorshipId: 'm-1',
          isCompleted: false,
          completedAt: null,
        });

        const result = await service.toggleMentorshipGoal(
          'm-1',
          'goal-1',
          'user-mentor-1',
        );

        expect(mockPrisma.mentorshipGoal.update).toHaveBeenCalledWith({
          where: { id: 'goal-1' },
          data: {
            isCompleted: false,
            completedAt: null,
          },
        });
        expect(result.data.isCompleted).toBe(false);
      });

      it('rejects toggling a goal for a non-participant', async () => {
        mockPrisma.mentorship.findUnique.mockResolvedValue({
          id: 'm-1',
          menteeId: 'user-mentee-1',
          mentor: { userId: 'user-mentor-1' },
        });

        await expect(
          service.toggleMentorshipGoal('m-1', 'goal-1', 'user-outsider'),
        ).rejects.toThrow(ForbiddenException);
      });

      it('throws NotFoundException when goal belongs to a different mentorship', async () => {
        mockPrisma.mentorship.findUnique.mockResolvedValue({
          id: 'm-1',
          menteeId: 'user-mentee-1',
          mentor: { userId: 'user-mentor-1' },
        });
        mockPrisma.mentorshipGoal.findUnique.mockResolvedValue({
          id: 'goal-1',
          mentorshipId: 'm-other',
          isCompleted: false,
        });

        await expect(
          service.toggleMentorshipGoal('m-1', 'goal-1', 'user-mentee-1'),
        ).rejects.toThrow(NotFoundException);
      });
    });

    describe('deleteMentorshipGoal', () => {
      it('allows assigned mentor to delete a goal', async () => {
        mockPrisma.mentorship.findUnique.mockResolvedValue({
          id: 'm-1',
          menteeId: 'user-mentee-1',
          mentor: { userId: 'user-mentor-1' },
        });
        mockPrisma.mentorshipGoal.findUnique.mockResolvedValue({
          id: 'goal-1',
          mentorshipId: 'm-1',
        });
        mockPrisma.mentorshipGoal.delete.mockResolvedValue({ id: 'goal-1' });

        const result = await service.deleteMentorshipGoal(
          'm-1',
          'goal-1',
          'user-mentor-1',
        );

        expect(mockPrisma.mentorshipGoal.delete).toHaveBeenCalledWith({
          where: { id: 'goal-1' },
        });
        expect(result).toEqual({ message: 'Learning goal deleted' });
      });

      it('rejects deletion by another mentor or mentee', async () => {
        mockPrisma.mentorship.findUnique.mockResolvedValue({
          id: 'm-1',
          menteeId: 'user-mentee-1',
          mentor: { userId: 'user-mentor-1' },
        });

        await expect(
          service.deleteMentorshipGoal('m-1', 'goal-1', 'user-mentee-1'),
        ).rejects.toThrow(ForbiddenException);
        expect(mockPrisma.mentorshipGoal.delete).not.toHaveBeenCalled();
      });
    });

    describe('getMyAssignedGoals', () => {
      it('returns assigned goals grouped by mentorship for the mentee', async () => {
        mockPrisma.mentorship.findMany.mockResolvedValue([
          {
            id: 'm-1',
            status: 'ACTIVE',
            plan: { title: 'Backend Mastery' },
            mentor: {
              id: 'mentor-prof-1',
              slug: 'dr-jane',
              fullName: 'Dr. Jane',
              title: 'Staff Engineer',
              company: 'Acme',
            },
            goals: [
              {
                id: 'goal-1',
                title: 'Master Prisma',
                isCompleted: false,
              },
            ],
          },
        ]);

        const result = await service.getMyAssignedGoals('user-mentee-1');

        expect(mockPrisma.mentorship.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              menteeId: 'user-mentee-1',
              goals: { some: {} },
            }),
          }),
        );
        expect(result).toEqual({
          data: [
            {
              mentorshipId: 'm-1',
              mentorshipStatus: 'ACTIVE',
              planTitle: 'Backend Mastery',
              mentor: {
                id: 'mentor-prof-1',
                slug: 'dr-jane',
                fullName: 'Dr. Jane',
                title: 'Staff Engineer',
                company: 'Acme',
              },
              goals: [
                {
                  id: 'goal-1',
                  title: 'Master Prisma',
                  isCompleted: false,
                },
              ],
            },
          ],
        });
      });
    });
  });
});
