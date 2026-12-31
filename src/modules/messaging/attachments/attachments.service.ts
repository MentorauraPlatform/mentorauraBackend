import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { StorageService } from '../../../common/storage/storage.service';
import type { CurrentUserPayload } from '../../../common/decorators/current-user.decorator';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';

export interface AttachmentResult {
  id: string;
  messageId: string | null;
  uploadedById?: string | null;
  fileName: string;
  fileUrl: string;
  fileType: string;
  fileSize: number;
  createdAt: Date;
}

const MAX_FILE_SIZE_BYTES = 15 * 1024 * 1024; // 15MB
const STRICT_FILENAME_REGEX = /^[0-9a-f-]{36}\.[a-z0-9]{1,8}$/i;

const MIME_ALLOWED_EXTENSIONS: Record<string, string[]> = {
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/png': ['.png'],
  'image/webp': ['.webp'],
  'image/gif': ['.gif'],
  'application/pdf': ['.pdf'],
  'text/plain': ['.txt'],
  'application/zip': ['.zip'],
  'application/x-zip-compressed': ['.zip'],
  'application/msword': ['.doc'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': [
    '.docx',
  ],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': [
    '.xlsx',
  ],
};

function matchesMagicBytes(mimeType: string, buffer: Buffer): boolean {
  if (!buffer || buffer.length === 0) return false;

  switch (mimeType) {
    case 'image/jpeg':
      return (
        buffer.length >= 3 &&
        buffer[0] === 0xff &&
        buffer[1] === 0xd8 &&
        buffer[2] === 0xff
      );
    case 'image/png':
      return (
        buffer.length >= 8 &&
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47 &&
        buffer[4] === 0x0d &&
        buffer[5] === 0x0a &&
        buffer[6] === 0x1a &&
        buffer[7] === 0x0a
      );
    case 'image/gif':
      return (
        buffer.length >= 6 &&
        buffer[0] === 0x47 &&
        buffer[1] === 0x49 &&
        buffer[2] === 0x46 &&
        buffer[3] === 0x38 &&
        (buffer[4] === 0x37 || buffer[4] === 0x39) &&
        buffer[5] === 0x61
      );
    case 'image/webp':
      return (
        buffer.length >= 12 &&
        buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buffer.subarray(8, 12).toString('ascii') === 'WEBP'
      );
    case 'application/pdf':
      return (
        buffer.length >= 4 && buffer.subarray(0, 4).toString('ascii') === '%PDF'
      );
    case 'application/zip':
    case 'application/x-zip-compressed':
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
      return (
        buffer.length >= 4 &&
        buffer[0] === 0x50 &&
        buffer[1] === 0x4b &&
        ((buffer[2] === 0x03 && buffer[3] === 0x04) ||
          (buffer[2] === 0x05 && buffer[3] === 0x06) ||
          (buffer[2] === 0x07 && buffer[3] === 0x08))
      );
    case 'application/msword':
      return (
        buffer.length >= 8 &&
        buffer[0] === 0xd0 &&
        buffer[1] === 0xcf &&
        buffer[2] === 0x11 &&
        buffer[3] === 0xe0 &&
        buffer[4] === 0xa1 &&
        buffer[5] === 0xb1 &&
        buffer[6] === 0x1a &&
        buffer[7] === 0xe1
      );
    case 'text/plain': {
      // Ensure plain text does not contain NUL bytes in sample
      const sampleLen = Math.min(buffer.length, 512);
      for (let i = 0; i < sampleLen; i++) {
        if (buffer[i] === 0x00) return false;
      }
      return true;
    }
    default:
      return false;
  }
}

@Injectable()
export class AttachmentsService {
  private readonly logger = new Logger(AttachmentsService.name);
  private readonly uploadDir = path.resolve(
    process.cwd(),
    'uploads',
    'attachments',
  );

  constructor(
    private readonly prisma: PrismaService,
    private readonly storageService: StorageService,
  ) {}

  private assertCanAccessAttachment(
    attachment: {
      uploadedById: string | null;
      message?: {
        conversation?: {
          participant1Id: string;
          participant2Id: string;
        } | null;
      } | null;
    },
    user: CurrentUserPayload,
  ): void {
    const role = user.role?.toLowerCase();
    if (role === 'admin' || role === 'super_admin') {
      return;
    }

    if (attachment.uploadedById && attachment.uploadedById === user.userId) {
      return;
    }

    const conv = attachment.message?.conversation;
    if (
      conv &&
      (conv.participant1Id === user.userId ||
        conv.participant2Id === user.userId)
    ) {
      return;
    }

    throw new ForbiddenException(
      'You are not authorized to access this attachment',
    );
  }

  /**
   * Save uploaded file and record metadata with strict MIME, extension allowlist, and magic-byte validation
   */
  async saveAttachment(
    file: Express.Multer.File,
    uploadedById: string,
    messageId?: string,
  ): Promise<AttachmentResult> {
    if (!file) {
      throw new BadRequestException('No file provided');
    }

    if (file.size > MAX_FILE_SIZE_BYTES) {
      throw new BadRequestException('File size exceeds the 15MB limit');
    }

    const allowedExtensions = MIME_ALLOWED_EXTENSIONS[file.mimetype];
    if (!allowedExtensions) {
      throw new BadRequestException(
        `Unsupported file type (${file.mimetype}). Allowed types: JPEG, PNG, GIF, WebP, PDF, TXT, DOC, DOCX, XLSX, and ZIP.`,
      );
    }

    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!ext || !allowedExtensions.includes(ext)) {
      throw new BadRequestException(
        `File extension "${ext || '(none)'}" does not match MIME type ${file.mimetype}.`,
      );
    }

    if (!file.buffer || !matchesMagicBytes(file.mimetype, file.buffer)) {
      throw new BadRequestException(
        'File contents do not match the declared file type signature.',
      );
    }

    const uniqueFileName = `${randomUUID()}${ext}`;
    await this.storageService.uploadObject(
      `attachments/${uniqueFileName}`,
      file.buffer,
      file.mimetype,
      { isPublic: false },
    );

    const fileUrl = `/api/v1/attachments/file/${uniqueFileName}`;

    const attachment = await this.prisma.messageAttachment.create({
      data: {
        messageId: messageId || null,
        uploadedById,
        fileName: path.basename(file.originalname || uniqueFileName),
        fileUrl,
        fileType: file.mimetype,
        fileSize: file.size,
      },
    });

    this.logger.log(
      `Saved attachment ${attachment.id} (${attachment.fileName}) by user ${uploadedById}`,
    );
    return attachment;
  }

  /**
   * Link existing uploaded attachments owned by uploader to a sent message
   */
  async associateAttachments(
    attachmentIds: string[],
    messageId: string,
    uploadedById: string,
  ) {
    if (!attachmentIds || attachmentIds.length === 0) return;

    await this.prisma.messageAttachment.updateMany({
      where: {
        id: { in: attachmentIds },
        uploadedById,
        messageId: null,
      },
      data: { messageId },
    });
  }

  /**
   * Find attachment metadata by ID with participant/uploader/admin authorization
   */
  async getAttachment(
    id: string,
    user: CurrentUserPayload,
  ): Promise<AttachmentResult> {
    const attachment = await this.prisma.messageAttachment.findUnique({
      where: { id },
      include: {
        message: {
          include: {
            conversation: {
              select: { participant1Id: true, participant2Id: true },
            },
          },
        },
      },
    });

    if (!attachment) {
      throw new NotFoundException(`Attachment ${id} not found`);
    }

    this.assertCanAccessAttachment(attachment, user);

    return {
      id: attachment.id,
      messageId: attachment.messageId,
      uploadedById: attachment.uploadedById,
      fileName: attachment.fileName,
      fileUrl: attachment.fileUrl,
      fileType: attachment.fileType,
      fileSize: attachment.fileSize,
      createdAt: attachment.createdAt,
    };
  }

  /**
   * Validate filename strictly, verify authorization, and return attachment buffer from R2 (with legacy disk fallback)
   */
  async getAuthorizedFile(
    filename: string,
    user: CurrentUserPayload,
  ): Promise<{ buffer: Buffer; contentType: string; originalName: string }> {
    if (!STRICT_FILENAME_REGEX.test(filename)) {
      throw new BadRequestException('Invalid attachment filename');
    }

    const expectedUrl = `/api/v1/attachments/file/${filename}`;
    const attachment = await this.prisma.messageAttachment.findFirst({
      where: { fileUrl: expectedUrl },
      include: {
        message: {
          include: {
            conversation: {
              select: { participant1Id: true, participant2Id: true },
            },
          },
        },
      },
    });

    if (!attachment) {
      throw new NotFoundException(`Attachment file ${filename} not found`);
    }

    this.assertCanAccessAttachment(attachment, user);

    const stored = await this.storageService.getObjectBuffer(
      `attachments/${filename}`,
    );
    if (stored) {
      return {
        buffer: stored.buffer,
        contentType:
          stored.contentType ||
          attachment.fileType ||
          'application/octet-stream',
        originalName: attachment.fileName,
      };
    }

    // Fallback to legacy local disk file if it exists prior to R2 migration
    const resolvedPath = path.resolve(this.uploadDir, filename);
    if (!resolvedPath.startsWith(this.uploadDir + path.sep)) {
      throw new BadRequestException('Invalid attachment path');
    }

    try {
      const buffer = await fs.promises.readFile(resolvedPath);
      return {
        buffer,
        contentType: attachment.fileType || 'application/octet-stream',
        originalName: attachment.fileName,
      };
    } catch {
      throw new NotFoundException(`File ${filename} not found`);
    }
  }
}
