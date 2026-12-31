import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateAvailabilityDto as SchedulingUpdateAvailabilityDto } from './update-availability.dto';
import { UpdateAvailabilityDto as MentorUpdateAvailabilityDto } from '../../../mentor/applications/dto/update-availability.dto';

describe('UpdateAvailabilityDto validation', () => {
  describe('scheduling UpdateAvailabilityDto', () => {
    it('accepts case-insensitive weekday names (MONDAY, monday, Monday, fri)', async () => {
      const dto = plainToInstance(SchedulingUpdateAvailabilityDto, {
        timezone: 'Africa/Douala',
        slots: [
          { day: 'MONDAY', startTime: '09:00', endTime: '12:00' },
          { day: 'monday', startTime: '13:00', endTime: '15:00' },
          { day: 'Monday', startTime: '16:00', endTime: '17:00' },
          { day: 'FRI', startTime: '10:00', endTime: '11:30' },
        ],
      });

      const errors = await validate(dto);
      expect(errors).toHaveLength(0);
      expect(dto.slots?.map((s) => s.day)).toEqual([
        'monday',
        'monday',
        'monday',
        'fri',
      ]);
    });

    it('rejects invalid weekday names', async () => {
      const dto = plainToInstance(SchedulingUpdateAvailabilityDto, {
        timezone: 'UTC',
        slots: [{ day: 'Funday', startTime: '09:00', endTime: '12:00' }],
      });

      const errors = await validate(dto);
      expect(errors.length).toBeGreaterThan(0);
    });
  });

  describe('mentor applications UpdateAvailabilityDto', () => {
    it('accepts case-insensitive weekdays, UTC, and 3-part IANA timezones', async () => {
      const dtoUtc = plainToInstance(MentorUpdateAvailabilityDto, {
        availability: {
          timezone: 'UTC',
          slots: [
            { day: 'MONDAY', startTime: '09:00', endTime: '12:00' },
            { day: 'monday', startTime: '13:00', endTime: '15:00' },
            { day: 'Monday', startTime: '16:00', endTime: '18:00' },
            { day: 'wed', startTime: '10:00', endTime: '12:00' },
          ],
        },
      });

      const errorsUtc = await validate(dtoUtc);
      expect(errorsUtc).toHaveLength(0);
      expect(dtoUtc.availability.slots.map((s) => s.day)).toEqual([
        'MONDAY',
        'MONDAY',
        'MONDAY',
        'WEDNESDAY',
      ]);

      const dto3Part = plainToInstance(MentorUpdateAvailabilityDto, {
        availability: {
          timezone: 'America/Argentina/Buenos_Aires',
          slots: [{ day: 'Friday', startTime: '09:00', endTime: '11:00' }],
        },
      });

      const errors3Part = await validate(dto3Part);
      expect(errors3Part).toHaveLength(0);
      expect(dto3Part.availability.slots[0].day).toBe('FRIDAY');
    });

    it('rejects invalid IANA timezones and invalid weekdays', async () => {
      const dto = plainToInstance(MentorUpdateAvailabilityDto, {
        availability: {
          timezone: 'Not/A_Real_Timezone',
          slots: [{ day: 'NotADay', startTime: '09:00', endTime: '11:00' }],
        },
      });

      const errors = await validate(dto);
      expect(errors.length).toBeGreaterThan(0);
    });
  });
});
