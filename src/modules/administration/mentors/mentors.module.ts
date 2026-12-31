import { Module } from '@nestjs/common';
import { AdminMentorsController } from './mentors.controller';
import { AdminMentorsService } from './mentors.service';
import { MentorEventsListener } from './mentor-events.listener';
import { MailService } from '../../../common/services/mail.service';
import { InAppModule } from '../../notifications/in-app/in-app.module';

@Module({
  imports: [InAppModule],
  controllers: [AdminMentorsController],
  providers: [AdminMentorsService, MentorEventsListener, MailService],
  exports: [AdminMentorsService],
})
export class AdminMentorsModule {}
