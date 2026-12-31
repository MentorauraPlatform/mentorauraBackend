import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';

type MentorshipRole = 'mentee' | 'mentor';

@Injectable()
export class SessionsService {
  constructor(private readonly prisma: PrismaService) {}

  async findForMentorship(
    mentorshipId: string,
    userId: string,
    _role?: MentorshipRole,
  ) {
    const mentorship = await this.prisma.mentorship.findUnique({
      where: { id: mentorshipId },
      select: {
        id: true,
        menteeId: true,
        mentor: { select: { userId: true } },
      },
    });

    if (
      !mentorship ||
      (mentorship.menteeId !== userId && mentorship.mentor?.userId !== userId)
    ) {
      throw new NotFoundException('Mentorship not found');
    }

    const sessions = await this.prisma.booking.findMany({
      where: { mentorshipId },
      orderBy: { scheduledAt: 'desc' },
      select: {
        id: true,
        scheduledAt: true,
        durationMinutes: true,
        status: true,
        meetingLink: true,
        sessionNotes: true,
        cancellationReason: true,
        cancelledBy: true,
        cancelledAt: true,
        createdAt: true,
      },
    });

    return { data: sessions };
  }
}
