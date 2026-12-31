import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import * as fs from 'fs';
import * as path from 'path';
import type { Readable } from 'stream';

export interface UploadObjectOptions {
  isPublic?: boolean;
}

export interface UploadObjectResult {
  key: string;
  url: string;
}

export interface StoredObjectBuffer {
  buffer: Buffer;
  contentType?: string;
}

@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);
  private readonly s3Client: S3Client | null;
  private readonly cloudConfigured: boolean;
  private readonly endpoint: string;
  private readonly bucket: string;
  private readonly publicUrl: string;
  private readonly region: string;
  private readonly localBaseDir: string;

  constructor(private readonly configService: ConfigService) {
    const accountId = (
      this.configService.get<string>('R2_ACCOUNT_ID') || ''
    ).trim();
    const explicitEndpoint = (
      this.configService.get<string>('STORAGE_ENDPOINT') || ''
    ).trim();
    this.endpoint =
      explicitEndpoint ||
      (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '');

    const accessKeyId = (
      this.configService.get<string>('R2_ACCESS_KEY_ID') ||
      this.configService.get<string>('STORAGE_ACCESS_KEY') ||
      ''
    ).trim();
    const secretAccessKey = (
      this.configService.get<string>('R2_SECRET_ACCESS_KEY') ||
      this.configService.get<string>('STORAGE_SECRET_KEY') ||
      ''
    ).trim();

    this.bucket = (
      this.configService.get<string>('R2_BUCKET') ||
      this.configService.get<string>('STORAGE_BUCKET') ||
      'mentoraura'
    ).trim();
    this.publicUrl = (this.configService.get<string>('R2_PUBLIC_URL') || '')
      .trim()
      .replace(/\/+$/, '');
    this.region = (
      this.configService.get<string>('STORAGE_REGION') || 'auto'
    ).trim();

    this.localBaseDir = path.resolve(
      this.configService.get<string>('LOCAL_UPLOAD_DIR') ||
        path.resolve(process.cwd(), 'uploads'),
    );

    if (this.endpoint && accessKeyId && secretAccessKey && this.bucket) {
      this.s3Client = new S3Client({
        region: this.region,
        endpoint: this.endpoint,
        forcePathStyle: true,
        credentials: {
          accessKeyId,
          secretAccessKey,
        },
      });
      this.cloudConfigured = true;
      this.logger.log(
        `Cloudflare R2 storage initialized (bucket: ${this.bucket}, endpoint: ${this.endpoint})`,
      );
    } else {
      this.s3Client = null;
      this.cloudConfigured = false;
      const isProd =
        this.configService.get<string>('NODE_ENV') === 'production';
      if (isProd) {
        this.logger.error(
          'R2/S3 object storage credentials are incomplete in production; falling back to local disk uploads/ directory.',
        );
      } else {
        this.logger.warn(
          'R2/S3 object storage is not configured; falling back to local disk uploads/ directory.',
        );
      }
    }
  }

  isCloudConfigured(): boolean {
    return this.cloudConfigured;
  }

  getEndpoint(): string {
    return this.endpoint;
  }

  getBucket(): string {
    return this.bucket;
  }

  getPublicUrl(): string {
    return this.publicUrl;
  }

  private sanitizeKey(rawKey: string): string {
    const normalized = rawKey.replace(/\\/g, '/').replace(/^\/+/, '').trim();

    if (!normalized || normalized.includes('\0')) {
      throw new Error('Invalid storage object key');
    }

    const segments = normalized.split('/');
    for (const segment of segments) {
      if (!segment || segment === '.' || segment === '..') {
        throw new Error('Invalid storage object key');
      }
    }

    return segments.join('/');
  }

  private resolveLocalPath(normalizedKey: string): string {
    const targetPath = path.resolve(this.localBaseDir, normalizedKey);
    if (!targetPath.startsWith(this.localBaseDir + path.sep)) {
      throw new Error('Invalid storage path');
    }
    return targetPath;
  }

  private async bodyToBuffer(body: unknown): Promise<Buffer> {
    if (!body) {
      return Buffer.alloc(0);
    }
    if (Buffer.isBuffer(body)) {
      return body;
    }
    if (body instanceof Uint8Array) {
      return Buffer.from(body);
    }
    if (
      typeof body === 'object' &&
      body !== null &&
      'transformToByteArray' in body &&
      typeof (body as { transformToByteArray: () => Promise<Uint8Array> })
        .transformToByteArray === 'function'
    ) {
      const bytes = await (
        body as { transformToByteArray: () => Promise<Uint8Array> }
      ).transformToByteArray();
      return Buffer.from(bytes);
    }

    const chunks: Buffer[] = [];
    for await (const chunk of body as Readable) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  async uploadObject(
    key: string,
    buffer: Buffer,
    contentType: string,
    options?: UploadObjectOptions,
  ): Promise<UploadObjectResult> {
    const normalizedKey = this.sanitizeKey(key);
    const isPublic = Boolean(options?.isPublic);

    if (this.cloudConfigured && this.s3Client) {
      await this.s3Client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: normalizedKey,
          Body: buffer,
          ContentType: contentType,
        }),
      );

      const url =
        isPublic && this.publicUrl
          ? `${this.publicUrl}/${normalizedKey}`
          : normalizedKey;

      return { key: normalizedKey, url };
    }

    const targetPath = this.resolveLocalPath(normalizedKey);
    await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.promises.writeFile(targetPath, buffer);

    const url =
      isPublic && this.publicUrl
        ? `${this.publicUrl}/${normalizedKey}`
        : normalizedKey;

    return { key: normalizedKey, url };
  }

  async getObjectBuffer(key: string): Promise<StoredObjectBuffer | null> {
    const normalizedKey = this.sanitizeKey(key);

    if (this.cloudConfigured && this.s3Client) {
      try {
        const response = await this.s3Client.send(
          new GetObjectCommand({
            Bucket: this.bucket,
            Key: normalizedKey,
          }),
        );
        const buffer = await this.bodyToBuffer(response.Body);
        return {
          buffer,
          contentType: response.ContentType,
        };
      } catch (err: any) {
        const statusCode = err?.$metadata?.httpStatusCode;
        const name = err?.name || err?.Code;
        if (statusCode === 404 || name === 'NoSuchKey' || name === 'NotFound') {
          return null;
        }
        throw err;
      }
    }

    const targetPath = this.resolveLocalPath(normalizedKey);
    try {
      const buffer = await fs.promises.readFile(targetPath);
      return { buffer };
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        return null;
      }
      throw err;
    }
  }

  async getSignedDownloadUrl(
    key: string,
    expiresInSeconds = 300,
  ): Promise<string | null> {
    const normalizedKey = this.sanitizeKey(key);

    if (!this.cloudConfigured || !this.s3Client) {
      return null;
    }

    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: normalizedKey,
    });

    return getSignedUrl(this.s3Client, command, {
      expiresIn: expiresInSeconds,
    });
  }

  async deleteObject(key: string): Promise<void> {
    const normalizedKey = this.sanitizeKey(key);

    if (this.cloudConfigured && this.s3Client) {
      await this.s3Client.send(
        new DeleteObjectCommand({
          Bucket: this.bucket,
          Key: normalizedKey,
        }),
      );
      return;
    }

    const targetPath = this.resolveLocalPath(normalizedKey);
    try {
      await fs.promises.unlink(targetPath);
    } catch (err: any) {
      if (err?.code !== 'ENOENT') {
        throw err;
      }
    }
  }
}
