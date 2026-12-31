import {
  Controller,
  Delete,
  Get,
  Patch,
  Post,
  Param,
  ParseUUIDPipe,
  Body,
  UseGuards,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
} from '@nestjs/swagger';
import { LifecycleService } from './lifecycle.service';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import type { CurrentUserPayload } from '../../../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../identity/auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { Roles } from '../../../common/decorators/roles.decorator';
import { Role } from '../../../common/decorators/roles.decorator';
import {
  ActivateMentorshipDto,
  CancelMentorshipDto,
  CompleteMentorshipDto,
  CreateMentorshipGoalDto,
  PauseMentorshipDto,
  UpdateMenteeGoalsDto,
} from './dto/mentorship-actions.dto';

@ApiTags('Mentorship Lifecycle')
@Controller({ version: '1' })
@UseGuards(JwtAuthGuard, RolesGuard)
export class LifecycleController {
  constructor(private readonly lifecycleService: LifecycleService) {}

  @Get('mentorships/mine')
  @Roles(Role.MENTEE, Role.MENTOR)
  @ApiOperation({ summary: 'List mentorships for current mentee' })
  @ApiBearerAuth('access-token')
  @ApiResponse({ status: 200, description: 'Mentorships retrieved' })
  getMenteeMentorships(@CurrentUser() user: CurrentUserPayload) {
    return this.lifecycleService.getMenteeMentorships(user.userId);
  }

  @Get(['mentor/mentorships', 'mentorships/mentor/mentorships'])
  @Roles(Role.MENTOR)
  @ApiOperation({ summary: 'List mentorships for current mentor' })
  @ApiBearerAuth('access-token')
  @ApiResponse({ status: 200, description: 'Mentorships retrieved' })
  getMentorMentorships(@CurrentUser() user: CurrentUserPayload) {
    return this.lifecycleService.getMentorMentorships(user.userId);
  }

  @Get('mentorships/goals/mine')
  @Roles(Role.MENTEE, Role.MENTOR)
  @ApiOperation({
    summary: 'List mentor-assigned learning goals grouped by mentorship',
  })
  @ApiBearerAuth('access-token')
  @ApiResponse({
    status: 200,
    description: 'Assigned learning goals retrieved',
  })
  getMyAssignedGoals(@CurrentUser() user: CurrentUserPayload) {
    return this.lifecycleService.getMyAssignedGoals(user.userId);
  }

  @Get('mentorships/:id')
  @ApiOperation({ summary: 'Get mentorship detail' })
  @ApiBearerAuth('access-token')
  @ApiResponse({ status: 200, description: 'Mentorship detail retrieved' })
  @ApiResponse({ status: 404, description: 'Mentorship not found' })
  getMentorship(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.lifecycleService.getMentorship(id, user.userId);
  }

  @Patch('mentorships/:id/activate')
  @Roles(Role.MENTOR, Role.MENTEE)
  @ApiOperation({ summary: 'Activate mentorship after payment' })
  @ApiBearerAuth('access-token')
  @ApiResponse({ status: 200, description: 'Mentorship activated' })
  @ApiResponse({ status: 404, description: 'Mentorship not found' })
  activateMentorship(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() _dto?: ActivateMentorshipDto,
  ) {
    return this.lifecycleService.activateMentorship(id, user.userId);
  }

  @Patch('mentorships/:id/complete')
  @ApiOperation({ summary: 'Mark mentorship as completed' })
  @ApiBearerAuth('access-token')
  @ApiResponse({ status: 200, description: 'Mentorship completed' })
  @ApiResponse({ status: 404, description: 'Mentorship not found' })
  completeMentorship(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() _dto?: CompleteMentorshipDto,
  ) {
    return this.lifecycleService.completeMentorship(id, user.userId);
  }

  @Patch('mentorships/:id/cancel')
  @ApiOperation({ summary: 'Cancel mentorship with reason' })
  @ApiBearerAuth('access-token')
  @ApiResponse({ status: 200, description: 'Mentorship cancelled' })
  @ApiResponse({ status: 404, description: 'Mentorship not found' })
  cancelMentorship(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto?: CancelMentorshipDto,
  ) {
    return this.lifecycleService.cancelMentorship(
      id,
      user.userId,
      undefined,
      dto?.reason,
    );
  }

  @Patch('mentorships/:id/pause')
  @Roles(Role.MENTOR)
  @ApiOperation({ summary: 'Pause mentorship' })
  @ApiBearerAuth('access-token')
  @ApiResponse({ status: 200, description: 'Mentorship paused' })
  @ApiResponse({ status: 404, description: 'Mentorship not found' })
  pauseMentorship(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() _dto?: PauseMentorshipDto,
  ) {
    return this.lifecycleService.pauseMentorship(id, user.userId);
  }

  @Post('mentorships/:id/resume')
  @Roles(Role.MENTOR)
  @ApiOperation({ summary: 'Resume paused mentorship' })
  @ApiBearerAuth('access-token')
  @ApiResponse({ status: 200, description: 'Mentorship resumed' })
  @ApiResponse({ status: 404, description: 'Mentorship not found' })
  resumeMentorshipPost(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.lifecycleService.resumeMentorship(id, user.userId);
  }

  @Patch('mentorships/:id/resume')
  @Roles(Role.MENTOR)
  @ApiOperation({ summary: 'Resume paused mentorship' })
  @ApiBearerAuth('access-token')
  @ApiResponse({ status: 200, description: 'Mentorship resumed' })
  @ApiResponse({ status: 404, description: 'Mentorship not found' })
  resumeMentorshipPatch(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.lifecycleService.resumeMentorship(id, user.userId);
  }

  @Get('mentorships/:id/goals')
  @ApiOperation({ summary: 'List learning goals for a specific mentorship' })
  @ApiBearerAuth('access-token')
  @ApiResponse({ status: 200, description: 'Mentorship goals retrieved' })
  @ApiResponse({ status: 404, description: 'Mentorship not found' })
  getMentorshipGoals(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.lifecycleService.getMentorshipGoals(id, user.userId);
  }

  @Post('mentorships/:id/goals')
  @Roles(Role.MENTOR)
  @ApiOperation({ summary: 'Mentor adds a learning goal for a mentorship' })
  @ApiBearerAuth('access-token')
  @ApiResponse({ status: 201, description: 'Learning goal created' })
  @ApiResponse({ status: 404, description: 'Mentorship not found' })
  addMentorshipGoal(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateMentorshipGoalDto,
  ) {
    return this.lifecycleService.addMentorshipGoal(id, user.userId, dto);
  }

  @Patch('mentorships/:id/goals/:goalId/toggle')
  @ApiOperation({ summary: 'Toggle completion state of a mentorship goal' })
  @ApiBearerAuth('access-token')
  @ApiResponse({ status: 200, description: 'Learning goal toggled' })
  @ApiResponse({ status: 404, description: 'Mentorship or goal not found' })
  toggleMentorshipGoal(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('goalId', ParseUUIDPipe) goalId: string,
  ) {
    return this.lifecycleService.toggleMentorshipGoal(id, goalId, user.userId);
  }

  @Delete('mentorships/:id/goals/:goalId')
  @Roles(Role.MENTOR)
  @ApiOperation({ summary: 'Mentor deletes a mentorship learning goal' })
  @ApiBearerAuth('access-token')
  @ApiResponse({ status: 200, description: 'Learning goal deleted' })
  @ApiResponse({ status: 404, description: 'Mentorship or goal not found' })
  deleteMentorshipGoal(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('goalId', ParseUUIDPipe) goalId: string,
  ) {
    return this.lifecycleService.deleteMentorshipGoal(id, goalId, user.userId);
  }

  @Patch('mentorships/:id/goals')
  @Roles(Role.MENTOR)
  @ApiOperation({ summary: 'Mentor sets or updates learning goals for mentee' })
  @ApiBearerAuth('access-token')
  @ApiResponse({ status: 200, description: 'Learning goals updated' })
  @ApiResponse({ status: 404, description: 'Mentorship not found' })
  updateMenteeGoals(
    @CurrentUser() user: CurrentUserPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateMenteeGoalsDto,
  ) {
    return this.lifecycleService.updateMenteeGoals(id, user.userId, dto.goals);
  }
}
