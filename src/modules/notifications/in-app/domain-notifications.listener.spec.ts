import { Test, TestingModule } from '@nestjs/testing';
import { NotificationType } from '@prisma/client';
import { DomainNotificationsListener } from './domain-notifications.listener';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { InAppService } from './in-app.service';
import { MailService } from '../../../common/services/mail.service';

describe('DomainNotificationsListener', () => {
  let listener: DomainNotificationsListener;
  let prisma: {
    mentorProfile: { findUnique: jest.Mock };
    user: { findUnique: jest.Mock };
    plan: { findUnique: jest.Mock };
  };
  let inAppService: { create: jest.Mock };
  let mailService: { sendMentorshipApplicationAcceptedEmail: jest.Mock };

  beforeEach(async () => {
    prisma = {
      mentorProfile: { findUnique: jest.fn() },
      user: { findUnique: jest.fn() },
      plan: { findUnique: jest.fn() },
    };
    inAppService = { create: jest.fn().mockResolvedValue({ id: 'notif-1' }) };
    mailService = {
      sendMentorshipApplicationAcceptedEmail: jest.fn().mockResolvedValue(true),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DomainNotificationsListener,
        { provide: PrismaService, useValue: prisma },
        { provide: InAppService, useValue: inAppService },
        { provide: MailService, useValue: mailService },
      ],
    }).compile();

    listener = module.get<DomainNotificationsListener>(
      DomainNotificationsListener,
    );
  });

  it('creates an in-app notification and sends an email on mentorship.application.accepted', async () => {
    prisma.mentorProfile.findUnique.mockResolvedValueOnce({
      fullName: 'Dr. Jane Mentor',
    });
    prisma.user.findUnique.mockResolvedValueOnce({
      email: 'mentee@example.com',
      menteeProfile: { fullName: 'Bob Mentee' },
    });
    prisma.plan.findUnique.mockResolvedValueOnce({
      title: '1-on-1 Monthly Mentorship',
    });

    await listener.handleApplicationAccepted({
      applicationId: 'app-1',
      mentorshipId: 'mentorship-1',
      menteeId: 'mentee-user-1',
      mentorId: 'mentor-prof-1',
      planId: 'plan-1',
    });

    expect(inAppService.create).toHaveBeenCalledWith({
      userId: 'mentee-user-1',
      type: NotificationType.SYSTEM,
      title: 'Mentorship Application Accepted!',
      message:
        'Dr. Jane Mentor accepted your application for 1-on-1 Monthly Mentorship. Book your free Intro Call now!',
      data: {
        mentorshipId: 'mentorship-1',
        applicationId: 'app-1',
        action: 'APPLICATION_ACCEPTED',
      },
    });

    expect(
      mailService.sendMentorshipApplicationAcceptedEmail,
    ).toHaveBeenCalledWith(
      'mentee@example.com',
      'Bob Mentee',
      'Dr. Jane Mentor',
      '1-on-1 Monthly Mentorship',
      'mentorship-1',
    );
  });

  it('creates an in-app notification for the mentor on mentorship.reviewed', async () => {
    prisma.mentorProfile.findUnique.mockResolvedValueOnce({
      userId: 'mentor-user-1',
    });
    prisma.user.findUnique.mockResolvedValueOnce({
      email: 'mentee@example.com',
      menteeProfile: { fullName: 'Bob Mentee' },
    });

    await listener.handleMentorshipReviewed({
      reviewId: 'review-1',
      mentorshipId: 'mentorship-1',
      mentorId: 'mentor-prof-1',
      menteeId: 'mentee-user-1',
      rating: 5,
    });

    expect(inAppService.create).toHaveBeenCalledWith({
      userId: 'mentor-user-1',
      type: NotificationType.SYSTEM,
      title: 'New Mentee Review Received',
      message: 'Bob Mentee left a 5-star review.',
      data: {
        mentorshipId: 'mentorship-1',
        reviewId: 'review-1',
        rating: 5,
        action: 'VIEW_REVIEWS',
      },
    });
  });

  it('includes rejection reason in notification message and data on mentorship.application.rejected', async () => {
    prisma.mentorProfile.findUnique.mockResolvedValueOnce({
      fullName: 'Dr. Jane Mentor',
    });

    await listener.handleApplicationRejected({
      applicationId: 'app-2',
      menteeId: 'mentee-user-1',
      mentorId: 'mentor-prof-1',
      reason: 'Fully booked this quarter',
    });

    expect(inAppService.create).toHaveBeenCalledWith({
      userId: 'mentee-user-1',
      type: NotificationType.SYSTEM,
      title: 'Mentorship Application Update',
      message:
        'Dr. Jane Mentor was unable to accept your mentorship application at this time. Reason: Fully booked this quarter',
      data: {
        applicationId: 'app-2',
        mentorId: 'mentor-prof-1',
        reason: 'Fully booked this quarter',
      },
    });
  });

  it('creates an in-app notification for the mentee on mentorship.goal.assigned', async () => {
    await listener.handleMentorshipGoalAssigned({
      mentorshipId: 'mentorship-1',
      goalId: 'goal-1',
      menteeId: 'mentee-user-1',
      mentorName: 'Dr. Jane Mentor',
      goalTitle: 'Ship portfolio project',
    });

    expect(inAppService.create).toHaveBeenCalledWith({
      userId: 'mentee-user-1',
      type: NotificationType.SYSTEM,
      title: 'New Learning Goal Assigned',
      message:
        'Dr. Jane Mentor added a new learning goal for you: "Ship portfolio project"',
      data: {
        mentorshipId: 'mentorship-1',
        goalId: 'goal-1',
        action: 'VIEW_GOALS',
      },
    });
  });
});
