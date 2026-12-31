import { ConfigService } from '@nestjs/config';
import { StorageService } from './storage.service';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const mockS3Send = jest.fn();

jest.mock('@aws-sdk/client-s3', () => {
  const actual = jest.requireActual('@aws-sdk/client-s3');
  return {
    ...actual,
    S3Client: jest.fn().mockImplementation((config) => ({
      config,
      send: mockS3Send,
    })),
  };
});

jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: jest
    .fn()
    .mockResolvedValue('https://signed.r2.example/test-key?sig=123'),
}));

function makeConfig(values: Record<string, string | undefined>): ConfigService {
  return {
    get: jest.fn((key: string) => values[key]),
  } as unknown as ConfigService;
}

describe('StorageService', () => {
  let tempDir: string;

  beforeEach(async () => {
    jest.clearAllMocks();
    tempDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'mentoraura-storage-test-'),
    );
  });

  afterEach(async () => {
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  });

  describe('Cloudflare R2 configuration', () => {
    it('constructs R2 endpoint from R2_ACCOUNT_ID and builds public URL when isPublic=true', async () => {
      mockS3Send.mockResolvedValue({});
      const config = makeConfig({
        R2_ACCOUNT_ID: 'acct-12345',
        R2_ACCESS_KEY_ID: 'test-key-id',
        R2_SECRET_ACCESS_KEY: 'test-secret-key',
        R2_BUCKET: 'mentoraura-media',
        R2_PUBLIC_URL: 'https://cdn.mentoraura.test/',
      });

      const service = new StorageService(config);

      expect(service.isCloudConfigured()).toBe(true);
      expect(service.getEndpoint()).toBe(
        'https://acct-12345.r2.cloudflarestorage.com',
      );
      expect(service.getBucket()).toBe('mentoraura-media');
      expect(service.getPublicUrl()).toBe('https://cdn.mentoraura.test');

      const uploaded = await service.uploadObject(
        'avatars/u1/pic.png',
        Buffer.from('png-data'),
        'image/png',
        { isPublic: true },
      );

      expect(mockS3Send).toHaveBeenCalledTimes(1);
      expect(uploaded).toEqual({
        key: 'avatars/u1/pic.png',
        url: 'https://cdn.mentoraura.test/avatars/u1/pic.png',
      });
    });

    it('uses explicit STORAGE_ENDPOINT when provided and keeps private object URL as key', async () => {
      mockS3Send.mockResolvedValue({});
      const config = makeConfig({
        STORAGE_ENDPOINT: 'https://custom-s3.example.com',
        STORAGE_ACCESS_KEY: 'ak',
        STORAGE_SECRET_KEY: 'sk',
        STORAGE_BUCKET: 'private-bucket',
        R2_PUBLIC_URL: 'https://cdn.mentoraura.test',
      });

      const service = new StorageService(config);

      expect(service.isCloudConfigured()).toBe(true);
      expect(service.getEndpoint()).toBe('https://custom-s3.example.com');

      const uploaded = await service.uploadObject(
        'documents/u1/cv.pdf',
        Buffer.from('%PDF-1.4'),
        'application/pdf',
        { isPublic: false },
      );

      expect(uploaded).toEqual({
        key: 'documents/u1/cv.pdf',
        url: 'documents/u1/cv.pdf',
      });
    });

    it('reads object buffer from R2 and returns null on NoSuchKey', async () => {
      const config = makeConfig({
        R2_ACCOUNT_ID: 'acct-12345',
        R2_ACCESS_KEY_ID: 'ak',
        R2_SECRET_ACCESS_KEY: 'sk',
        R2_BUCKET: 'mentoraura-media',
      });
      const service = new StorageService(config);

      mockS3Send.mockResolvedValueOnce({
        Body: {
          transformToByteArray: async () => new Uint8Array([1, 2, 3, 4]),
        },
        ContentType: 'application/pdf',
      });

      const found = await service.getObjectBuffer('documents/u1/file.pdf');
      expect(found).toEqual({
        buffer: Buffer.from([1, 2, 3, 4]),
        contentType: 'application/pdf',
      });

      const notFoundErr = Object.assign(new Error('NoSuchKey'), {
        name: 'NoSuchKey',
      });
      mockS3Send.mockRejectedValueOnce(notFoundErr);

      const missing = await service.getObjectBuffer('documents/u1/missing.pdf');
      expect(missing).toBeNull();
    });

    it('returns a signed download URL when R2 is configured', async () => {
      const config = makeConfig({
        R2_ACCOUNT_ID: 'acct-12345',
        R2_ACCESS_KEY_ID: 'ak',
        R2_SECRET_ACCESS_KEY: 'sk',
        R2_BUCKET: 'mentoraura-media',
      });
      const service = new StorageService(config);

      const url = await service.getSignedDownloadUrl(
        'documents/u1/doc.pdf',
        60,
      );
      expect(url).toBe('https://signed.r2.example/test-key?sig=123');
    });
  });

  describe('Local disk fallback', () => {
    it('falls back to local disk when R2 credentials are absent and supports upload, read, delete', async () => {
      const config = makeConfig({
        NODE_ENV: 'test',
        LOCAL_UPLOAD_DIR: tempDir,
      });
      const service = new StorageService(config);

      expect(service.isCloudConfigured()).toBe(false);

      const payload = Buffer.from('hello local storage');
      const uploaded = await service.uploadObject(
        'attachments/test-file.txt',
        payload,
        'text/plain',
        { isPublic: false },
      );

      expect(uploaded.key).toBe('attachments/test-file.txt');
      expect(uploaded.url).toBe('attachments/test-file.txt');

      const stored = await service.getObjectBuffer('attachments/test-file.txt');
      expect(stored?.buffer.equals(payload)).toBe(true);

      const signed = await service.getSignedDownloadUrl(
        'attachments/test-file.txt',
      );
      expect(signed).toBeNull();

      await service.deleteObject('attachments/test-file.txt');
      const afterDelete = await service.getObjectBuffer(
        'attachments/test-file.txt',
      );
      expect(afterDelete).toBeNull();
    });

    it('rejects path traversal keys', async () => {
      const config = makeConfig({
        NODE_ENV: 'test',
        LOCAL_UPLOAD_DIR: tempDir,
      });
      const service = new StorageService(config);

      await expect(
        service.uploadObject('../escape.txt', Buffer.from('x'), 'text/plain'),
      ).rejects.toThrow('Invalid storage object key');
    });
  });
});
