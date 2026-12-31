import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  ConnectedSocket,
  MessageBody,
  OnGatewayInit,
  OnGatewayConnection,
  OnGatewayDisconnect,
} from '@nestjs/websockets';
import { Logger, UsePipes, ValidationPipe, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Server, Socket } from 'socket.io';
import { MessagesService, FormattedMessage } from './messages.service';
import { InAppService } from '../../notifications/in-app/in-app.service';
import { EmailService } from '../../notifications/email/email.service';
import { NotificationType } from '@prisma/client';

interface SocketUser {
  userId: string;
  email: string;
  role?: string;
  isMentor?: boolean;
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_MESSAGE_CONTENT_LENGTH = 5000;
const MAX_ATTACHMENTS_PER_MESSAGE = 10;
const MAX_MARK_READ_IDS = 100;
const RATE_LIMIT_WINDOW_MS = 10 * 1000;
const RATE_LIMIT_MAX_MESSAGES = 30;
const OFFLINE_EMAIL_COOLDOWN_MS = 5 * 60 * 1000;
const MAX_OFFLINE_EMAIL_CACHE_SIZE = 5000;

function getAllowedWsOrigins(): string[] {
  return process.env.FRONTEND_URL
    ? process.env.FRONTEND_URL.split(',').map((url) =>
        url.trim().replace(/\/$/, ''),
      )
    : [
        'http://localhost:3000',
        'http://localhost:3001',
        'https://mentoraura-frontend.vercel.app',
      ];
}

function validateWsOrigin(
  origin: string | undefined,
  callback: (err: Error | null, allow?: boolean) => void,
) {
  if (!origin) return callback(null, true);
  const normalized = origin.replace(/\/$/, '');
  const allowedOrigins = getAllowedWsOrigins();
  if (
    allowedOrigins.includes(normalized) ||
    normalized.endsWith('.vercel.app') ||
    (process.env.NODE_ENV !== 'production' &&
      /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(normalized))
  ) {
    return callback(null, true);
  }
  return callback(new Error(`Origin ${origin} not allowed by CORS`), false);
}

@Injectable()
@WebSocketGateway({
  namespace: '/messaging',
  cors: {
    origin: validateWsOrigin,
    credentials: true,
  },
})
@UsePipes(new ValidationPipe({ transform: true }))
export class MessagingGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server!: Server;

  private readonly logger = new Logger(MessagingGateway.name);

  // Track online users: userId -> Set of socket IDs
  private readonly onlineUsers = new Map<string, Set<string>>();

  // Debounce map for offline emails: key `${recipientId}:${conversationId}` -> timestamp
  private readonly lastOfflineEmailSent = new Map<string, number>();

  // Per-user message rate limiter: userId -> recent send timestamps
  private readonly userMessageTimestamps = new Map<string, number[]>();

  constructor(
    private readonly configService: ConfigService,
    private readonly jwtService: JwtService,
    private readonly messagesService: MessagesService,
    private readonly inAppService: InAppService,
    private readonly emailService: EmailService,
  ) {}

  afterInit() {
    this.logger.log(
      'Messaging WebSocket Gateway initialized at namespace /messaging',
    );
  }

  private parseCookies(cookieHeader?: string): Record<string, string> {
    const result: Record<string, string> = {};
    if (!cookieHeader) return result;
    for (const pair of cookieHeader.split(';')) {
      const [key, ...vals] = pair.trim().split('=');
      if (key) {
        result[key] = decodeURIComponent(vals.join('='));
      }
    }
    return result;
  }

  private isUuid(value: unknown): value is string {
    return typeof value === 'string' && UUID_REGEX.test(value);
  }

  private checkRateLimit(userId: string): boolean {
    const now = Date.now();
    const cutoff = now - RATE_LIMIT_WINDOW_MS;
    const existing = this.userMessageTimestamps.get(userId) ?? [];
    const recent = existing.filter((ts) => ts > cutoff);

    if (recent.length >= RATE_LIMIT_MAX_MESSAGES) {
      this.userMessageTimestamps.set(userId, recent);
      return false;
    }

    recent.push(now);
    this.userMessageTimestamps.set(userId, recent);

    // Periodic eviction to prevent unbounded growth
    if (this.userMessageTimestamps.size > 5000) {
      for (const [key, timestamps] of this.userMessageTimestamps.entries()) {
        const filtered = timestamps.filter((ts) => ts > cutoff);
        if (filtered.length === 0) {
          this.userMessageTimestamps.delete(key);
        }
      }
    }

    return true;
  }

  private pruneOfflineEmailCache(now: number): void {
    if (this.lastOfflineEmailSent.size < MAX_OFFLINE_EMAIL_CACHE_SIZE) {
      return;
    }

    for (const [key, ts] of this.lastOfflineEmailSent.entries()) {
      if (now - ts >= OFFLINE_EMAIL_COOLDOWN_MS) {
        this.lastOfflineEmailSent.delete(key);
      }
    }

    // If still above cap, evict oldest entries (Map preserves insertion order)
    while (this.lastOfflineEmailSent.size >= MAX_OFFLINE_EMAIL_CACHE_SIZE) {
      const oldestKey = this.lastOfflineEmailSent.keys().next().value;
      if (oldestKey === undefined) break;
      this.lastOfflineEmailSent.delete(oldestKey);
    }
  }

  isUserOnline(userId: string): boolean {
    const sockets = this.onlineUsers.get(userId);
    return Boolean(sockets && sockets.size > 0);
  }

  async handleConnection(client: Socket) {
    try {
      let token: string | undefined;

      if (client.handshake.auth?.token) {
        token = client.handshake.auth.token;
      } else if (client.handshake.headers?.authorization) {
        const parts = client.handshake.headers.authorization.split(' ');
        if (parts.length === 2 && parts[0].toLowerCase() === 'bearer') {
          token = parts[1];
        }
      } else if (client.handshake.headers?.cookie) {
        const cookies = this.parseCookies(client.handshake.headers.cookie);
        token = cookies.access_token || cookies.accessToken;
      }

      if (token && token.startsWith('Bearer ')) {
        token = token.slice(7);
      }

      if (!token) {
        this.logger.warn(
          `Client connection rejected: No token provided (${client.id})`,
        );
        client.emit('error', { message: 'Authentication required' });
        client.disconnect(true);
        return;
      }

      const secret = this.configService.get<string>('jwt.secret');
      if (!secret) {
        this.logger.error('JWT_SECRET is not configured for WebSocket gateway');
        throw new Error('Server authentication configuration error');
      }

      const payload = await this.jwtService.verifyAsync(token, { secret });
      if (!payload?.sub) {
        throw new Error('Invalid token payload');
      }

      const isActive = await this.messagesService.isUserActive(payload.sub);
      if (!isActive) {
        throw new Error('User account is suspended or deactivated');
      }

      const user: SocketUser = {
        userId: payload.sub,
        email: payload.email,
        role: payload.role,
        isMentor: payload.isMentor,
      };

      client.data.user = user;

      if (!this.onlineUsers.has(user.userId)) {
        this.onlineUsers.set(user.userId, new Set());
      }
      this.onlineUsers.get(user.userId)!.add(client.id);

      await client.join(`user:${user.userId}`);
      this.logger.log(
        `Socket connected: ${client.id} (User: ${user.userId}, Email: ${user.email})`,
      );
    } catch (err: any) {
      this.logger.warn(
        `Socket connection auth failed: ${err?.message} (${client.id})`,
      );
      client.emit('error', { message: 'Unauthorized' });
      client.disconnect(true);
    }
  }

  handleDisconnect(client: Socket) {
    const user: SocketUser | undefined = client.data.user;
    if (user?.userId) {
      const userSockets = this.onlineUsers.get(user.userId);
      if (userSockets) {
        userSockets.delete(client.id);
        if (userSockets.size === 0) {
          this.onlineUsers.delete(user.userId);
        }
      }
    }
    this.logger.log(`Socket disconnected: ${client.id}`);
  }

  // ── Join conversation ────────────────────────────────────────────────────
  @SubscribeMessage('join_conversation')
  async handleJoinConversation(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { conversationId: string },
  ) {
    const user: SocketUser | undefined = client.data.user;
    if (!user) {
      return { status: 'error', message: 'Unauthorized' };
    }

    if (!data || !this.isUuid(data.conversationId)) {
      return { status: 'error', message: 'Invalid conversationId' };
    }

    try {
      await this.messagesService.validateMembership(
        user.userId,
        data.conversationId,
      );

      await client.join(`conversation:${data.conversationId}`);
      this.logger.log(
        `User ${user.userId} joined room conversation:${data.conversationId}`,
      );

      return { status: 'joined', conversationId: data.conversationId };
    } catch (err: any) {
      return { status: 'error', message: err.message || 'Forbidden' };
    }
  }

  @SubscribeMessage('conversation:join')
  handleJoinConversationAlias(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { conversationId: string },
  ) {
    return this.handleJoinConversation(client, data);
  }

  // ── Leave conversation ───────────────────────────────────────────────────
  @SubscribeMessage('leave_conversation')
  async handleLeaveConversation(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { conversationId: string },
  ) {
    if (!data || !this.isUuid(data.conversationId)) {
      return { status: 'error', message: 'Invalid conversationId' };
    }
    await client.leave(`conversation:${data.conversationId}`);
    return { status: 'left', conversationId: data.conversationId };
  }

  @SubscribeMessage('conversation:leave')
  handleLeaveConversationAlias(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { conversationId: string },
  ) {
    return this.handleLeaveConversation(client, data);
  }

  // ── Send message ─────────────────────────────────────────────────────────
  @SubscribeMessage('send_message')
  async handleSendMessage(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    data: {
      conversationId: string;
      content?: string;
      attachmentIds?: string[];
    },
  ) {
    const user: SocketUser | undefined = client.data.user;
    if (!user) {
      return { status: 'error', message: 'Unauthorized' };
    }

    if (!data || !this.isUuid(data.conversationId)) {
      return { status: 'error', message: 'Invalid conversationId' };
    }

    if (data.content !== undefined) {
      if (typeof data.content !== 'string') {
        return { status: 'error', message: 'Message content must be a string' };
      }
      if (data.content.length > MAX_MESSAGE_CONTENT_LENGTH) {
        return {
          status: 'error',
          message: `Message content exceeds maximum length of ${MAX_MESSAGE_CONTENT_LENGTH} characters`,
        };
      }
    }

    if (data.attachmentIds !== undefined) {
      if (
        !Array.isArray(data.attachmentIds) ||
        data.attachmentIds.length > MAX_ATTACHMENTS_PER_MESSAGE ||
        !data.attachmentIds.every((id) => this.isUuid(id))
      ) {
        return {
          status: 'error',
          message: `attachmentIds must be an array of at most ${MAX_ATTACHMENTS_PER_MESSAGE} valid UUIDs`,
        };
      }
    }

    if (!this.checkRateLimit(user.userId)) {
      return {
        status: 'error',
        message: 'Rate limit exceeded. Please slow down.',
      };
    }

    try {
      const { message, recipientId, recipientUser } =
        await this.messagesService.createMessage(
          user.userId,
          data.conversationId,
          data.content,
          data.attachmentIds,
        );

      await this.broadcastNewMessage(
        data.conversationId,
        message,
        recipientId,
        recipientUser,
      );

      return { status: 'sent', data: message };
    } catch (err: any) {
      return { status: 'error', message: err.message || 'Failed to send' };
    }
  }

  @SubscribeMessage('message:send')
  handleSendMessageAlias(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    data: {
      conversationId: string;
      content?: string;
      attachmentIds?: string[];
    },
  ) {
    return this.handleSendMessage(client, data);
  }

  // ── Typing indicators ────────────────────────────────────────────────────
  @SubscribeMessage('typing_start')
  async handleTypingStart(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { conversationId: string },
  ) {
    const user: SocketUser | undefined = client.data.user;
    if (!user || !data || !this.isUuid(data.conversationId)) return;
    if (!client.rooms.has(`conversation:${data.conversationId}`)) return;

    client.to(`conversation:${data.conversationId}`).emit('typing_indicator', {
      conversationId: data.conversationId,
      userId: user.userId,
      isTyping: true,
    });
  }

  @SubscribeMessage('typing:start')
  handleTypingStartAlias(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { conversationId: string },
  ) {
    return this.handleTypingStart(client, data);
  }

  @SubscribeMessage('typing_stop')
  async handleTypingStop(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { conversationId: string },
  ) {
    const user: SocketUser | undefined = client.data.user;
    if (!user || !data || !this.isUuid(data.conversationId)) return;
    if (!client.rooms.has(`conversation:${data.conversationId}`)) return;

    client.to(`conversation:${data.conversationId}`).emit('typing_indicator', {
      conversationId: data.conversationId,
      userId: user.userId,
      isTyping: false,
    });
  }

  @SubscribeMessage('typing:stop')
  handleTypingStopAlias(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { conversationId: string },
  ) {
    return this.handleTypingStop(client, data);
  }

  // ── Mark messages as read ────────────────────────────────────────────────
  @SubscribeMessage('mark_as_read')
  async handleMarkAsRead(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { conversationId: string; messageIds?: string[] },
  ) {
    const user: SocketUser | undefined = client.data.user;
    if (!user) return { status: 'error', message: 'Unauthorized' };

    if (!data || !this.isUuid(data.conversationId)) {
      return { status: 'error', message: 'Invalid conversationId' };
    }

    if (data.messageIds !== undefined) {
      if (
        !Array.isArray(data.messageIds) ||
        data.messageIds.length > MAX_MARK_READ_IDS ||
        !data.messageIds.every((id) => this.isUuid(id))
      ) {
        return {
          status: 'error',
          message: `messageIds must be an array of at most ${MAX_MARK_READ_IDS} valid UUIDs`,
        };
      }
    }

    try {
      const { count } = await this.messagesService.markAsRead(
        user.userId,
        data.conversationId,
        data.messageIds,
      );

      this.broadcastMessagesRead(data.conversationId, user.userId);

      const newUnread = await this.messagesService.getUnreadCount(user.userId);
      this.emitUnreadCountUpdated(user.userId, newUnread);

      return { status: 'ok', count };
    } catch (err: any) {
      return { status: 'error', message: err.message };
    }
  }

  @SubscribeMessage('message:read')
  handleMarkAsReadAlias(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { conversationId: string; messageIds?: string[] },
  ) {
    return this.handleMarkAsRead(client, data);
  }

  /**
   * Emit unread_count_updated to a specific user's room
   */
  emitUnreadCountUpdated(userId: string, unreadCount: number) {
    this.server
      ?.to(`user:${userId}`)
      .emit('unread_count_updated', { unreadCount });
  }

  /**
   * Public helper to broadcast new message, trigger in-app notifications, and offline email alerts
   */
  async broadcastNewMessage(
    conversationId: string,
    message: FormattedMessage,
    recipientId: string,
    recipientUser?: any,
  ) {
    this.server
      .to(`conversation:${conversationId}`)
      .emit('message_received', message);
    this.server
      .to(`conversation:${conversationId}`)
      .emit('message:new', message);

    this.server.to(`user:${recipientId}`).emit('conversation_updated', {
      conversationId,
      lastMessage: message,
    });

    void this.messagesService.getUnreadCount(recipientId).then((count) => {
      this.emitUnreadCountUpdated(recipientId, count);
    });

    const room = this.server?.sockets?.adapter?.rooms?.get(
      `conversation:${conversationId}`,
    );
    const recipientSockets = this.onlineUsers.get(recipientId);

    let isRecipientInConversation = false;
    if (room && recipientSockets) {
      for (const socketId of recipientSockets) {
        if (room.has(socketId)) {
          isRecipientInConversation = true;
          break;
        }
      }
    }

    if (!isRecipientInConversation) {
      void (async () => {
        try {
          const notif = await this.inAppService.create({
            userId: recipientId,
            type: NotificationType.MESSAGE,
            title: `New message from ${message.sender.name}`,
            message:
              message.content ||
              (message.attachments.length > 0
                ? 'Sent an attachment'
                : 'New message'),
            data: { conversationId, messageId: message.id },
          });

          this.server.to(`user:${recipientId}`).emit('notification:new', notif);
        } catch (err: any) {
          this.logger.error(
            `Failed to create in-app notification: ${err?.message}`,
          );
        }
      })();
    }

    const isOnline = this.isUserOnline(recipientId);
    if (!isOnline && recipientUser?.email) {
      const debounceKey = `${recipientId}:${conversationId}`;
      const now = Date.now();
      const lastSent = this.lastOfflineEmailSent.get(debounceKey) || 0;

      if (now - lastSent >= OFFLINE_EMAIL_COOLDOWN_MS) {
        this.pruneOfflineEmailCache(now);
        this.lastOfflineEmailSent.set(debounceKey, now);

        const recipientName =
          recipientUser.mentorProfile?.fullName ||
          recipientUser.menteeProfile?.fullName ||
          recipientUser.email.split('@')[0];

        void this.emailService.sendOfflineMessageNotification(
          recipientUser.email,
          recipientName,
          message.sender.name,
          message.content || 'Sent an attachment',
          conversationId,
        );
      }
    }
  }

  /**
   * Public helper to broadcast read status
   */
  broadcastMessagesRead(conversationId: string, readByUserId: string) {
    const payload = {
      conversationId,
      readBy: readByUserId,
      readAt: new Date().toISOString(),
    };
    this.server
      .to(`conversation:${conversationId}`)
      .emit('messages_read', payload);
    this.server
      .to(`conversation:${conversationId}`)
      .emit('message:read_ack', payload);
  }
}
