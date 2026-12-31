import { Test, TestingModule } from '@nestjs/testing';
import { AdminUsersService } from './users.service';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { MailService } from '../../../common/services/mail.service';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { UserRole } from '@prisma/client';

describe('AdminUsersService', () => {
  let service: AdminUsersService;
  let prisma: any;
  let mailService: any;

  beforeEach(async () => {
    prisma = {
      user: {
        findUnique: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockImplementation(({ data }) =>
          Promise.resolve({
            id: 'new-admin-id',
            email: data.email,
            role: data.role,
            isActive: data.isActive,
            createdAt: new Date(),
          }),
        ),
        update: jest.fn().mockImplementation(({ where, data }) =>
          Promise.resolve({
            id: where.id,
            email: 'target@example.com',
            role: UserRole.MENTEE,
            ...data,
          }),
        ),
      },
      adminAuditLog: {
        create: jest.fn().mockResolvedValue({ id: 'audit-log-1' }),
      },
      $transaction: jest.fn().mockImplementation((cb) => cb(prisma)),
    };

    mailService = {
      sendAdminInvitationEmail: jest.fn().mockResolvedValue(true),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AdminUsersService,
        { provide: PrismaService, useValue: prisma },
        { provide: MailService, useValue: mailService },
      ],
    }).compile();

    service = module.get<AdminUsersService>(AdminUsersService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('inviteAdmin', () => {
    it('should create inactive pending admin user, send invite email, and NOT expose raw token in response', async () => {
      prisma.user.findUnique.mockResolvedValueOnce(null);

      const result = await service.inviteAdmin(
        'super-admin-id',
        {
          email: 'officer@mentoraura.com',
          role: 'ADMIN',
        },
        '127.0.0.1',
      );

      expect(result.data.email).toBe('officer@mentoraura.com');
      expect(result.data.role).toBe(UserRole.ADMIN);
      expect(result.data.isActive).toBe(false);
      expect((result as any).inviteToken).toBeUndefined();
      expect(mailService.sendAdminInvitationEmail).toHaveBeenCalledWith(
        'officer@mentoraura.com',
        UserRole.ADMIN,
        expect.any(String),
      );
      expect(prisma.adminAuditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            action: 'ADMIN_INVITED',
            adminId: 'super-admin-id',
            ipAddress: '127.0.0.1',
          }),
        }),
      );
    });

    it('should throw ConflictException if user email already exists', async () => {
      prisma.user.findUnique.mockResolvedValueOnce({ id: 'existing-id' });

      await expect(
        service.inviteAdmin('super-admin-id', {
          email: 'officer@mentoraura.com',
        }),
      ).rejects.toThrow(ConflictException);
    });
  });

  describe('toggleUserActive', () => {
    it('should disallow admin from suspending their own account', async () => {
      await expect(
        service.toggleUserActive('admin-id', 'admin-id', false),
      ).rejects.toThrow(ForbiddenException);
    });

    it('should prevent ADMIN from suspending another ADMIN', async () => {
      prisma.user.findUnique
        .mockResolvedValueOnce({
          id: 'other-admin',
          email: 'other@example.com',
          role: UserRole.ADMIN,
        })
        .mockResolvedValueOnce({ role: UserRole.ADMIN });

      await expect(
        service.toggleUserActive('admin-id', 'other-admin', false),
      ).rejects.toThrow(ForbiddenException);
    });

    it('should update user active status and write audit log with ipAddress in transaction', async () => {
      prisma.user.findUnique.mockResolvedValueOnce({
        id: 'user-2',
        email: 'user@example.com',
        role: UserRole.MENTEE,
      });

      const result = await service.toggleUserActive(
        'admin-id',
        'user-2',
        false,
        '10.0.0.1',
      );
      expect(result.data.isActive).toBe(false);
      expect(prisma.adminAuditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            action: 'USER_SUSPENDED',
            adminId: 'admin-id',
            ipAddress: '10.0.0.1',
          }),
        }),
      );
    });
  });
});
