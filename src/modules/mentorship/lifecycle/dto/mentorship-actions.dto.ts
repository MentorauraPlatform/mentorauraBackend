import {
  IsString,
  IsOptional,
  IsArray,
  IsNotEmpty,
  MaxLength,
} from 'class-validator';

export class CreateMentorshipGoalDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  title: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  description?: string;
}

export class UpdateMenteeGoalsDto {
  @IsArray()
  @IsString({ each: true })
  goals: string[];
}

export class ActivateMentorshipDto {
  @IsString()
  @IsOptional()
  reason?: string;
}

export class CancelMentorshipDto {
  @IsString()
  @IsOptional()
  reason?: string;
}

export class PauseMentorshipDto {
  @IsString()
  @IsOptional()
  reason?: string;
}

export class CompleteMentorshipDto {
  @IsString()
  @IsOptional()
  feedback?: string;
}
