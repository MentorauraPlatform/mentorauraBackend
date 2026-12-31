import { Module } from '@nestjs/common';
import { InAppController } from './in-app.controller';
import { InAppService } from './in-app.service';
import { DomainNotificationsListener } from './domain-notifications.listener';

@Module({
  controllers: [InAppController],
  providers: [InAppService, DomainNotificationsListener],
  exports: [InAppService],
})
export class InAppModule {}
