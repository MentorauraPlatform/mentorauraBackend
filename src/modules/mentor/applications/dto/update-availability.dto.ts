import { ApiProperty } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsEnum,
  IsString,
  Matches,
  IsArray,
  ValidateNested,
  IsNotEmpty,
  registerDecorator,
  type ValidationOptions,
} from 'class-validator';

const VALID_UPPER_DAYS = [
  'MONDAY',
  'TUESDAY',
  'WEDNESDAY',
  'THURSDAY',
  'FRIDAY',
  'SATURDAY',
  'SUNDAY',
] as const;

const DAY_ALIAS_TO_UPPER: Record<string, string> = {
  MON: 'MONDAY',
  MONDAY: 'MONDAY',
  TUE: 'TUESDAY',
  TUESDAY: 'TUESDAY',
  WED: 'WEDNESDAY',
  WEDNESDAY: 'WEDNESDAY',
  THU: 'THURSDAY',
  THURSDAY: 'THURSDAY',
  FRI: 'FRIDAY',
  FRIDAY: 'FRIDAY',
  SAT: 'SATURDAY',
  SATURDAY: 'SATURDAY',
  SUN: 'SUNDAY',
  SUNDAY: 'SUNDAY',
};

function IsIanaTimezone(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isIanaTimezone',
      target: object.constructor,
      propertyName,
      options: {
        message: 'Invalid timezone',
        ...validationOptions,
      },
      validator: {
        validate(value: unknown): boolean {
          if (typeof value !== 'string') return false;
          const tz = value.trim();
          if (!tz) return false;
          try {
            new Intl.DateTimeFormat('en-US', { timeZone: tz });
            return true;
          } catch {
            return false;
          }
        },
      },
    });
  };
}

export class TimeSlotDto {
  @ApiProperty({
    enum: VALID_UPPER_DAYS,
  })
  @Transform(({ value }: { value: unknown }) => {
    if (typeof value !== 'string') return value;
    const key = value.trim().toUpperCase();
    return DAY_ALIAS_TO_UPPER[key] ?? key;
  })
  @IsEnum(VALID_UPPER_DAYS)
  day: string;

  @ApiProperty({ example: '09:00', description: 'HH:MM start time' })
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, {
    message: 'Invalid time format HH:MM',
  })
  startTime: string;

  @ApiProperty({ example: '17:00', description: 'HH:MM end time' })
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, {
    message: 'Invalid time format HH:MM',
  })
  endTime: string;
}

export class AvailabilityDto {
  @ApiProperty({ example: 'Africa/Douala', description: 'IANA timezone' })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @IsIanaTimezone({ message: 'Invalid timezone' })
  timezone: string;

  @ApiProperty({
    description: 'Availability time slots',
    type: [TimeSlotDto],
  })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => TimeSlotDto)
  slots: TimeSlotDto[];
}

export class UpdateAvailabilityDto {
  @ApiProperty({
    example: { timezone: 'Africa/Douala', slots: [] },
    description: 'Availability data',
    type: AvailabilityDto,
  })
  @IsNotEmpty()
  @ValidateNested()
  @Type(() => AvailabilityDto)
  availability: AvailabilityDto;
}
