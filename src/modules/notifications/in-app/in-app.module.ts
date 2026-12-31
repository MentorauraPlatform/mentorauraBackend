import { Module } from '@nestjs/common';
import { InAppController } from './in-app.controller';
import { InAppService } from './in-app.service';
import { DomainNotificationsListener } from './domain-notifications.listener';
import { MailService } from '../../../common/services/mail.service';

@Module({
  controllers: [InAppController],
  providers: [InAppService, DomainNotificationsListener, MailService],
  exports: [InAppService],
})
export class InAppModule {}
