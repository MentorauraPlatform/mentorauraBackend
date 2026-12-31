import {
  Injectable,
  ConflictException,
  UnauthorizedException,
  NotFoundException,
  Logger,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcryptjs';
import * as crypto from 'crypto';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { MailService } from '../../../common/services/mail.service';
import { RegisterDto, UserRole } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { RefreshTokenDto } from './dto/refresh-token.dto';
import { AcceptAdminInviteDto } from './dto/accept-admin-invite.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { invalidateAuthUserCache } from './strategies/jwt.strategy';

// Pre-computed bcrypt hash (cost 12) used to equalize response timing when user email does not exist
const DUMMY_BCRYPT_HASH =
  '$2a$12$C6UzMDM.H6dfI/f/IKcEeO5J8eM3fS6V8M1j7sJ2kK8L2mN9pQ1rS';

const GENERIC_OTP_SENT_MESSAGE =
  'If an account with that email exists, a 6-digit verification code has been sent.';
const GENERIC_VERIFICATION_SENT_MESSAGE =
  'If an account with that email exists and requires verification, a verification link has been sent.';
const GENERIC_OTP_INVALID_MESSAGE = 'Invalid or expired verification code.';
const MAX_OTP_ATTEMPTS = 5;

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly mailService: MailService,
  ) {}

  private getAccessSecret(): string {
    const secret = this.configService.get<string>('jwt.secret');
    if (!secret) {
      throw new Error('JWT_SECRET is not configured');
    }
    return secret;
  }

  private getRefreshSecret(): string {
    const secret = this.configService.get<string>('jwt.refreshSecret');
    if (!secret) {
      throw new Error('JWT_REFRESH_SECRET is not configured');
    }
    return secret;
  }

  private timingSafeHexEqual(a: string, b: string): boolean {
    if (!a || !b || a.length !== b.length) {
      return false;
    }
    try {
      const bufA = Buffer.from(a, 'hex');
      const bufB = Buffer.from(b, 'hex');
      if (bufA.length !== bufB.length || bufA.length === 0) {
        return false;
      }
      return crypto.timingSafeEqual(bufA, bufB);
    } catch {
      return false;
    }
  }

  /**
   * Register a new user and create an initial profile (Mentee/Mentor) with email verification
   */
  async register(dto: RegisterDto) {
    const normalizedEmail = dto.email.trim().toLowerCase();
    const existingUser = await this.prisma.user.findUnique({
      where: { email: normalizedEmail },
    });

    if (existingUser) {
      throw new ConflictException('User with this email already exists');
    }

    const passwordHash = await bcrypt.hash(dto.password, 12);
    const isMentor = dto.isMentor ?? dto.role === UserRole.MENTOR;

    // Generate high-entropy 32-byte crypto verification token
    const rawVerificationToken = crypto.randomBytes(32).toString('hex');
    const hashedVerificationToken = crypto
      .createHash('sha256')
      .update(rawVerificationToken)
      .digest('hex');
    const emailVerificationExpires = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours expiry

    // Transaction to create User and Profile(s) atomically
    const user = await this.prisma.$transaction(async (tx) => {
      const newUser = await tx.user.create({
        data: {
          email: normalizedEmail,
          passwordHash,
          isMentor,
          role: isMentor ? 'MENTOR' : 'MENTEE',
          isEmailVerified: false,
          emailVerificationToken: hashedVerificationToken,
          emailVerificationExpires,
        },
      });

      // Create default MenteeProfile for all users
      await tx.menteeProfile.create({
        data: {
          userId: newUser.id,
          fullName: dto.fullName,
        },
      });

      // If user is a mentor, also create MentorProfile
      if (isMentor) {
        await tx.mentorProfile.create({
          data: {
            userId: newUser.id,
            fullName: dto.fullName,
            title: 'Mentor',
          },
        });
      }

      return newUser;
    });

    await this.mailService.sendVerificationEmail(
      user.email,
      dto.fullName,
      rawVerificationToken,
    );

    const isUserMentor = Boolean(user.isMentor);

    return {
      message:
        'Registration successful! Please check your email to verify your account.',
      user: {
        id: user.id,
        email: user.email,
        isMentor: isUserMentor,
        isEmailVerified: false,
      },
    };
  }

  /**
   * Verify email token and activate user account
   */
  async verifyEmail(token: string) {
    if (!token) {
      throw new UnauthorizedException('Verification token is required');
    }

    const hashedToken = crypto.createHash('sha256').update(token).digest('hex');

    const user = await this.prisma.user.findFirst({
      where: {
        emailVerificationToken: hashedToken,
        emailVerificationExpires: { gt: new Date() },
      },
    });

    if (!user) {
      throw new UnauthorizedException('Invalid or expired verification token');
    }

    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        isEmailVerified: true,
        emailVerificationToken: null,
        emailVerificationExpires: null,
      },
    });

    return {
      message: 'Email address verified successfully!',
    };
  }

  /**
   * Resend email verification link (uniform response prevents email enumeration)
   */
  async resendVerificationEmail(email: string) {
    if (!email || typeof email !== 'string') {
      return { message: GENERIC_VERIFICATION_SENT_MESSAGE };
    }

    const user = await this.prisma.user.findUnique({
      where: { email: email.trim().toLowerCase() },
      include: {
        menteeProfile: { select: { fullName: true } },
        mentorProfile: { select: { fullName: true } },
      },
    });

    if (!user || user.deletedAt || !user.isActive || user.isEmailVerified) {
      return { message: GENERIC_VERIFICATION_SENT_MESSAGE };
    }

    const rawVerificationToken = crypto.randomBytes(32).toString('hex');
    const hashedVerificationToken = crypto
      .createHash('sha256')
      .update(rawVerificationToken)
      .digest('hex');
    const emailVerificationExpires = new Date(Date.now() + 10 * 60 * 1000);

    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        emailVerificationToken: hashedVerificationToken,
        emailVerificationExpires,
      },
    });

    const fullName =
      user.menteeProfile?.fullName ?? user.mentorProfile?.fullName ?? 'User';

    await this.mailService.sendVerificationEmail(
      user.email,
      fullName,
      rawVerificationToken,
    );

    return { message: GENERIC_VERIFICATION_SENT_MESSAGE };
  }

  /**
   * Validate user credentials and return auth tokens
   */
  async login(dto: LoginDto) {
    const user = await this.prisma.user.findUnique({
      where: { email: dto.email.trim().toLowerCase() },
      include: {
        menteeProfile: { select: { fullName: true, avatarUrl: true } },
        mentorProfile: { select: { fullName: true } },
      },
    });

    if (!user) {
      // Constant-time mitigation against timing-based email enumeration
      await bcrypt.compare(dto.password, DUMMY_BCRYPT_HASH);
      throw new UnauthorizedException('Invalid email or password');
    }

    const isPasswordValid = await bcrypt.compare(
      dto.password,
      user.passwordHash,
    );

    if (!isPasswordValid || !user.isActive || user.deletedAt) {
      throw new UnauthorizedException('Invalid email or password');
    }

    if (!user.isEmailVerified) {
      throw new UnauthorizedException(
        'Please verify your email address before logging in. Check your inbox for the verification link.',
      );
    }

    const isUserMentor = Boolean(user.isMentor);
    const effectiveRole = this.getEffectiveRole(user);
    const tokens = await this.generateTokens(
      user.id,
      user.email,
      isUserMentor,
      effectiveRole,
      user.tokenVersion,
    );

    return {
      message: 'Login successful',
      user: {
        id: user.id,
        email: user.email,
        role: effectiveRole,
        isMentor: isUserMentor,
        fullName:
          user.menteeProfile?.fullName ?? user.mentorProfile?.fullName ?? '',
        avatarUrl: user.menteeProfile?.avatarUrl ?? null,
      },
      tokens,
    };
  }

  /**
   * Refresh JWT access token using a valid refresh token
   */
  async refreshToken(dto: RefreshTokenDto) {
    if (!dto?.refreshToken) {
      throw new UnauthorizedException('Refresh token is required');
    }
    try {
      const refreshSecret = this.getRefreshSecret();

      const payload = await this.jwtService.verifyAsync<{
        sub: string;
        email: string;
        isMentor: boolean;
        tokenVersion?: number;
      }>(dto.refreshToken, { secret: refreshSecret });

      if (typeof payload.tokenVersion !== 'number') {
        throw new UnauthorizedException('Invalid or expired refresh token');
      }

      const user = await this.prisma.user.findUnique({
        where: { id: payload.sub },
      });

      if (
        !user ||
        !user.isActive ||
        user.deletedAt ||
        user.tokenVersion !== payload.tokenVersion
      ) {
        throw new UnauthorizedException('Invalid or expired refresh token');
      }

      const isUserMentor = Boolean(user.isMentor);
      const effectiveRole = this.getEffectiveRole(user);
      const tokens = await this.generateTokens(
        user.id,
        user.email,
        isUserMentor,
        effectiveRole,
        user.tokenVersion,
      );

      return {
        message: 'Token refreshed successfully',
        tokens,
      };
    } catch {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }
  }

  /**
   * Logout current session by incrementing tokenVersion and evicting auth cache
   */
  async logout(userId: string) {
    await this.prisma.user.update({
      where: { id: userId },
      data: { tokenVersion: { increment: 1 } },
    });
    invalidateAuthUserCache(userId);
    return { message: 'Logged out successfully' };
  }

  /**
   * Logout from all sessions by incrementing tokenVersion and evicting auth cache
   */
  async logoutAll(userId: string) {
    await this.prisma.user.update({
      where: { id: userId },
      data: { tokenVersion: { increment: 1 } },
    });
    invalidateAuthUserCache(userId);
    return { message: 'Logged out from all sessions successfully' };
  }

  /**
   * Change password for an authenticated user and revoke existing sessions
   */
  async changePassword(userId: string, dto: ChangePasswordDto) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user || !user.isActive || user.deletedAt) {
      throw new UnauthorizedException('User account not found or inactive');
    }

    const isCurrentValid = await bcrypt.compare(
      dto.currentPassword,
      user.passwordHash,
    );
    if (!isCurrentValid) {
      throw new UnauthorizedException('Current password is incorrect');
    }

    const newPasswordHash = await bcrypt.hash(dto.newPassword, 12);

    const updated = await this.prisma.user.update({
      where: { id: user.id },
      data: {
        passwordHash: newPasswordHash,
        tokenVersion: { increment: 1 },
      },
    });

    invalidateAuthUserCache(user.id);

    const isUserMentor = Boolean(updated.isMentor);
    const effectiveRole = this.getEffectiveRole(updated);
    const tokens = await this.generateTokens(
      updated.id,
      updated.email,
      isUserMentor,
      effectiveRole,
      updated.tokenVersion,
    );

    return {
      message: 'Password changed successfully',
      tokens,
    };
  }

  /**
   * Get authenticated user profile
   */
  async getMe(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        role: true,
        isMentor: true,
        isActive: true,
        createdAt: true,
        userSkills: {
          include: {
            skill: true,
          },
        },
        menteeProfile: {
          select: {
            id: true,
            fullName: true,
            avatarUrl: true,
            headline: true,
            goals: true,
            completedGoals: true,
            interests: true,
            currentRole: true,
            educationBackground: true,
            yearsOfExperience: true,
            experienceLevel: true,
            availability: true,
            onboardingCompleted: true,
          },
        },
        mentorProfile: {
          select: {
            id: true,
            fullName: true,
            title: true,
            headline: true,
            company: true,
            bio: true,
            onboardingStatus: true,
            isVerified: true,
            rejectionReason: true,
          },
        },
      },
    });

    if (!user) {
      throw new NotFoundException('User profile not found');
    }

    const role = this.getEffectiveRole(user);

    return {
      data: {
        ...user,
        role,
      },
    };
  }

  /**
   * Accept admin invitation, set initial password, and activate account
   */
  async acceptAdminInvite(dto: AcceptAdminInviteDto) {
    if (!dto.token) {
      throw new UnauthorizedException('Invitation token is required');
    }

    const hashedToken = crypto
      .createHash('sha256')
      .update(dto.token)
      .digest('hex');

    const user = await this.prisma.user.findFirst({
      where: {
        invitationToken: hashedToken,
        invitationExpires: { gt: new Date() },
      },
      include: {
        menteeProfile: true,
      },
    });

    if (!user) {
      throw new UnauthorizedException('Invalid or expired invitation token');
    }

    const passwordHash = await bcrypt.hash(dto.password, 12);

    const updated = await this.prisma.user.update({
      where: { id: user.id },
      data: {
        passwordHash,
        isActive: true,
        isEmailVerified: true,
        invitationToken: null,
        invitationExpires: null,
        tokenVersion: { increment: 1 },
      },
    });

    invalidateAuthUserCache(updated.id);

    if (dto.fullName) {
      await this.prisma.menteeProfile.upsert({
        where: { userId: user.id },
        update: { fullName: dto.fullName },
        create: { userId: user.id, fullName: dto.fullName },
      });
    }

    const effectiveRole = this.getEffectiveRole(updated);
    const tokens = await this.generateTokens(
      updated.id,
      updated.email,
      false,
      effectiveRole,
      updated.tokenVersion,
    );

    return {
      message: 'Administrative account activated successfully',
      user: {
        id: updated.id,
        email: updated.email,
        role: effectiveRole,
        fullName:
          dto.fullName || user.menteeProfile?.fullName || 'Administrator',
      },
      tokens,
    };
  }

  /**
   * Request 6-digit OTP for password reset (uniform response prevents email enumeration)
   */
  async requestPasswordResetOtp(email: string) {
    if (!email || typeof email !== 'string') {
      return { message: GENERIC_OTP_SENT_MESSAGE };
    }

    const cleanEmail = email.trim().toLowerCase();
    const user = await this.prisma.user.findUnique({
      where: { email: cleanEmail },
      include: {
        menteeProfile: { select: { fullName: true } },
        mentorProfile: { select: { fullName: true } },
      },
    });

    if (!user || !user.isActive || user.deletedAt) {
      return { message: GENERIC_OTP_SENT_MESSAGE };
    }

    const rawOtp = crypto.randomInt(100000, 1000000).toString();
    const otpHash = crypto.createHash('sha256').update(rawOtp).digest('hex');
    const otpExpires = new Date(Date.now() + 10 * 60 * 1000); // 10 mins

    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        passwordResetOtpHash: otpHash,
        passwordResetOtpExpires: otpExpires,
        passwordResetOtpAttempts: 0,
      },
    });

    const fullName =
      user.menteeProfile?.fullName ?? user.mentorProfile?.fullName ?? 'User';

    try {
      await this.mailService.sendPasswordResetOtpEmail(
        user.email,
        fullName,
        rawOtp,
      );
    } catch (error) {
      this.logger.error('Failed to dispatch password reset email', error);
    }

    return { message: GENERIC_OTP_SENT_MESSAGE };
  }

  /**
   * Verify 6-digit OTP code validity (timing-safe + uniform errors + atomic attempt counter)
   */
  async verifyPasswordResetOtp(email: string, otp: string) {
    const user = await this.prisma.user.findUnique({
      where: { email: email.trim().toLowerCase() },
    });

    if (
      !user ||
      !user.isActive ||
      user.deletedAt ||
      user.passwordResetOtpAttempts >= MAX_OTP_ATTEMPTS ||
      !user.passwordResetOtpHash ||
      !user.passwordResetOtpExpires ||
      user.passwordResetOtpExpires < new Date()
    ) {
      throw new UnauthorizedException(GENERIC_OTP_INVALID_MESSAGE);
    }

    const computedHash = crypto.createHash('sha256').update(otp).digest('hex');
    const isMatch = this.timingSafeHexEqual(
      computedHash,
      user.passwordResetOtpHash,
    );

    if (!isMatch) {
      await this.prisma.user.updateMany({
        where: {
          id: user.id,
          passwordResetOtpAttempts: { lt: MAX_OTP_ATTEMPTS },
        },
        data: {
          passwordResetOtpAttempts: { increment: 1 },
        },
      });
      throw new UnauthorizedException(GENERIC_OTP_INVALID_MESSAGE);
    }

    return {
      message: 'Verification code confirmed.',
      valid: true,
    };
  }

  /**
   * Reset user password using verified 6-digit OTP code
   */
  async resetPasswordWithOtp(email: string, otp: string, newPassword: string) {
    const user = await this.prisma.user.findUnique({
      where: { email: email.trim().toLowerCase() },
    });

    if (
      !user ||
      !user.isActive ||
      user.deletedAt ||
      user.passwordResetOtpAttempts >= MAX_OTP_ATTEMPTS ||
      !user.passwordResetOtpHash ||
      !user.passwordResetOtpExpires ||
      user.passwordResetOtpExpires < new Date()
    ) {
      throw new UnauthorizedException(GENERIC_OTP_INVALID_MESSAGE);
    }

    const computedHash = crypto.createHash('sha256').update(otp).digest('hex');
    const isMatch = this.timingSafeHexEqual(
      computedHash,
      user.passwordResetOtpHash,
    );

    if (!isMatch) {
      await this.prisma.user.updateMany({
        where: {
          id: user.id,
          passwordResetOtpAttempts: { lt: MAX_OTP_ATTEMPTS },
        },
        data: {
          passwordResetOtpAttempts: { increment: 1 },
        },
      });
      throw new UnauthorizedException(GENERIC_OTP_INVALID_MESSAGE);
    }

    const newPasswordHash = await bcrypt.hash(newPassword, 12);

    const updateRes = await this.prisma.user.updateMany({
      where: {
        id: user.id,
        passwordResetOtpHash: user.passwordResetOtpHash,
        passwordResetOtpAttempts: { lt: MAX_OTP_ATTEMPTS },
        passwordResetOtpExpires: { gt: new Date() },
      },
      data: {
        passwordHash: newPasswordHash,
        passwordResetOtpHash: null,
        passwordResetOtpExpires: null,
        passwordResetOtpAttempts: 0,
        tokenVersion: { increment: 1 },
      },
    });

    if (updateRes.count !== 1) {
      throw new UnauthorizedException(GENERIC_OTP_INVALID_MESSAGE);
    }

    invalidateAuthUserCache(user.id);

    return {
      message:
        'Your password has been reset successfully! You can now log in with your new password.',
    };
  }

  getEffectiveRole(user: {
    role?: string | null;
    isMentor?: boolean | null;
  }): string {
    const r = (user.role || '').toUpperCase();
    if (r === 'SUPER_ADMIN') {
      return 'super_admin';
    }
    if (r === 'ADMIN') {
      return 'admin';
    }
    return user.isMentor ? 'mentor' : 'mentee';
  }

  /**
   * Generate Access Token and Refresh Token pair
   */
  private async generateTokens(
    userId: string,
    email: string,
    isMentor: boolean,
    userRole: string | undefined,
    tokenVersion: number,
  ) {
    const role = userRole || (isMentor ? 'mentor' : 'mentee');
    const payload = { sub: userId, email, isMentor, role, tokenVersion };

    const accessSecret = this.getAccessSecret();
    const accessExpiresIn =
      this.configService.get<string>('jwt.expiresIn') ?? '15m';

    const refreshSecret = this.getRefreshSecret();
    const refreshExpiresIn =
      this.configService.get<string>('jwt.refreshExpiresIn') ?? '7d';

    const accessToken = await this.jwtService.signAsync(payload, {
      secret: accessSecret,
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      expiresIn: accessExpiresIn as any,
    });

    const refreshToken = await this.jwtService.signAsync(payload, {
      secret: refreshSecret,
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      expiresIn: refreshExpiresIn as any,
    });

    return {
      accessToken,
      refreshToken,
      tokenType: 'Bearer',
      expiresIn: accessExpiresIn,
    };
  }
}
