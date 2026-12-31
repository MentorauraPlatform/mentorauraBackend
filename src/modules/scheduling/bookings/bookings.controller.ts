import {
  Controller,
  Get,
  Post,
  Patch,
  Param,
  ParseUUIDPipe,
  Body,
  Query,
  UseGuards,
  ForbiddenException,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
} from '@nestjs/swagger';
import { BookingsService } from './bookings.service';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import type { CurrentUserPayload } from '../../../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../identity/auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { Roles } from '../../../common/decorators/roles.decorator';
import { Role } from '../../../common/decorators/roles.decorator';
import {
  CreateBookingDto,
  CancelBookingDto,
  NoShowBookingDto,
  RescheduleBookingDto,
  UpdateSessionNotesDto,
} from './dto/booking.dto';

@ApiTags('Scheduling Bookings')
@Controller({ path: 'bookings', version: '1' })
@UseGuards(JwtAuthGuard, RolesGuard)
export class BookingsController {
  constructor(private readonly bookingsService: BookingsService) {}

  @Post()
  @Roles(Role.MENTEE, Role.MENTOR)
  @ApiOperation({ summary: 'Book a session slot' })
  @ApiBearerAuth('access-token')
  @ApiResponse({ status: 201, description: 'Booking created' })
  @ApiResponse({ status: 400, description: 'Invalid booking' })
  @ApiResponse({ status: 404, description: 'Mentorship not found' })
  @ApiResponse({ status: 409, description: 'Slot already booked' })
  createBooking(
    @CurrentUser() user: CurrentUserPayload,
    @Body() dto: CreateBookingDto,
  ) {
    return this.bookingsService.createBooking(user.userId, dto);
  }

  @Get('mine')
  @Roles(Role.MENTEE, Role.MENTOR)
  @ApiOperation({ summary: 'Get current user bookings' })
  @ApiBearerAuth('access-token')
  @ApiResponse({ status: 200, description: 'Bookings retrieved' })
  getMyBookings(
    @CurrentUser() user: CurrentUserPayload,
    @Query('as') as?: 'mentee' | 'mentor',
  ) {
    const normalizedAs = as?.trim().toLowerCase();
    if (normalizedAs === 'mentee') {
      return this.bookingsService.findMenteeBookings(user.userId);
    }
    if (normalizedAs === 'mentor') {
      if (!user.isMentor && user.role !== 'mentor') {
        throw new ForbiddenException(
          'Mentor role required to view mentor bookings',
        );
      }
      return this.bookingsService.findMentorBookings(user.userId);
    }

    const role = user.role === 'mentor' ? 'mentor' : 'mentee';
    if (role === 'mentor') {
      return this.bookingsService.findMentorBookings(user.userId);
    }
    return this.bookingsService.findMenteeBookings(user.userId);
  }

  @Get('quota/:mentorshipId')
  @Roles(Role.MENTEE, Role.MENTOR)
  @ApiOperation({
    summary: 'Get booking quota and remaining sessions for a mentorship',
  })
  @ApiBearerAuth('access-token')
  @ApiResponse({ status: 200, description: 'Quota retrieved' })
  getBookingQuota(
    @CurrentUser() user: CurrentUserPayload,
    @Param('mentorshipId', ParseUUIDPipe) mentorshipId: string,
  ) {
    return this.bookingsService.getBookingQuota(user.userId, mentorshipId);
  }

  @Get(':id')
  @Roles(Role.MENTEE, Role.MENTOR)
  @ApiOperation({ summary: 'Get booking details' })
  @ApiBearerAuth('access-token')
  @ApiResponse({ status: 200, description: 'Booking retrieved' })
  @ApiResponse({ status: 404, description: 'Booking not found' })
  getBooking(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.bookingsService.findOne(id, user.userId);
  }

  @Patch(':id/reschedule')
  @Roles(Role.MENTEE, Role.MENTOR)
  @ApiOperation({ summary: 'Reschedule a scheduled booking' })
  @ApiBearerAuth('access-token')
  @ApiResponse({ status: 200, description: 'Booking rescheduled' })
  @ApiResponse({ status: 400, description: 'Invalid reschedule request' })
  @ApiResponse({ status: 404, description: 'Booking not found' })
  @ApiResponse({
    status: 409,
    description: 'Requested slot conflicts with an existing booking',
  })
  rescheduleBooking(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RescheduleBookingDto,
  ) {
    return this.bookingsService.rescheduleBooking(id, user.userId, dto);
  }

  @Patch(':id/notes')
  @Roles(Role.MENTEE, Role.MENTOR)
  @ApiOperation({ summary: 'Save or update session notes for a booking' })
  @ApiBearerAuth('access-token')
  @ApiResponse({ status: 200, description: 'Session notes updated' })
  @ApiResponse({ status: 404, description: 'Booking not found' })
  updateSessionNotes(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateSessionNotesDto,
  ) {
    return this.bookingsService.updateSessionNotes(id, user.userId, dto);
  }

  @Patch(':id/cancel')
  @Roles(Role.MENTEE, Role.MENTOR)
  @ApiOperation({ summary: 'Cancel a booking' })
  @ApiBearerAuth('access-token')
  @ApiResponse({ status: 200, description: 'Booking cancelled' })
  @ApiResponse({ status: 400, description: 'Invalid cancellation' })
  @ApiResponse({ status: 404, description: 'Booking not found' })
  cancelBooking(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelBookingDto,
  ) {
    return this.bookingsService.cancelBooking(id, user.userId, dto);
  }

  @Patch(':id/complete')
  @Roles(Role.MENTEE, Role.MENTOR)
  @ApiOperation({ summary: 'Explicitly mark a session as completed' })
  @ApiBearerAuth('access-token')
  @ApiResponse({ status: 200, description: 'Session marked as completed' })
  @ApiResponse({ status: 400, description: 'Invalid session completion' })
  @ApiResponse({ status: 404, description: 'Booking not found' })
  completeBooking(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.bookingsService.completeBooking(id, user.userId);
  }

  @Patch(':id/no-show')
  @Roles(Role.MENTEE, Role.MENTOR)
  @ApiOperation({ summary: 'Report a no-show for a scheduled session' })
  @ApiBearerAuth('access-token')
  @ApiResponse({ status: 200, description: 'Session marked as no-show' })
  @ApiResponse({ status: 400, description: 'Invalid no-show report' })
  @ApiResponse({ status: 404, description: 'Booking not found' })
  reportNoShow(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: NoShowBookingDto,
  ) {
    return this.bookingsService.reportNoShow(id, user.userId, dto);
  }
}
