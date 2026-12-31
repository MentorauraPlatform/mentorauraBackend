import { Injectable, Logger, Optional } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { NotificationType } from '@prisma/client';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { MailService } from '../../../common/services/mail.service';
import { InAppService } from './in-app.service';

@Injectable()
export class DomainNotificationsListener {
  private readonly logger = new Logger(DomainNotificationsListener.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly inAppService: InAppService,
    @Optional() private readonly mailService?: MailService,
  ) {}

  @OnEvent('mentorship.payment.succeeded')
  async handlePaymentSucceeded(payload: {
    paymentId: string;
    mentorshipId: string;
    userId: string;
    amount: number;
    currency: string;
  }) {
    try {
      const mentorship = await this.prisma.mentorship.findUnique({
        where: { id: payload.mentorshipId },
        include: {
          plan: { select: { title: true } },
          mentor: { select: { userId: true, fullName: true } },
          mentee: {
            select: {
              id: true,
              email: true,
              menteeProfile: { select: { fullName: true } },
            },
          },
        },
      });

      const planTitle = mentorship?.plan?.title || 'mentorship plan';
      const formattedAmount = `${payload.amount} ${payload.currency}`;

      await this.inAppService.create({
        userId: payload.userId,
        type: NotificationType.PAYMENT_RECEIVED,
        title: 'Payment Confirmed',
        message: `Your payment of ${formattedAmount} for ${planTitle} succeeded. Your mentorship is now active!`,
        data: {
          paymentId: payload.paymentId,
          mentorshipId: payload.mentorshipId,
        },
      });

      if (mentorship?.mentor?.userId) {
        const menteeName =
          mentorship.mentee?.menteeProfile?.fullName ||
          mentorship.mentee?.email?.split('@')[0] ||
          'Your mentee';
        await this.inAppService.create({
          userId: mentorship.mentor.userId,
          type: NotificationType.PAYMENT_RECEIVED,
          title: 'Mentorship Payment Received',
          message: `${menteeName} completed payment (${formattedAmount}) for ${planTitle}.`,
          data: {
            paymentId: payload.paymentId,
            mentorshipId: payload.mentorshipId,
          },
        });
      }
    } catch (err: any) {
      this.logger.error(
        `Failed to create payment succeeded notification: ${err?.message}`,
      );
    }
  }

  @OnEvent('mentorship.payment.failed')
  async handlePaymentFailed(payload: {
    paymentId: string;
    mentorshipId: string;
    userId: string;
    reason?: string;
  }) {
    try {
      await this.inAppService.create({
        userId: payload.userId,
        type: NotificationType.SYSTEM,
        title: 'Payment Failed',
        message: `Your mentorship payment could not be completed.${payload.reason ? ` Reason: ${payload.reason}` : ''} Please try again.`,
        data: {
          paymentId: payload.paymentId,
          mentorshipId: payload.mentorshipId,
        },
      });
    } catch (err: any) {
      this.logger.error(
        `Failed to create payment failed notification: ${err?.message}`,
      );
    }
  }

  @OnEvent('mentorship.application.submitted')
  async handleApplicationSubmitted(payload: {
    applicationId: string;
    menteeId: string;
    mentorId: string;
    planId: string;
  }) {
    try {
      const [mentor, mentee, plan] = await Promise.all([
        this.prisma.mentorProfile.findUnique({
          where: { id: payload.mentorId },
          select: { userId: true },
        }),
        this.prisma.user.findUnique({
          where: { id: payload.menteeId },
          select: {
            email: true,
            menteeProfile: { select: { fullName: true } },
          },
        }),
        this.prisma.plan.findUnique({
          where: { id: payload.planId },
          select: { title: true },
        }),
      ]);

      if (!mentor?.userId) return;

      const menteeName =
        mentee?.menteeProfile?.fullName ||
        mentee?.email?.split('@')[0] ||
        'A mentee';
      const planTitle = plan?.title || 'your mentorship plan';

      await this.inAppService.create({
        userId: mentor.userId,
        type: NotificationType.SYSTEM,
        title: 'New Mentorship Application',
        message: `${menteeName} applied to ${planTitle}. Review and respond from your dashboard.`,
        data: {
          applicationId: payload.applicationId,
          planId: payload.planId,
        },
      });
    } catch (err: any) {
      this.logger.error(
        `Failed to create application submitted notification: ${err?.message}`,
      );
    }
  }

  @OnEvent('mentorship.application.accepted')
  async handleApplicationAccepted(payload: {
    applicationId: string;
    mentorshipId: string;
    menteeId: string;
    mentorId: string;
    planId: string;
  }) {
    try {
      const [mentor, mentee, plan] = await Promise.all([
        this.prisma.mentorProfile.findUnique({
          where: { id: payload.mentorId },
          select: { fullName: true },
        }),
        this.prisma.user.findUnique({
          where: { id: payload.menteeId },
          select: {
            email: true,
            menteeProfile: { select: { fullName: true } },
          },
        }),
        this.prisma.plan.findUnique({
          where: { id: payload.planId },
          select: { title: true },
        }),
      ]);

      const mentorName = mentor?.fullName || 'Your mentor';
      const planTitle = plan?.title || 'your mentorship plan';
      const menteeName =
        mentee?.menteeProfile?.fullName ||
        mentee?.email?.split('@')[0] ||
        'Mentee';

      await this.inAppService.create({
        userId: payload.menteeId,
        type: NotificationType.SYSTEM,
        title: 'Mentorship Application Accepted!',
        message: `${mentorName} accepted your application for ${planTitle}. Book your free Intro Call now!`,
        data: {
          mentorshipId: payload.mentorshipId,
          applicationId: payload.applicationId,
          action: 'APPLICATION_ACCEPTED',
        },
      });

      if (mentee?.email && this.mailService) {
        await this.mailService.sendMentorshipApplicationAcceptedEmail(
          mentee.email,
          menteeName,
          mentorName,
          planTitle,
          payload.mentorshipId,
        );
      }
    } catch (err: any) {
      this.logger.error(
        `Failed to handle application accepted notification: ${err?.message}`,
      );
    }
  }

  @OnEvent('mentorship.application.rejected')
  async handleApplicationRejected(payload: {
    applicationId: string;
    menteeId: string;
    mentorId: string;
    reason?: string;
  }) {
    try {
      const mentor = await this.prisma.mentorProfile.findUnique({
        where: { id: payload.mentorId },
        select: { fullName: true },
      });
      const mentorName = mentor?.fullName || 'The mentor';
      const trimmedReason = payload.reason?.trim();
      const reasonSuffix = trimmedReason ? ` Reason: ${trimmedReason}` : '';

      await this.inAppService.create({
        userId: payload.menteeId,
        type: NotificationType.SYSTEM,
        title: 'Mentorship Application Update',
        message: `${mentorName} was unable to accept your mentorship application at this time.${reasonSuffix}`,
        data: {
          applicationId: payload.applicationId,
          mentorId: payload.mentorId,
          ...(trimmedReason ? { reason: trimmedReason } : {}),
        },
      });
    } catch (err: any) {
      this.logger.error(
        `Failed to create application rejected notification: ${err?.message}`,
      );
    }
  }

  @OnEvent('mentorship.reviewed')
  async handleMentorshipReviewed(payload: {
    reviewId: string;
    mentorshipId: string;
    mentorId: string;
    menteeId: string;
    rating: number;
  }) {
    try {
      const [mentor, mentee] = await Promise.all([
        this.prisma.mentorProfile.findUnique({
          where: { id: payload.mentorId },
          select: { userId: true },
        }),
        this.prisma.user.findUnique({
          where: { id: payload.menteeId },
          select: {
            email: true,
            menteeProfile: { select: { fullName: true } },
          },
        }),
      ]);

      if (!mentor?.userId) return;

      const menteeName =
        mentee?.menteeProfile?.fullName ||
        mentee?.email?.split('@')[0] ||
        'A mentee';

      await this.inAppService.create({
        userId: mentor.userId,
        type: NotificationType.SYSTEM,
        title: 'New Mentee Review Received',
        message: `${menteeName} left a ${payload.rating}-star review.`,
        data: {
          mentorshipId: payload.mentorshipId,
          reviewId: payload.reviewId,
          rating: payload.rating,
          action: 'VIEW_REVIEWS',
        },
      });
    } catch (err: any) {
      this.logger.error(
        `Failed to create mentorship reviewed notification: ${err?.message}`,
      );
    }
  }

  @OnEvent('mentorship.completed')
  async handleMentorshipCompleted(payload: {
    mentorshipId: string;
    menteeId: string;
    mentorId: string;
  }) {
    try {
      const mentor = await this.prisma.mentorProfile.findUnique({
        where: { id: payload.mentorId },
        select: { userId: true, fullName: true },
      });
      const mentorName = mentor?.fullName || 'your mentor';

      await Promise.all([
        this.inAppService.create({
          userId: payload.menteeId,
          type: NotificationType.SYSTEM,
          title: 'Mentorship Completed',
          message: `Your mentorship with ${mentorName} has been marked as completed. Don't forget to leave a review!`,
          data: { mentorshipId: payload.mentorshipId },
        }),
        ...(mentor?.userId
          ? [
              this.inAppService.create({
                userId: mentor.userId,
                type: NotificationType.SYSTEM,
                title: 'Mentorship Completed',
                message: 'Your mentorship has been marked as completed.',
                data: { mentorshipId: payload.mentorshipId },
              }),
            ]
          : []),
      ]);
    } catch (err: any) {
      this.logger.error(
        `Failed to create mentorship completed notification: ${err?.message}`,
      );
    }
  }

  @OnEvent('mentorship.cancelled')
  async handleMentorshipCancelled(payload: {
    mentorshipId: string;
    menteeId: string;
    mentorId: string;
    reason?: string;
    cancelledBy?: string;
  }) {
    try {
      const mentor = await this.prisma.mentorProfile.findUnique({
        where: { id: payload.mentorId },
        select: { userId: true, fullName: true },
      });
      const reasonSuffix = payload.reason ? ` Reason: ${payload.reason}` : '';

      await Promise.all([
        this.inAppService.create({
          userId: payload.menteeId,
          type: NotificationType.SYSTEM,
          title: 'Mentorship Cancelled',
          message: `Your mentorship with ${mentor?.fullName || 'your mentor'} has been cancelled.${reasonSuffix}`,
          data: { mentorshipId: payload.mentorshipId },
        }),
        ...(mentor?.userId
          ? [
              this.inAppService.create({
                userId: mentor.userId,
                type: NotificationType.SYSTEM,
                title: 'Mentorship Cancelled',
                message: `A mentorship has been cancelled.${reasonSuffix}`,
                data: { mentorshipId: payload.mentorshipId },
              }),
            ]
          : []),
      ]);
    } catch (err: any) {
      this.logger.error(
        `Failed to create mentorship cancelled notification: ${err?.message}`,
      );
    }
  }

  @OnEvent('mentorship.goal.assigned')
  async handleMentorshipGoalAssigned(payload: {
    mentorshipId: string;
    goalId: string;
    menteeId: string;
    mentorName?: string;
    goalTitle: string;
  }) {
    try {
      const mentorName = payload.mentorName || 'Your mentor';
      await this.inAppService.create({
        userId: payload.menteeId,
        type: NotificationType.SYSTEM,
        title: 'New Learning Goal Assigned',
        message: `${mentorName} added a new learning goal for you: "${payload.goalTitle}"`,
        data: {
          mentorshipId: payload.mentorshipId,
          goalId: payload.goalId,
          action: 'VIEW_GOALS',
        },
      });
    } catch (err: any) {
      this.logger.error(
        `Failed to create mentorship goal assigned notification: ${err?.message}`,
      );
    }
  }
}
