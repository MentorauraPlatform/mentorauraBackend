import {
  Controller,
  Post,
  Get,
  Param,
  ParseUUIDPipe,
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
import { AttachmentsService } from './attachments.service';
import { JwtAuthGuard } from '../../identity/auth/guards/jwt-auth.guard';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import type { CurrentUserPayload } from '../../../common/decorators/current-user.decorator';

const MAX_ATTACHMENT_SIZE_BYTES = 15 * 1024 * 1024; // 15MB

@ApiTags('Messaging Attachments')
@Controller({ path: 'attachments', version: '1' })
@UseGuards(JwtAuthGuard)
export class AttachmentsController {
  constructor(private readonly attachmentsService: AttachmentsService) {}

  @Post('upload')
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: 'Upload an attachment for a conversation message' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          format: 'binary',
        },
      },
    },
  })
  @ApiResponse({ status: 201, description: 'File uploaded successfully' })
  @ApiResponse({ status: 400, description: 'Invalid file or file too large' })
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: MAX_ATTACHMENT_SIZE_BYTES },
    }),
  )
  async uploadFile(
    @CurrentUser() user: CurrentUserPayload,
    @UploadedFile() file: Express.Multer.File,
  ) {
    const attachment = await this.attachmentsService.saveAttachment(
      file,
      user.userId,
    );
    return { data: attachment };
  }

  @Get('file/:filename')
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: 'Retrieve / stream uploaded attachment file' })
  async serveFile(
    @CurrentUser() user: CurrentUserPayload,
    @Param('filename') filename: string,
    @Res() res: Response,
  ) {
    const { buffer, contentType, originalName } =
      await this.attachmentsService.getAuthorizedFile(filename, user);
    const safeDownloadName = originalName.replace(/["\\\r\n]/g, '_');
    res.setHeader('Content-Type', contentType);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${safeDownloadName}"`,
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    );
    res.send(buffer);
  }

  @Get(':id')
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: 'Get attachment metadata by ID' })
  async getAttachment(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    const attachment = await this.attachmentsService.getAttachment(id, user);
    return { data: attachment };
  }
}
