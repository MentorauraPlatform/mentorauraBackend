import {
  IsUUID,
  IsString,
  MaxLength,
  IsNotEmpty,
  IsOptional,
} from 'class-validator';

export class CreateMentorshipApplicationDto {
  @IsUUID()
  @IsNotEmpty()
  planId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  message?: string;
}
