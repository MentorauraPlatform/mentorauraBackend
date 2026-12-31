import {
  Controller,
  Post,
  Get,
  Param,
  Body,
  UseInterceptors,
  UploadedFile,
  Res,
  UseGuards,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiTags,
  ApiOperation,
  ApiConsumes,
  ApiBody,
  ApiBearerAuth,
  ApiResponse,
} from '@nestjs/swagger';
import type { Response } from 'express';
import {
  UploadsService,
  MAX_AVATAR_SIZE_BYTES,
  MAX_DOCUMENT_SIZE_BYTES,
} from './uploads.service';
import { JwtAuthGuard } from '../identity/auth/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { CurrentUserPayload } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';

@ApiTags('Uploads')
@Controller({ path: 'uploads', version: '1' })
@UseGuards(JwtAuthGuard)
export class UploadsController {
  constructor(private readonly uploadsService: UploadsService) {}

  @Post('avatar')
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: 'Upload a public profile avatar image' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: { type: 'string', format: 'binary' },
      },
      required: ['file'],
    },
  })
  @ApiResponse({ status: 201, description: 'Avatar uploaded successfully' })
  @ApiResponse({ status: 400, description: 'Invalid image file or size' })
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: MAX_AVATAR_SIZE_BYTES },
    }),
  )
  async uploadAvatar(
    @CurrentUser() user: CurrentUserPayload,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return this.uploadsService.uploadAvatar(user.userId, file);
  }

  @Post('document')
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Upload a private verification document (CV, ID, certificate)',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: { type: 'string', format: 'binary' },
        category: {
          type: 'string',
          enum: ['cv', 'id_document', 'certificate'],
        },
      },
      required: ['file'],
    },
  })
  @ApiResponse({ status: 201, description: 'Document uploaded successfully' })
  @ApiResponse({ status: 400, description: 'Invalid document file or size' })
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: MAX_DOCUMENT_SIZE_BYTES },
    }),
  )
  async uploadDocument(
    @CurrentUser() user: CurrentUserPayload,
    @UploadedFile() file: Express.Multer.File,
    @Body('category') category?: string,
  ) {
    return this.uploadsService.uploadDocument(user.userId, file, category);
  }

  @Get('document/:ownerId/:filename')
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: 'Download a private verification document' })
  async getDocument(
    @CurrentUser() user: CurrentUserPayload,
    @Param('ownerId') ownerId: string,
    @Param('filename') filename: string,
    @Res() res: Response,
  ) {
    const {
      buffer,
      contentType,
      filename: safeName,
    } = await this.uploadsService.getPrivateDocument(ownerId, filename, user);

    const sanitizedName = safeName.replace(/["\\\r\n]/g, '_');
    res.setHeader('Content-Type', contentType);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${sanitizedName}"`,
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    );
    res.send(buffer);
  }

  @Public()
  @Get('avatar/:ownerId/:filename')
  @ApiOperation({ summary: 'Serve a locally-stored public avatar image' })
  async getAvatar(
    @Param('ownerId') ownerId: string,
    @Param('filename') filename: string,
    @Res() res: Response,
  ) {
    const { buffer, contentType } = await this.uploadsService.getPublicAvatar(
      ownerId,
      filename,
    );
    res.setHeader('Content-Type', contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(buffer);
  }
}
