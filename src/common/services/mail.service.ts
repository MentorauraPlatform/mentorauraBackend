import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import { EmailQueueService } from './email-queue.service';

@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private readonly transporter: nodemailer.Transporter | null;
  private readonly isConfigured: boolean;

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

    if (!host || !user || !pass) {
      this.isConfigured = false;
      this.transporter = null;
      this.logger.warn(
        'SMTP credentials are not configured (SMTP_HOST, EMAIL_HOST_USER/SMTP_USER, EMAIL_HOST_PASSWORD/SMTP_PASS). Outbound email delivery is disabled.',
      );
      return;
    }

    this.isConfigured = true;
    this.transporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: {
        user,
        pass,
      },
    });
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

    if (!this.isConfigured || !this.transporter) {
      this.logger.warn(`Skipping ${label} to ${to}: SMTP not configured`);
      return false;
    }

    try {
      await this.transporter.sendMail({
        from: this.getFromAddress(),
        to,
        subject,
        html,
      });
      this.logger.log(`${label} sent successfully to ${to}`);
      return true;
    } catch (error) {
      this.logger.error(`Failed to send ${label} to ${to}`, error);
      return false;
    }
  }

  private escapeHtml(value: string): string {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  private getFrontendUrl(): string {
    const raw =
      this.configService.get<string>('FRONTEND_URL') ||
      'https://mentoraura.com';
    return raw.split(',')[0].trim().replace(/\/$/, '');
  }

  private getFromAddress(): string {
    return (
      this.configService.get<string>('EMAIL_FROM') ||
      'MentorAura <noreply@mentoraura.com>'
    );
  }

  /**
   * Send high-security HTML email verification link to user
   */
  async sendVerificationEmail(
    to: string,
    fullName: string,
    token: string,
  ): Promise<boolean> {
    if (!this.isConfigured && !this.emailQueueService?.isConfigured()) {
      this.logger.warn(
        `Skipping verification email to ${to}: SMTP not configured`,
      );
      return false;
    }

    const frontendUrl = this.getFrontendUrl();
    const verificationUrl = `${frontendUrl}/verify-email?token=${encodeURIComponent(token)}`;
    const safeName = this.escapeHtml(fullName);
    const safeFrontendUrl = this.escapeHtml(frontendUrl);
    const safeVerificationUrl = this.escapeHtml(verificationUrl);

    const htmlContent = `
      <!DOCTYPE html>
      <html>
        <head>
          <meta charset="utf-8">
          <style>
            body { font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; background-color: #FFFCF9; margin: 0; padding: 40px 20px; }
            .container { max-width: 560px; margin: 0 auto; background: #ffffff; border: 1px solid #E5E7EB; border-radius: 24px; padding: 40px; box-shadow: 0 10px 25px rgba(0,0,0,0.05); }
            .logo { font-size: 24px; font-weight: 900; color: #172033; text-decoration: none; margin-bottom: 24px; display: inline-block; }
            .logo span { color: #F97316; }
            h1 { color: #172033; font-size: 24px; font-weight: 800; margin-bottom: 16px; }
            p { color: #64748B; font-size: 15px; line-height: 1.6; margin-bottom: 24px; }
            .btn { display: inline-block; background-color: #F97316; color: #ffffff !important; font-weight: 700; font-size: 16px; padding: 14px 32px; border-radius: 14px; text-decoration: none; }
            .footer { margin-top: 32px; padding-top: 24px; border-top: 1px solid #F1F5F9; font-size: 12px; color: #94A3B8; text-align: center; }
          </style>
        </head>
        <body>
          <div class="container">
            <a href="${safeFrontendUrl}" class="logo">Mentor<span>Aura</span></a>
            <h1>Verify your email address</h1>
            <p>Hi ${safeName},</p>
            <p>Welcome to MentorAura! Please confirm your email address by clicking the button below to complete your registration and activate your account.</p>
            <div style="text-align: center; margin: 32px 0;">
              <a href="${safeVerificationUrl}" class="btn" target="_blank">Verify Email Address</a>
            </div>
            <p>If the button doesn't work, copy and paste this link into your web browser:</p>
            <p style="word-break: break-all; color: #F97316; font-size: 13px;">${safeVerificationUrl}</p>
            <p>This verification link will expire soon. If you did not create a MentorAura account, please ignore this email.</p>
            <div class="footer">
              © ${new Date().getFullYear()} MentorAura Inc. All rights reserved.
            </div>
          </div>
        </body>
      </html>
    `;

    return this.dispatchEmail(
      to,
      'Verify your MentorAura account',
      htmlContent,
      'verification email',
    );
  }

  /**
   * Send 6-digit OTP code for secure password reset
   */
  async sendPasswordResetOtpEmail(
    to: string,
    fullName: string,
    otp: string,
  ): Promise<boolean> {
    if (!this.isConfigured && !this.emailQueueService?.isConfigured()) {
      this.logger.warn(
        `Skipping password reset OTP email to ${to}: SMTP not configured`,
      );
      return false;
    }

    const frontendUrl = this.getFrontendUrl();
    const safeName = this.escapeHtml(fullName);
    const safeOtp = this.escapeHtml(otp);
    const safeFrontendUrl = this.escapeHtml(frontendUrl);

    const htmlContent = `
      <!DOCTYPE html>
      <html>
        <head>
          <meta charset="utf-8">
          <style>
            body { font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; background-color: #FFFCF9; margin: 0; padding: 40px 20px; }
            .container { max-width: 560px; margin: 0 auto; background: #ffffff; border: 1px solid #E5E7EB; border-radius: 24px; padding: 40px; box-shadow: 0 10px 25px rgba(0,0,0,0.05); }
            .logo { font-size: 24px; font-weight: 900; color: #172033; text-decoration: none; margin-bottom: 24px; display: inline-block; }
            .logo span { color: #F97316; }
            h1 { color: #172033; font-size: 24px; font-weight: 800; margin-bottom: 16px; }
            p { color: #64748B; font-size: 15px; line-height: 1.6; margin-bottom: 24px; }
            .otp-box { background-color: #FFF7ED; border: 2px dashed #F97316; border-radius: 16px; padding: 20px; text-align: center; margin: 24px 0; }
            .otp-code { font-family: 'Courier New', Courier, monospace; font-size: 36px; font-weight: 900; letter-spacing: 8px; color: #EA580C; }
            .footer { margin-top: 32px; padding-top: 24px; border-top: 1px solid #F1F5F9; font-size: 12px; color: #94A3B8; text-align: center; }
          </style>
        </head>
        <body>
          <div class="container">
            <a href="${safeFrontendUrl}" class="logo">Mentor<span>Aura</span></a>
            <h1>Reset your password</h1>
            <p>Hi ${safeName},</p>
            <p>You requested a password reset for your MentorAura account. Use the 6-digit verification code below to authorize the password reset:</p>
            <div class="otp-box">
              <div class="otp-code">${safeOtp}</div>
            </div>
            <p>This verification code is valid for <strong>10 minutes</strong>. Do not share this code with anyone.</p>
            <p>If you did not request a password reset, please ignore this email or contact support if you suspect unauthorized activity.</p>
            <div class="footer">
              © ${new Date().getFullYear()} MentorAura Inc. All rights reserved.
            </div>
          </div>
        </body>
      </html>
    `;

    return this.dispatchEmail(
      to,
      `${safeOtp} is your MentorAura password reset code`,
      htmlContent,
      'password reset OTP',
    );
  }

  /**
   * Send administrative invitation email with setup token
   */
  async sendAdminInvitationEmail(
    to: string,
    role: string,
    token: string,
  ): Promise<boolean> {
    if (!this.isConfigured && !this.emailQueueService?.isConfigured()) {
      this.logger.warn(
        `Skipping admin invitation email to ${to}: SMTP not configured`,
      );
      return false;
    }

    const frontendUrl = this.getFrontendUrl();
    const inviteUrl = `${frontendUrl}/auth/admin/accept-invite?token=${encodeURIComponent(token)}`;
    const safeRole = this.escapeHtml(role);
    const safeFrontendUrl = this.escapeHtml(frontendUrl);
    const safeInviteUrl = this.escapeHtml(inviteUrl);

    const htmlContent = `
      <!DOCTYPE html>
      <html>
        <head>
          <meta charset="utf-8">
          <style>
            body { font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; background-color: #0F172A; margin: 0; padding: 40px 20px; }
            .container { max-width: 560px; margin: 0 auto; background: #1E293B; border: 1px solid #334155; border-radius: 24px; padding: 40px; box-shadow: 0 10px 25px rgba(0,0,0,0.3); color: #F8FAFC; }
            .logo { font-size: 24px; font-weight: 900; color: #F8FAFC; text-decoration: none; margin-bottom: 24px; display: inline-block; }
            .logo span { color: #F97316; }
            h1 { color: #F8FAFC; font-size: 24px; font-weight: 800; margin-bottom: 16px; }
            p { color: #94A3B8; font-size: 15px; line-height: 1.6; margin-bottom: 24px; }
            .badge { display: inline-block; background-color: rgba(56, 189, 248, 0.2); color: #38BDF8; font-size: 12px; font-weight: 700; padding: 4px 10px; border-radius: 8px; margin-bottom: 16px; }
            .btn { display: inline-block; background-color: #F97316; color: #ffffff !important; font-weight: 700; font-size: 16px; padding: 14px 32px; border-radius: 14px; text-decoration: none; }
            .footer { margin-top: 32px; padding-top: 24px; border-top: 1px solid #334155; font-size: 12px; color: #64748B; text-align: center; }
          </style>
        </head>
        <body>
          <div class="container">
            <a href="${safeFrontendUrl}" class="logo">Mentor<span>Aura</span></a>
            <div class="badge">ROLE: ${safeRole}</div>
            <h1>Administrator Invitation</h1>
            <p>You have been invited to join the MentorAura administrative team as a <strong>${safeRole}</strong>.</p>
            <p>Click the button below to accept your invitation, set your password, and activate your administrative access.</p>
            <div style="text-align: center; margin: 32px 0;">
              <a href="${safeInviteUrl}" class="btn" target="_blank">Accept Invitation & Set Password</a>
            </div>
            <p style="font-size: 13px; color: #64748B;">This invitation token expires in 48 hours. If you did not expect this invitation, please contact your platform super administrator.</p>
            <div class="footer">
              © ${new Date().getFullYear()} MentorAura Inc. Administrative Access Portal.
            </div>
          </div>
        </body>
      </html>
    `;

    return this.dispatchEmail(
      to,
      `Admin Invitation: Join the MentorAura Team (${safeRole})`,
      htmlContent,
      'admin invitation email',
    );
  }

  /**
   * Send notification when mentor application is approved
   */
  async sendMentorApplicationApprovedEmail(
    to: string,
    fullName: string,
  ): Promise<boolean> {
    if (!this.isConfigured && !this.emailQueueService?.isConfigured()) {
      this.logger.warn(
        `Skipping mentor approval email to ${to}: SMTP not configured`,
      );
      return false;
    }

    const frontendUrl = this.getFrontendUrl();
    const loginUrl = `${frontendUrl}/auth?mode=login`;
    const safeName = this.escapeHtml(fullName);
    const safeFrontendUrl = this.escapeHtml(frontendUrl);
    const safeLoginUrl = this.escapeHtml(loginUrl);

    const htmlContent = `
      <!DOCTYPE html>
      <html>
        <head>
          <meta charset="utf-8">
          <style>
            body { font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; background-color: #FFFCF9; margin: 0; padding: 40px 20px; }
            .container { max-width: 560px; margin: 0 auto; background: #ffffff; border: 1px solid #E5E7EB; border-radius: 24px; padding: 40px; box-shadow: 0 10px 25px rgba(0,0,0,0.05); }
            .logo { font-size: 24px; font-weight: 900; color: #172033; text-decoration: none; margin-bottom: 24px; display: inline-block; }
            .logo span { color: #F97316; }
            h1 { color: #059669; font-size: 24px; font-weight: 800; margin-bottom: 16px; }
            p { color: #64748B; font-size: 15px; line-height: 1.6; margin-bottom: 24px; }
            .btn { display: inline-block; background-color: #059669; color: #ffffff !important; font-weight: 700; font-size: 16px; padding: 14px 32px; border-radius: 14px; text-decoration: none; }
            .footer { margin-top: 32px; padding-top: 24px; border-top: 1px solid #F1F5F9; font-size: 12px; color: #94A3B8; text-align: center; }
          </style>
        </head>
        <body>
          <div class="container">
            <a href="${safeFrontendUrl}" class="logo">Mentor<span>Aura</span></a>
            <h1>Congratulations! Your Mentor Profile is Approved</h1>
            <p>Hi ${safeName},</p>
            <p>Great news! The MentorAura vetting team has verified your credentials and approved your mentor application.</p>
            <p>Your profile is now published live on our public directory, and mentees can discover your expertise and book mentorship sessions with you.</p>
            <div style="text-align: center; margin: 32px 0;">
              <a href="${safeLoginUrl}" class="btn" target="_blank">Access Mentor Dashboard</a>
            </div>
            <p>Log in to configure your mentorship plans, set up your calendar availability, and start guiding eager mentees.</p>
            <div class="footer">
              © ${new Date().getFullYear()} MentorAura Inc. All rights reserved.
            </div>
          </div>
        </body>
      </html>
    `;

    return this.dispatchEmail(
      to,
      'Congratulations! Your Mentor Profile is Approved - MentorAura',
      htmlContent,
      'mentor approval email',
    );
  }

  /**
   * Send notification when mentor application is rejected with feedback
   */
  async sendMentorApplicationRejectedEmail(
    to: string,
    fullName: string,
    reason: string,
  ): Promise<boolean> {
    if (!this.isConfigured && !this.emailQueueService?.isConfigured()) {
      this.logger.warn(
        `Skipping mentor rejection email to ${to}: SMTP not configured`,
      );
      return false;
    }

    const frontendUrl = this.getFrontendUrl();
    const safeName = this.escapeHtml(fullName);
    const safeReason = this.escapeHtml(reason);
    const safeFrontendUrl = this.escapeHtml(frontendUrl);

    const htmlContent = `
      <!DOCTYPE html>
      <html>
        <head>
          <meta charset="utf-8">
          <style>
            body { font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; background-color: #FFFCF9; margin: 0; padding: 40px 20px; }
            .container { max-width: 560px; margin: 0 auto; background: #ffffff; border: 1px solid #E5E7EB; border-radius: 24px; padding: 40px; box-shadow: 0 10px 25px rgba(0,0,0,0.05); }
            .logo { font-size: 24px; font-weight: 900; color: #172033; text-decoration: none; margin-bottom: 24px; display: inline-block; }
            .logo span { color: #F97316; }
            h1 { color: #E11D48; font-size: 22px; font-weight: 800; margin-bottom: 16px; }
            p { color: #64748B; font-size: 15px; line-height: 1.6; margin-bottom: 24px; }
            .reason-box { background-color: #FFF1F2; border-left: 4px solid #E11D48; padding: 16px; border-radius: 8px; margin: 24px 0; color: #9F1239; font-size: 14px; line-height: 1.5; }
            .footer { margin-top: 32px; padding-top: 24px; border-top: 1px solid #F1F5F9; font-size: 12px; color: #94A3B8; text-align: center; }
          </style>
        </head>
        <body>
          <div class="container">
            <a href="${safeFrontendUrl}" class="logo">Mentor<span>Aura</span></a>
            <h1>Update Regarding Your Mentor Application</h1>
            <p>Hi ${safeName},</p>
            <p>Thank you for your interest in becoming a mentor on MentorAura. Our vetting team has carefully reviewed your application.</p>
            <p>At this time, we are unable to approve your application for the following reason:</p>
            <div class="reason-box">
              <strong>Feedback from Reviewer:</strong><br />
              ${safeReason}
            </div>
            <p>You can update your profile details and re-apply once the requested items are addressed. If you have questions, please reply directly to this email.</p>
            <div class="footer">
              © ${new Date().getFullYear()} MentorAura Inc. All rights reserved.
            </div>
          </div>
        </body>
      </html>
    `;

    return this.dispatchEmail(
      to,
      'Update Regarding Your Mentor Application - MentorAura',
      htmlContent,
      'mentor rejection email',
    );
  }

  /**
   * Send notification email to mentee when a mentor accepts their mentorship application
   */
  async sendMentorshipApplicationAcceptedEmail(
    to: string,
    menteeName: string,
    mentorName: string,
    planTitle: string,
    mentorshipId: string,
  ): Promise<boolean> {
    if (!this.isConfigured && !this.emailQueueService?.isConfigured()) {
      this.logger.warn(
        `Skipping mentorship application accepted email to ${to}: SMTP not configured`,
      );
      return false;
    }

    const frontendUrl = this.getFrontendUrl();
    const mentorshipUrl = `${frontendUrl}/mentee/dashboard?mentorshipId=${encodeURIComponent(mentorshipId)}`;
    const safeMenteeName = this.escapeHtml(menteeName);
    const safeMentorName = this.escapeHtml(mentorName);
    const safePlanTitle = this.escapeHtml(planTitle);
    const safeFrontendUrl = this.escapeHtml(frontendUrl);
    const safeMentorshipUrl = this.escapeHtml(mentorshipUrl);

    const htmlContent = `
      <!DOCTYPE html>
      <html>
        <head>
          <meta charset="utf-8">
          <style>
            body { font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; background-color: #FFFCF9; margin: 0; padding: 40px 20px; }
            .container { max-width: 560px; margin: 0 auto; background: #ffffff; border: 1px solid #E5E7EB; border-radius: 24px; padding: 40px; box-shadow: 0 10px 25px rgba(0,0,0,0.05); }
            .logo { font-size: 24px; font-weight: 900; color: #172033; text-decoration: none; margin-bottom: 24px; display: inline-block; }
            .logo span { color: #F97316; }
            h1 { color: #059669; font-size: 24px; font-weight: 800; margin-bottom: 16px; }
            p { color: #64748B; font-size: 15px; line-height: 1.6; margin-bottom: 24px; }
            .btn { display: inline-block; background-color: #F97316; color: #ffffff !important; font-weight: 700; font-size: 16px; padding: 14px 32px; border-radius: 14px; text-decoration: none; }
            .footer { margin-top: 32px; padding-top: 24px; border-top: 1px solid #F1F5F9; font-size: 12px; color: #94A3B8; text-align: center; }
          </style>
        </head>
        <body>
          <div class="container">
            <a href="${safeFrontendUrl}" class="logo">Mentor<span>Aura</span></a>
            <h1>Mentorship Application Accepted!</h1>
            <p>Hi ${safeMenteeName},</p>
            <p>Great news! <strong>${safeMentorName}</strong> has accepted your mentorship application for <strong>${safePlanTitle}</strong>.</p>
            <p>Your next step is to book your free Intro Call so you can align on goals before activating your mentorship plan.</p>
            <div style="text-align: center; margin: 32px 0;">
              <a href="${safeMentorshipUrl}" class="btn" target="_blank">Book Your Free Intro Call</a>
            </div>
            <div class="footer">
              © ${new Date().getFullYear()} MentorAura Inc. All rights reserved.
            </div>
          </div>
        </body>
      </html>
    `;

    return this.dispatchEmail(
      to,
      `${mentorName.replace(/[\r\n]/g, ' ')} accepted your mentorship application - MentorAura`,
      htmlContent,
      'mentorship application accepted email',
    );
  }
}
