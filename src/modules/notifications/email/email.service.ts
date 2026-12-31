import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import { EmailQueueService } from '../../../common/services/email-queue.service';

function escapeHtml(input: string): string {
  return String(input)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private transporter: nodemailer.Transporter | null = null;

  constructor(
    private readonly configService: ConfigService,
    @Optional() private readonly emailQueueService?: EmailQueueService,
  ) {
    const host = this.configService.get<string>('SMTP_HOST');
    const port = Number(this.configService.get<number>('SMTP_PORT', 587));
    const user =
      this.configService.get<string>('EMAIL_HOST_USER') ||
      this.configService.get<string>('SMTP_USER');
    const pass =
      this.configService.get<string>('EMAIL_HOST_PASSWORD') ||
      this.configService.get<string>('SMTP_PASS');

    if (host && user && pass) {
      this.transporter = nodemailer.createTransport({
        host,
        port,
        secure: port === 465,
        auth: { user, pass },
      });
    } else {
      this.logger.warn(
        'SMTP credentials are not configured (SMTP_HOST / SMTP_USER / SMTP_PASS). Outbound notification emails will be skipped.',
      );
    }
  }

  private getPrimaryFrontendUrl(): string {
    const raw = this.configService.get<string>(
      'FRONTEND_URL',
      'https://mentoraura.com',
    );
    const first = raw
      .split(',')
      .map((u) => u.trim().replace(/\/$/, ''))
      .find(Boolean);
    return first || 'https://mentoraura.com';
  }

  private getFromAddress(): string {
    return this.configService.get<string>(
      'EMAIL_FROM',
      'MentorAura <no-reply@mentoraura.com>',
    );
  }

  private async dispatchEmail(
    to: string,
    subject: string,
    html: string,
    label: string,
  ): Promise<boolean> {
    if (this.emailQueueService) {
      return this.emailQueueService.enqueueOrSend({
        from: this.getFromAddress(),
        to,
        subject,
        html,
      });
    }

    if (!this.transporter) {
      this.logger.debug(`Skipping ${label} to ${to} (SMTP not configured)`);
      return false;
    }

    try {
      await this.transporter.sendMail({
        from: this.getFromAddress(),
        to,
        subject,
        html,
      });
      this.logger.log(`${label} sent to ${to}`);
      return true;
    } catch (err: any) {
      this.logger.error(`Failed to send ${label} to ${to}: ${err?.message}`);
      return false;
    }
  }

  private getBaseEmail(content: string): string {
    const frontendUrl = escapeHtml(this.getPrimaryFrontendUrl());
    return `
      <!DOCTYPE html>
      <html>
        <head>
          <meta charset="utf-8">
          <style>
            body { font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; background-color: #FFFCF9; margin: 0; padding: 40px 20px; }
            .container { max-width: 560px; margin: 0 auto; background: #ffffff; border: 1px solid #E5E7EB; border-radius: 24px; padding: 40px; box-shadow: 0 10px 25px rgba(0,0,0,0.05); }
            .logo { font-size: 24px; font-weight: 900; color: #172033; text-decoration: none; margin-bottom: 24px; display: inline-block; }
            .logo span { color: #F97316; }
            h1 { color: #172033; font-size: 22px; font-weight: 800; margin-bottom: 16px; }
            p { color: #64748B; font-size: 15px; line-height: 1.6; margin-bottom: 24px; }
            .btn { display: inline-block; background-color: #F97316; color: #ffffff !important; font-weight: 700; font-size: 15px; padding: 14px 28px; border-radius: 12px; text-decoration: none; }
            .box { background-color: #FFF7ED; border-left: 4px solid #F97316; padding: 16px; border-radius: 8px; margin: 20px 0; color: #9A3412; font-size: 14px; }
            .footer { margin-top: 32px; padding-top: 24px; border-top: 1px solid #F1F5F9; font-size: 12px; color: #94A3B8; text-align: center; }
          </style>
        </head>
        <body>
          <div class="container">
            <a href="${frontendUrl}" class="logo">Mentor<span>Aura</span></a>
            ${content}
            <div class="footer">
              &copy; ${new Date().getFullYear()} MentorAura Inc. All rights reserved.
            </div>
          </div>
        </body>
      </html>
    `;
  }

  async sendOfflineMessageNotification(
    to: string,
    recipientName: string,
    senderName: string,
    messagePreview: string,
    conversationId: string,
  ): Promise<boolean> {
    if (!this.transporter && !this.emailQueueService?.isConfigured()) {
      this.logger.debug(
        `Skipping offline message email to ${to} (SMTP not configured)`,
      );
      return false;
    }

    const frontendUrl = this.getPrimaryFrontendUrl();
    const chatUrl = escapeHtml(
      `${frontendUrl}/dashboard/messages?conversationId=${encodeURIComponent(conversationId)}`,
    );

    const truncatedPreview =
      messagePreview.length > 180
        ? `${messagePreview.slice(0, 180)}...`
        : messagePreview;

    const safeSender = escapeHtml(senderName);
    const safeRecipient = escapeHtml(recipientName);
    const safePreview = escapeHtml(truncatedPreview);

    const content = `
      <h1>New message from ${safeSender}</h1>
      <p>Hi ${safeRecipient},</p>
      <p>You received a new message on MentorAura while you were offline:</p>
      <div class="box">
        <strong>${safeSender}:</strong> &ldquo;${safePreview}&rdquo;
      </div>
      <div style="text-align: center; margin: 28px 0;">
        <a href="${chatUrl}" class="btn">Reply on MentorAura</a>
      </div>
      <p style="font-size: 13px;">Log in to your dashboard to continue the conversation.</p>
    `;

    return this.dispatchEmail(
      to,
      `New message from ${senderName.replace(/[\r\n]/g, ' ')} on MentorAura`,
      this.getBaseEmail(content),
      'offline message email',
    );
  }

  async sendBookingConfirmation(
    to: string,
    recipientName: string,
    partnerName: string,
    scheduledAt: Date,
    meetingLink: string,
  ): Promise<boolean> {
    if (!this.transporter && !this.emailQueueService?.isConfigured()) {
      this.logger.debug(
        `Skipping booking confirmation email to ${to} (SMTP not configured)`,
      );
      return false;
    }

    const safeRecipient = escapeHtml(recipientName);
    const safePartner = escapeHtml(partnerName);
    const safeDate = escapeHtml(scheduledAt.toUTCString());
    const safeLink = escapeHtml(meetingLink);

    const content = `
      <h1 style="color: #059669;">Session Booking Confirmed</h1>
      <p>Hi ${safeRecipient},</p>
      <p>Your mentorship session with <strong>${safePartner}</strong> is confirmed!</p>
      <div class="box" style="border-left-color: #059669; background-color: #ECFDF5; color: #065F46;">
        <p style="margin: 0 0 8px 0;"><strong>Scheduled Time (UTC):</strong> ${safeDate}</p>
        <p style="margin: 0;"><strong>Video Meeting Room:</strong> <a href="${safeLink}" style="color: #059669; font-weight: bold;">Join Video Call</a></p>
      </div>
      <div style="text-align: center; margin: 28px 0;">
        <a href="${safeLink}" class="btn" style="background-color: #059669;">Join Meeting Room</a>
      </div>
      <p style="font-size: 13px;">Please make sure your camera and microphone are tested before the call.</p>
    `;

    return this.dispatchEmail(
      to,
      `Booking Confirmed with ${partnerName.replace(/[\r\n]/g, ' ')} - MentorAura`,
      this.getBaseEmail(content),
      'booking confirmation email',
    );
  }

  async sendBookingCancellation(
    to: string,
    recipientName: string,
    partnerName: string,
    scheduledAt: Date,
    reason: string,
  ): Promise<boolean> {
    if (!this.transporter && !this.emailQueueService?.isConfigured()) {
      this.logger.debug(
        `Skipping booking cancellation email to ${to} (SMTP not configured)`,
      );
      return false;
    }

    const safeRecipient = escapeHtml(recipientName);
    const safePartner = escapeHtml(partnerName);
    const safeDate = escapeHtml(scheduledAt.toUTCString());
    const safeReason = escapeHtml(reason);

    const content = `
      <h1 style="color: #E11D48;">Session Cancelled</h1>
      <p>Hi ${safeRecipient},</p>
      <p>Your mentorship session with <strong>${safePartner}</strong> scheduled for ${safeDate} has been cancelled.</p>
      <div class="box" style="border-left-color: #E11D48; background-color: #FFF1F2; color: #9F1239;">
        <strong>Reason:</strong> ${safeReason}
      </div>
      <p>If you would like to reschedule, please visit the mentor profile to book a new available time slot.</p>
    `;

    return this.dispatchEmail(
      to,
      `Session with ${partnerName.replace(/[\r\n]/g, ' ')} Cancelled - MentorAura`,
      this.getBaseEmail(content),
      'booking cancellation email',
    );
  }

  async sendBookingRescheduled(
    to: string,
    recipientName: string,
    partnerName: string,
    previousScheduledAt: Date,
    newScheduledAt: Date,
    meetingLink?: string | null,
  ): Promise<boolean> {
    if (!this.transporter && !this.emailQueueService?.isConfigured()) {
      this.logger.debug(
        `Skipping booking rescheduled email to ${to} (SMTP not configured)`,
      );
      return false;
    }

    const safeRecipient = escapeHtml(recipientName);
    const safePartner = escapeHtml(partnerName);
    const safeOldDate = escapeHtml(previousScheduledAt.toUTCString());
    const safeNewDate = escapeHtml(newScheduledAt.toUTCString());
    const safeLink = meetingLink ? escapeHtml(meetingLink) : null;

    const content = `
      <h1 style="color: #F97316;">Session Rescheduled</h1>
      <p>Hi ${safeRecipient},</p>
      <p>Your mentorship session with <strong>${safePartner}</strong> has been rescheduled.</p>
      <div class="box">
        <p style="margin: 0 0 8px 0;"><strong>Previous Time (UTC):</strong> ${safeOldDate}</p>
        <p style="margin: 0 0 ${safeLink ? '8px' : '0'} 0;"><strong>New Time (UTC):</strong> ${safeNewDate}</p>
        ${safeLink ? `<p style="margin: 0;"><strong>Video Meeting Room:</strong> <a href="${safeLink}" style="color: #EA580C; font-weight: bold;">Join Video Call</a></p>` : ''}
      </div>
      ${safeLink ? `<div style="text-align: center; margin: 28px 0;"><a href="${safeLink}" class="btn">Join Meeting Room</a></div>` : ''}
      <p style="font-size: 13px;">Please update your calendar with the new session time.</p>
    `;

    return this.dispatchEmail(
      to,
      `Session with ${partnerName.replace(/[\r\n]/g, ' ')} Rescheduled - MentorAura`,
      this.getBaseEmail(content),
      'booking rescheduled email',
    );
  }
}
