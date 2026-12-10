import {
  Module,
  Controller,
  Get,
  Patch,
  Post,
  Body,
  Param,
  UseGuards,
  Req,
  Injectable,
  OnModuleInit,
  Logger,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ConfigService } from '@nestjs/config';
import { IsString } from 'class-validator';
import * as admin from 'firebase-admin';
import { DatabaseService } from '../../common/database/database.service';
import { RabbitMQService, QUEUES } from '../../common/queue/rabbitmq.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';

export class RegisterFcmTokenDto {
  @IsString()
  fcmToken: string;
}

const STATUS_MESSAGES: Record<string, { title: string; body: string }> = {
  MERCHANT_ACCEPTED: {
    title: 'Order Accepted',
    body: 'The store has accepted your order and started preparing it.',
  },
  PREPARING: {
    title: 'Preparing Your Order',
    body: 'Your items are being freshly packed.',
  },
  READY_FOR_PICKUP: {
    title: 'Order Ready for Pickup',
    body: 'Your order is packed and awaiting driver pickup.',
  },
  DRIVER_ASSIGNED: {
    title: 'Delivery Partner Assigned',
    body: 'A delivery partner is heading to the store to pick up your order.',
  },
  PICKED_UP: {
    title: 'Order Picked Up',
    body: 'Your delivery partner has picked up your order.',
  },
  OUT_FOR_DELIVERY: {
    title: 'Out for Delivery',
    body: 'Your order is on the way! Track live on the map.',
  },
  DELIVERED: {
    title: 'Order Delivered',
    body: 'Your order has been delivered. Thank you for ordering!',
  },
};

@Injectable()
export class NotificationsService implements OnModuleInit {
  private readonly logger = new Logger(NotificationsService.name);
  private firebaseInitialized = false;

  constructor(
    private readonly db: DatabaseService,
    private readonly mq: RabbitMQService,
    private readonly config: ConfigService,
    private readonly realtime: RealtimeGateway,
  ) {}

  async onModuleInit() {
    const base64Creds = this.config.get<string>('FIREBASE_SERVICE_ACCOUNT_BASE64');
    if (base64Creds && base64Creds.length > 50) {
      try {
        const serviceAccount = JSON.parse(Buffer.from(base64Creds, 'base64').toString('utf8'));
        if (!admin.apps.length) {
          admin.initializeApp({
            credential: admin.credential.cert(serviceAccount),
          });
        }
        this.firebaseInitialized = true;
        this.logger.log('Firebase Cloud Messaging (FCM) initialized');
      } catch (err: any) {
        this.logger.warn(`FCM skipped invalid credentials: ${err.message}`);
      }
    }

    await this.mq.consume(QUEUES.NOTIFICATIONS, async (event) => {
      await this.processDomainNotification(event);
    });
  }

  private async processDomainNotification(event: any) {
    if (event.orderId && event.storeId && !event.status) {
      // New order placed -> alert merchant store dashboard & owner
      this.realtime.emitToStore(event.storeId, 'store:new_order', {
        orderId: event.orderId,
        timestamp: Date.now(),
      });

      const merchantRes = await this.db.query(
        `SELECT m.user_id FROM stores s JOIN merchants m ON m.id = s.merchant_id WHERE s.id = $1`,
        [event.storeId],
      );
      if (merchantRes.rows[0]) {
        await this.sendToUser(
          merchantRes.rows[0].user_id,
          'New Incoming Order',
          'You have received a new order. Tap to review and accept.',
          'NEW_ORDER',
          { orderId: event.orderId },
        );
      }
      return;
    }

    if (event.customerId && event.status && STATUS_MESSAGES[event.status]) {
      const custRes = await this.db.query('SELECT user_id FROM customers WHERE id = $1', [
        event.customerId,
      ]);
      if (custRes.rows[0]) {
        const copy = STATUS_MESSAGES[event.status];
        await this.sendToUser(
          custRes.rows[0].user_id,
          copy.title,
          copy.body,
          'ORDER_STATUS',
          { orderId: event.orderId, status: event.status },
        );
      }
    } else if (event.customerId && event.reason) {
      const custRes = await this.db.query('SELECT user_id FROM customers WHERE id = $1', [
        event.customerId,
      ]);
      if (custRes.rows[0]) {
        await this.sendToUser(
          custRes.rows[0].user_id,
          'Order Cancelled',
          `Your order was cancelled: ${event.reason}`,
          'ORDER_CANCELLED',
          { orderId: event.orderId },
        );
      }
    } else if (event.driverUserId && event.assignmentId) {
      await this.sendToUser(
        event.driverUserId,
        'New Delivery Request',
        `Pickup from ${event.storeName} (${event.distanceToStoreKm} km away)`,
        'DELIVERY_OFFER',
        { assignmentId: event.assignmentId, orderId: event.orderId },
      );
    }
  }

  async sendToUser(
    userId: string,
    title: string,
    body: string,
    type: string,
    metadata: Record<string, any> = {},
  ) {
    const inserted = await this.db.query(
      `INSERT INTO notifications (user_id, title, body, type, metadata)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       RETURNING *`,
      [userId, title, body, type, JSON.stringify(metadata)],
    );

    this.realtime.emitToUser(userId, 'notification:new', inserted.rows[0]);

    const userRes = await this.db.query('SELECT fcm_token FROM users WHERE id = $1', [userId]);
    const fcmToken = userRes.rows[0]?.fcm_token;

    if (this.firebaseInitialized && fcmToken) {
      try {
        await admin.messaging().send({
          token: fcmToken,
          notification: { title, body },
          data: Object.fromEntries(
            Object.entries(metadata).map(([k, v]) => [k, String(v)]),
          ),
          android: { priority: 'high' },
        });
      } catch (err: any) {
        this.logger.warn(`FCM push failed for user ${userId}: ${err.message}`);
      }
    }
  }

  async registerFcmToken(userId: string, fcmToken: string) {
    await this.db.query('UPDATE users SET fcm_token = $1, updated_at = NOW() WHERE id = $2', [
      fcmToken,
      userId,
    ]);
    return { registered: true };
  }

  async listMyNotifications(userId: string) {
    const res = await this.db.query(
      `SELECT * FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`,
      [userId],
    );
    return res.rows;
  }

  async markAsRead(userId: string, notificationId: string) {
    await this.db.query(
      'UPDATE notifications SET is_read = TRUE WHERE id = $1 AND user_id = $2',
      [notificationId, userId],
    );
    return { read: true };
  }
}

@Controller('notifications')
@UseGuards(AuthGuard('jwt'))
export class NotificationsController {
  constructor(private readonly notificationsService: NotificationsService) {}

  @Get()
  list(@Req() req: any) {
    return this.notificationsService.listMyNotifications(req.user.sub);
  }

  @Post('fcm-token')
  saveToken(@Req() req: any, @Body() dto: RegisterFcmTokenDto) {
    return this.notificationsService.registerFcmToken(req.user.sub, dto.fcmToken);
  }

  @Patch(':id/read')
  markRead(@Req() req: any, @Param('id') id: string) {
    return this.notificationsService.markAsRead(req.user.sub, id);
  }
}

@Module({
  controllers: [NotificationsController],
  providers: [NotificationsService],
  exports: [NotificationsService],
})
export class NotificationsModule {}
