import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { UploadsService } from './uploads.service';
import type { StorageService } from '../../common/storage/storage.service';

const PNG_HEADER = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const JPEG_HEADER = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const PDF_HEADER = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');
const DOCX_HEADER = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);

const USER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_USER_ID = '22222222-2222-4222-8222-222222222222';
const DOC_UUID = '33333333-3333-4333-8333-333333333333';

function makeMulterFile(
  overrides: Partial<Express.Multer.File>,
): Express.Multer.File {
  return {
    fieldname: 'file',
    originalname: 'test.png',
    encoding: '7bit',
    mimetype: 'image/png',
    size: PNG_HEADER.length,
    buffer: PNG_HEADER,
    destination: '',
    filename: '',
    path: '',
    stream: null as any,
    ...overrides,
  };
}

describe('UploadsService', () => {
  let service: UploadsService;
  let storageMock: jest.Mocked<
    Pick<StorageService, 'uploadObject' | 'getObjectBuffer'>
  >;

  beforeEach(() => {
    storageMock = {
      uploadObject: jest.fn(),
      getObjectBuffer: jest.fn(),
    };
    service = new UploadsService(storageMock as unknown as StorageService);
  });

  describe('uploadAvatar', () => {
    it('uploads a valid PNG avatar as public and returns R2 public URL', async () => {
      storageMock.uploadObject.mockImplementation(async (key) => ({
        key,
        url: `https://pub-test.r2.dev/${key}`,
      }));

      const result = await service.uploadAvatar(
        USER_ID,
        makeMulterFile({
          originalname: 'profile.png',
          mimetype: 'image/png',
          buffer: PNG_HEADER,
          size: PNG_HEADER.length,
        }),
      );

      expect(storageMock.uploadObject).toHaveBeenCalledWith(
        expect.stringMatching(
          new RegExp(`^avatars/${USER_ID}/[0-9a-f-]{36}\\.png$`),
        ),
        PNG_HEADER,
        'image/png',
        { isPublic: true },
      );
      expect(result.url).toMatch(
        new RegExp(
          `^https://pub-test\\.r2\\.dev/avatars/${USER_ID}/[0-9a-f-]{36}\\.png$`,
        ),
      );
      expect(result.mimeType).toBe('image/png');
      expect(result.fileName).toBe('profile.png');
    });

    it('rejects avatar when magic bytes do not match declared MIME type', async () => {
      await expect(
        service.uploadAvatar(
          USER_ID,
          makeMulterFile({
            originalname: 'fake.png',
            mimetype: 'image/png',
            buffer: Buffer.from('<script>alert(1)</script>'),
            size: 25,
          }),
        ),
      ).rejects.toThrow(BadRequestException);
      expect(storageMock.uploadObject).not.toHaveBeenCalled();
    });

    it('rejects unsupported MIME types for avatar (e.g. PDF)', async () => {
      await expect(
        service.uploadAvatar(
          USER_ID,
          makeMulterFile({
            originalname: 'doc.pdf',
            mimetype: 'application/pdf',
            buffer: PDF_HEADER,
            size: PDF_HEADER.length,
          }),
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects avatars larger than 5MB', async () => {
      await expect(
        service.uploadAvatar(
          USER_ID,
          makeMulterFile({
            originalname: 'huge.jpg',
            mimetype: 'image/jpeg',
            buffer: JPEG_HEADER,
            size: 5 * 1024 * 1024 + 1,
          }),
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects mismatched extension vs MIME type', async () => {
      await expect(
        service.uploadAvatar(
          USER_ID,
          makeMulterFile({
            originalname: 'avatar.jpg',
            mimetype: 'image/png',
            buffer: PNG_HEADER,
            size: PNG_HEADER.length,
          }),
        ),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('uploadDocument', () => {
    it('uploads a valid PDF document privately and returns internal document route', async () => {
      storageMock.uploadObject.mockImplementation(async (key) => ({
        key,
        url: key,
      }));

      const result = await service.uploadDocument(
        USER_ID,
        makeMulterFile({
          originalname: 'resume.pdf',
          mimetype: 'application/pdf',
          buffer: PDF_HEADER,
          size: PDF_HEADER.length,
        }),
        'cv',
      );

      expect(storageMock.uploadObject).toHaveBeenCalledWith(
        expect.stringMatching(
          new RegExp(`^documents/${USER_ID}/[0-9a-f-]{36}\\.pdf$`),
        ),
        PDF_HEADER,
        'application/pdf',
        { isPublic: false },
      );
      expect(result.url).toMatch(
        new RegExp(`^/api/v1/uploads/document/${USER_ID}/[0-9a-f-]{36}\\.pdf$`),
      );
      expect(result.category).toBe('cv');
    });

    it('accepts valid DOCX documents', async () => {
      storageMock.uploadObject.mockImplementation(async (key) => ({
        key,
        url: key,
      }));

      const result = await service.uploadDocument(
        USER_ID,
        makeMulterFile({
          originalname: 'cert.docx',
          mimetype:
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          buffer: DOCX_HEADER,
          size: DOCX_HEADER.length,
        }),
        'certificate',
      );

      expect(result.key).toMatch(/\.docx$/);
      expect(result.category).toBe('certificate');
    });

    it('rejects invalid category', async () => {
      await expect(
        service.uploadDocument(
          USER_ID,
          makeMulterFile({
            originalname: 'resume.pdf',
            mimetype: 'application/pdf',
            buffer: PDF_HEADER,
            size: PDF_HEADER.length,
          }),
          'invalid_cat',
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects documents exceeding 10MB', async () => {
      await expect(
        service.uploadDocument(
          USER_ID,
          makeMulterFile({
            originalname: 'big.pdf',
            mimetype: 'application/pdf',
            buffer: PDF_HEADER,
            size: 10 * 1024 * 1024 + 1,
          }),
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects spoofed PDF magic bytes', async () => {
      await expect(
        service.uploadDocument(
          USER_ID,
          makeMulterFile({
            originalname: 'fake.pdf',
            mimetype: 'application/pdf',
            buffer: Buffer.from('not really a pdf'),
            size: 16,
          }),
        ),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('getPrivateDocument authorization', () => {
    const filename = `${DOC_UUID}.pdf`;

    it('allows document owner to download their own document', async () => {
      storageMock.getObjectBuffer.mockResolvedValue({
        buffer: PDF_HEADER,
        contentType: 'application/pdf',
      });

      const res = await service.getPrivateDocument(USER_ID, filename, {
        userId: USER_ID,
        email: 'owner@test.com',
        role: 'mentor',
      });

      expect(storageMock.getObjectBuffer).toHaveBeenCalledWith(
        `documents/${USER_ID}/${filename}`,
      );
      expect(res.buffer).toEqual(PDF_HEADER);
      expect(res.contentType).toBe('application/pdf');
    });

    it('allows ADMIN and SUPER_ADMIN to download any user document', async () => {
      storageMock.getObjectBuffer.mockResolvedValue({
        buffer: PDF_HEADER,
        contentType: 'application/pdf',
      });

      const adminRes = await service.getPrivateDocument(USER_ID, filename, {
        userId: OTHER_USER_ID,
        email: 'admin@test.com',
        role: 'ADMIN',
      });
      expect(adminRes.buffer).toEqual(PDF_HEADER);

      const superAdminRes = await service.getPrivateDocument(
        USER_ID,
        filename,
        {
          userId: OTHER_USER_ID,
          email: 'super@test.com',
          role: 'super_admin',
        },
      );
      expect(superAdminRes.buffer).toEqual(PDF_HEADER);
    });

    it('forbids another non-admin user from downloading someone else document', async () => {
      await expect(
        service.getPrivateDocument(USER_ID, filename, {
          userId: OTHER_USER_ID,
          email: 'intruder@test.com',
          role: 'mentee',
        }),
      ).rejects.toThrow(ForbiddenException);
      expect(storageMock.getObjectBuffer).not.toHaveBeenCalled();
    });

    it('rejects malformed filename or path traversal attempts', async () => {
      await expect(
        service.getPrivateDocument(USER_ID, '../secret.pdf', {
          userId: USER_ID,
          email: 'owner@test.com',
          role: 'mentor',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws NotFoundException if document does not exist in storage', async () => {
      storageMock.getObjectBuffer.mockResolvedValue(null);

      await expect(
        service.getPrivateDocument(USER_ID, filename, {
          userId: USER_ID,
          email: 'owner@test.com',
          role: 'mentor',
        }),
      ).rejects.toThrow(NotFoundException);
    });
  });
});
