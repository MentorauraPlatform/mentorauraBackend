import {
  Injectable,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  Logger,
} from '@nestjs/common';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { StorageService } from '../../common/storage/storage.service';
import type { CurrentUserPayload } from '../../common/decorators/current-user.decorator';

export type DocumentCategory = 'cv' | 'id_document' | 'certificate';

export interface UploadedFileResult {
  url: string;
  key: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  category?: DocumentCategory;
}

export const MAX_AVATAR_SIZE_BYTES = 5 * 1024 * 1024; // 5MB
export const MAX_DOCUMENT_SIZE_BYTES = 10 * 1024 * 1024; // 10MB

const VALID_DOCUMENT_CATEGORIES = new Set<DocumentCategory>([
  'cv',
  'id_document',
  'certificate',
]);

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const STRICT_DOCUMENT_FILENAME_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(pdf|doc|docx|jpg|jpeg|png|webp)$/i;

const STRICT_AVATAR_FILENAME_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|jpeg|png|webp|gif)$/i;

const AVATAR_MIME_EXTENSIONS: Record<string, string[]> = {
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/png': ['.png'],
  'image/webp': ['.webp'],
  'image/gif': ['.gif'],
};

const DOCUMENT_MIME_EXTENSIONS: Record<string, string[]> = {
  'application/pdf': ['.pdf'],
  'application/msword': ['.doc'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': [
    '.docx',
  ],
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/png': ['.png'],
  'image/webp': ['.webp'],
};

const EXT_TO_MIME: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx':
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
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
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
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
    default:
      return false;
  }
}

@Injectable()
export class UploadsService {
  private readonly logger = new Logger(UploadsService.name);

  constructor(private readonly storageService: StorageService) {}

  private resolveValidatedExtension(
    originalname: string | undefined,
    mimeType: string,
    allowedMap: Record<string, string[]>,
  ): string {
    const allowedExtensions = allowedMap[mimeType];
    if (!allowedExtensions) {
      throw new BadRequestException(`Unsupported file type (${mimeType})`);
    }

    const ext = path.extname(originalname || '').toLowerCase();
    if (ext) {
      if (!allowedExtensions.includes(ext)) {
        throw new BadRequestException(
          `File extension "${ext}" does not match MIME type ${mimeType}.`,
        );
      }
      return ext;
    }

    return allowedExtensions[0];
  }

  async uploadAvatar(
    userId: string,
    file: Express.Multer.File,
  ): Promise<UploadedFileResult> {
    if (!file) {
      throw new BadRequestException('No file provided');
    }

    if (file.size > MAX_AVATAR_SIZE_BYTES) {
      throw new BadRequestException('Avatar file size exceeds the 5MB limit');
    }

    const ext = this.resolveValidatedExtension(
      file.originalname,
      file.mimetype,
      AVATAR_MIME_EXTENSIONS,
    );

    if (!file.buffer || !matchesMagicBytes(file.mimetype, file.buffer)) {
      throw new BadRequestException(
        'Avatar contents do not match the declared image file signature.',
      );
    }

    const uniqueFilename = `${randomUUID()}${ext}`;
    const key = `avatars/${userId}/${uniqueFilename}`;

    const uploaded = await this.storageService.uploadObject(
      key,
      file.buffer,
      file.mimetype,
      { isPublic: true },
    );

    const url =
      uploaded.url.startsWith('http://') || uploaded.url.startsWith('https://')
        ? uploaded.url
        : `/api/v1/uploads/avatar/${userId}/${uniqueFilename}`;

    this.logger.log(`Uploaded avatar ${key} for user ${userId}`);

    return {
      url,
      key: uploaded.key,
      fileName: path.basename(file.originalname || uniqueFilename),
      fileSize: file.size,
      mimeType: file.mimetype,
    };
  }

  async uploadDocument(
    userId: string,
    file: Express.Multer.File,
    category?: string,
  ): Promise<UploadedFileResult> {
    if (!file) {
      throw new BadRequestException('No file provided');
    }

    let validatedCategory: DocumentCategory | undefined;
    if (category !== undefined && category !== '') {
      if (!VALID_DOCUMENT_CATEGORIES.has(category as DocumentCategory)) {
        throw new BadRequestException(
          'Invalid document category. Allowed values: cv, id_document, certificate.',
        );
      }
      validatedCategory = category as DocumentCategory;
    }

    if (file.size > MAX_DOCUMENT_SIZE_BYTES) {
      throw new BadRequestException(
        'Document file size exceeds the 10MB limit',
      );
    }

    const ext = this.resolveValidatedExtension(
      file.originalname,
      file.mimetype,
      DOCUMENT_MIME_EXTENSIONS,
    );

    if (!file.buffer || !matchesMagicBytes(file.mimetype, file.buffer)) {
      throw new BadRequestException(
        'Document contents do not match the declared file type signature.',
      );
    }

    const uniqueFilename = `${randomUUID()}${ext}`;
    const key = `documents/${userId}/${uniqueFilename}`;

    const uploaded = await this.storageService.uploadObject(
      key,
      file.buffer,
      file.mimetype,
      { isPublic: false },
    );

    this.logger.log(
      `Uploaded private document ${key} for user ${userId}${validatedCategory ? ` (${validatedCategory})` : ''}`,
    );

    return {
      url: `/api/v1/uploads/document/${userId}/${uniqueFilename}`,
      key: uploaded.key,
      fileName: path.basename(file.originalname || uniqueFilename),
      fileSize: file.size,
      mimeType: file.mimetype,
      ...(validatedCategory ? { category: validatedCategory } : {}),
    };
  }

  async getPrivateDocument(
    ownerId: string,
    filename: string,
    user: CurrentUserPayload,
  ): Promise<{ buffer: Buffer; contentType: string; filename: string }> {
    if (!UUID_REGEX.test(ownerId)) {
      throw new BadRequestException('Invalid document owner identifier');
    }

    if (!STRICT_DOCUMENT_FILENAME_REGEX.test(filename)) {
      throw new BadRequestException('Invalid document filename');
    }

    const roleUpper = (user.role || '').toUpperCase();
    const isAdmin = roleUpper === 'ADMIN' || roleUpper === 'SUPER_ADMIN';
    if (user.userId !== ownerId && !isAdmin) {
      throw new ForbiddenException(
        'You are not authorized to access this document',
      );
    }

    const key = `documents/${ownerId}/${filename}`;
    const stored = await this.storageService.getObjectBuffer(key);
    if (!stored) {
      throw new NotFoundException('Document not found');
    }

    const ext = path.extname(filename).toLowerCase();
    return {
      buffer: stored.buffer,
      contentType:
        stored.contentType || EXT_TO_MIME[ext] || 'application/octet-stream',
      filename,
    };
  }

  async getPublicAvatar(
    ownerId: string,
    filename: string,
  ): Promise<{ buffer: Buffer; contentType: string; filename: string }> {
    if (!UUID_REGEX.test(ownerId)) {
      throw new BadRequestException('Invalid avatar owner identifier');
    }

    if (!STRICT_AVATAR_FILENAME_REGEX.test(filename)) {
      throw new BadRequestException('Invalid avatar filename');
    }

    const key = `avatars/${ownerId}/${filename}`;
    const stored = await this.storageService.getObjectBuffer(key);
    if (!stored) {
      throw new NotFoundException('Avatar not found');
    }

    const ext = path.extname(filename).toLowerCase();
    return {
      buffer: stored.buffer,
      contentType:
        stored.contentType || EXT_TO_MIME[ext] || 'application/octet-stream',
      filename,
    };
  }
}
