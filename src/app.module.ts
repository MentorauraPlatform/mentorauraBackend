import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';

import appConfig from './config/app.config';
import databaseConfig from './config/database.config';
import jwtConfig from './config/jwt.config';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { PrismaModule } from './common/prisma/prisma.module';
import { RedisModule } from './common/redis/redis.module';
import { RedisService } from './common/redis/redis.service';
import { RedisThrottlerStorage } from './common/redis/redis-throttler.storage';
import { StorageModule } from './common/storage/storage.module';
import { EmailQueueModule } from './common/services/email-queue.module';
import { JwtAuthGuard } from './modules/identity/auth/guards/jwt-auth.guard';

// ── Identity ────────────────────────────────────────────────────────────────
import { AuthModule } from './modules/identity/auth/auth.module';

// ── Mentor ──────────────────────────────────────────────────────────────────
import { ApplicationsModule as MentorApplicationsModule } from './modules/mentor/applications/applications.module';

// ── Mentee ──────────────────────────────────────────────────────────────────
import { OnboardingModule as MenteeOnboardingModule } from './modules/mentee/onboarding/onboarding.module';

// ── Marketplace ─────────────────────────────────────────────────────────────
import { PlansModule } from './modules/marketplace/plans/plans.module';
import { SearchModule } from './modules/marketplace/search/search.module';
import { CategoriesModule } from './modules/marketplace/categories/categories.module';
import { DiscoveryModule } from './modules/marketplace/discovery/discovery.module';

// ── Mentorship ──────────────────────────────────────────────────────────────
import { ApplicationsModule as MentorshipApplicationsModule } from './modules/mentorship/applications/applications.module';
import { LifecycleModule } from './modules/mentorship/lifecycle/lifecycle.module';
import { SessionsModule as MentorshipSessionsModule } from './modules/mentorship/sessions/sessions.module';

// ── Scheduling ──────────────────────────────────────────────────────────────
import { AvailabilityModule as SchedulingAvailabilityModule } from './modules/scheduling/availability/availability.module';
import { SlotsModule } from './modules/scheduling/slots/slots.module';
import { BookingsModule } from './modules/scheduling/bookings/bookings.module';
import { BlackoutsModule } from './modules/scheduling/blackouts/blackouts.module';
import { CalendarModule } from './modules/scheduling/calendar/calendar.module';

// ── Messaging ───────────────────────────────────────────────────────────────
import { ConversationsModule } from './modules/messaging/conversations/conversations.module';
import { MessagesModule } from './modules/messaging/messages/messages.module';
import { AttachmentsModule } from './modules/messaging/attachments/attachments.module';

// ── Uploads ─────────────────────────────────────────────────────────────────
import { UploadsModule } from './modules/uploads/uploads.module';

// ── Payments ────────────────────────────────────────────────────────────────
import { CheckoutModule } from './modules/payments/checkout/checkout.module';
import { ProvidersModule as PaymentProvidersModule } from './modules/payments/providers/providers.module';
import { WebhooksModule } from './modules/payments/webhooks/webhooks.module';

// ── Commission ──────────────────────────────────────────────────────────────
import { RulesModule } from './modules/commission/rules/rules.module';
import { CalculationModule } from './modules/commission/calculation/calculation.module';
import { RecordsModule } from './modules/commission/records/records.module';

// ── Payouts ─────────────────────────────────────────────────────────────────
import { BalanceModule } from './modules/payouts/balance/balance.module';

// ── Notifications ───────────────────────────────────────────────────────────
import { InAppModule } from './modules/notifications/in-app/in-app.module';
import { EmailModule } from './modules/notifications/email/email.module';
import { SmsModule } from './modules/notifications/sms/sms.module';

// ── Reviews ─────────────────────────────────────────────────────────────────
import { RatingsModule } from './modules/reviews/ratings/ratings.module';

// ── Administration ──────────────────────────────────────────────────────────
import { UsersModule as AdminUsersModule } from './modules/administration/users/users.module';
import { AdminMentorsModule } from './modules/administration/mentors/mentors.module';
import { ConfigurationModule } from './modules/administration/configuration/configuration.module';
import { DisputesModule } from './modules/administration/disputes/disputes.module';
import { ModerationModule as AdminModerationModule } from './modules/administration/moderation/moderation.module';
import { ReportingModule } from './modules/administration/reporting/reporting.module';
import { AdminPayoutsModule } from './modules/administration/payouts/payouts.module';

@Module({
  imports: [
    // Global config — reads .env files & custom config factories
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env'],
      load: [appConfig, databaseConfig, jwtConfig],
    }),
    EventEmitterModule.forRoot(),
    ScheduleModule.forRoot(),
    RedisModule,
    StorageModule,
    EmailQueueModule,
    ThrottlerModule.forRootAsync({
      imports: [RedisModule],
      inject: [RedisService],
      useFactory: (redisService: RedisService) => ({
        throttlers: [
          {
            ttl: 60000,
            limit: 100,
          },
        ],
        storage: new RedisThrottlerStorage(redisService),
      }),
    }),

    // Database
    PrismaModule,

    // Identity
    AuthModule,

    // Mentor
    MentorApplicationsModule,

    // Mentee
    MenteeOnboardingModule,

    // Marketplace
    PlansModule,
    SearchModule,
    CategoriesModule,
    DiscoveryModule,

    // Mentorship
    MentorshipApplicationsModule,
    LifecycleModule,
    MentorshipSessionsModule,

    // Scheduling
    SchedulingAvailabilityModule,
    SlotsModule,
    BookingsModule,
    BlackoutsModule,
    CalendarModule,

    // Messaging & Uploads
    ConversationsModule,
    MessagesModule,
    AttachmentsModule,
    UploadsModule,

    // Payments
    CheckoutModule,
    PaymentProvidersModule,
    WebhooksModule,

    // Commission
    RulesModule,
    CalculationModule,
    RecordsModule,

    // Payouts
    BalanceModule,

    // Notifications
    InAppModule,
    EmailModule,
    SmsModule,

    // Reviews
    RatingsModule,

    // Administration
    AdminUsersModule,
    AdminMentorsModule,
    ConfigurationModule,
    DisputesModule,
    AdminModerationModule,
    ReportingModule,
    AdminPayoutsModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
    {
      provide: APP_GUARD,
      useClass: JwtAuthGuard,
    },
  ],
})
export class AppModule {}
