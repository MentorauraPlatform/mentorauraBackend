import { Module } from '@nestjs/common';
import { AdminUsersController } from './users.controller';
import { AdminUsersService } from './users.service';
import { MailService } from '../../../common/services/mail.service';
import { AuditLogsModule } from '../audit-logs/audit-logs.module';

@Module({
  imports: [AuditLogsModule],
  controllers: [AdminUsersController],
  providers: [AdminUsersService, MailService],
  exports: [AdminUsersService],
})
export class UsersModule {}
