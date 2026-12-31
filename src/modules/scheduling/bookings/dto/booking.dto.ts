import {
  IsUUID,
  IsISO8601,
  IsOptional,
  IsInt,
  Min,
  Max,
  IsString,
  IsIn,
  MaxLength,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CreateBookingDto {
  @ApiProperty({ description: 'Mentorship UUID' })
  @IsUUID()
  mentorshipId!: string;

  @ApiProperty({ description: 'Scheduled date-time in ISO 8601 format' })
  @IsISO8601()
  scheduledAt!: string;

  @ApiPropertyOptional({
    description: 'Session duration in minutes',
    default: 60,
  })
  @IsOptional()
  @IsInt()
  @Min(15)
  @Max(180)
  durationMinutes?: number;
}

export class CancelBookingDto {
  @ApiPropertyOptional({ description: 'Reason for cancellation' })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string;
}

export class NoShowBookingDto {
  @ApiPropertyOptional({
    description: 'Role reporting the no-show',
    enum: ['MENTOR', 'MENTEE'],
  })
  @IsOptional()
  @IsIn(['MENTOR', 'MENTEE'])
  reportedBy?: 'MENTOR' | 'MENTEE';

  @ApiPropertyOptional({ description: 'Optional explanation of no-show event' })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string;
}

export class RescheduleBookingDto {
  @ApiProperty({ description: 'New scheduled date-time in ISO 8601 format' })
  @IsISO8601()
  scheduledAt!: string;

  @ApiPropertyOptional({
    description: 'Optional updated session duration in minutes',
  })
  @IsOptional()
  @IsInt()
  @Min(15)
  @Max(180)
  durationMinutes?: number;
}

export class UpdateSessionNotesDto {
  @ApiProperty({ description: 'Session notes content' })
  @IsString()
  @MaxLength(10000)
  sessionNotes!: string;
}
