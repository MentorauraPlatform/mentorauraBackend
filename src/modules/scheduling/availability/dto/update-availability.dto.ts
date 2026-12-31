import {
  IsOptional,
  IsString,
  IsArray,
  ValidateNested,
  Matches,
  ArrayMaxSize,
  IsIn,
  MaxLength,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';

const TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const VALID_DAYS = [
  'monday',
  'mon',
  'tuesday',
  'tue',
  'wednesday',
  'wed',
  'thursday',
  'thu',
  'friday',
  'fri',
  'saturday',
  'sat',
  'sunday',
  'sun',
];

export class DayTimeWindowDto {
  @IsString()
  @Matches(TIME_PATTERN, { message: 'start must be in HH:MM (24-hour) format' })
  start!: string;

  @IsString()
  @Matches(TIME_PATTERN, { message: 'end must be in HH:MM (24-hour) format' })
  end!: string;
}

export class AvailabilitySlotEntryDto {
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  @IsString()
  @IsIn(VALID_DAYS, { message: 'day must be a valid weekday name' })
  day!: string;

  @IsString()
  @Matches(TIME_PATTERN, {
    message: 'startTime must be in HH:MM (24-hour) format',
  })
  startTime!: string;

  @IsString()
  @Matches(TIME_PATTERN, {
    message: 'endTime must be in HH:MM (24-hour) format',
  })
  endTime!: string;
}

export class UpdateAvailabilityDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  timezone?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(70)
  @ValidateNested({ each: true })
  @Type(() => AvailabilitySlotEntryDto)
  slots?: AvailabilitySlotEntryDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(12)
  @ValidateNested({ each: true })
  @Type(() => DayTimeWindowDto)
  monday?: DayTimeWindowDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(12)
  @ValidateNested({ each: true })
  @Type(() => DayTimeWindowDto)
  tuesday?: DayTimeWindowDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(12)
  @ValidateNested({ each: true })
  @Type(() => DayTimeWindowDto)
  wednesday?: DayTimeWindowDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(12)
  @ValidateNested({ each: true })
  @Type(() => DayTimeWindowDto)
  thursday?: DayTimeWindowDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(12)
  @ValidateNested({ each: true })
  @Type(() => DayTimeWindowDto)
  friday?: DayTimeWindowDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(12)
  @ValidateNested({ each: true })
  @Type(() => DayTimeWindowDto)
  saturday?: DayTimeWindowDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(12)
  @ValidateNested({ each: true })
  @Type(() => DayTimeWindowDto)
  sunday?: DayTimeWindowDto[];
}
