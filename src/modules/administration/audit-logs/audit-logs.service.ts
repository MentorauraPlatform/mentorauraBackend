import { Injectable, BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../common/prisma/prisma.service';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AuditLogsQuery {
  page?: number;
  limit?: number;
  action?: string;
  adminId?: string;
  targetId?: string;
}

@Injectable()
export class AuditLogsService {
  constructor(private readonly prisma: PrismaService) {}

  async findAll(query: AuditLogsQuery) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
    const skip = (page - 1) * limit;

    const where: Prisma.AdminAuditLogWhereInput = {};

    if (query.action && query.action.trim()) {
      where.action = { contains: query.action.trim(), mode: 'insensitive' };
    }

    if (query.adminId && query.adminId.trim()) {
      const adminId = query.adminId.trim();
      if (!UUID_REGEX.test(adminId)) {
        throw new BadRequestException('adminId must be a valid UUID');
      }
      where.adminId = adminId;
    }

    if (query.targetId && query.targetId.trim()) {
      const targetId = query.targetId.trim();
      if (!UUID_REGEX.test(targetId)) {
        throw new BadRequestException('targetId must be a valid UUID');
      }
      where.targetId = targetId;
    }

    const [items, total] = await Promise.all([
      this.prisma.adminAuditLog.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          admin: {
            select: {
              id: true,
              email: true,
              role: true,
              menteeProfile: { select: { fullName: true } },
            },
          },
        },
      }),
      this.prisma.adminAuditLog.count({ where }),
    ]);

    return {
      data: items,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }
}
