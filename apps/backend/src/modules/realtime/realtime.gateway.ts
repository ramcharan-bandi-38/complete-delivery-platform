import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
  ConnectedSocket,
  MessageBody,
} from '@nestjs/websockets';
import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { Server, Socket } from 'socket.io';
import { RedisService } from '../../common/redis/redis.service';
import { DatabaseService } from '../../common/database/database.service';
import { RabbitMQService } from '../../common/queue/rabbitmq.service';

interface LocationPingPayload {
  lat: number;
  lng: number;
  heading?: number;
  speedMps?: number;
  activeOrderId?: string;
}

@WebSocketGateway({ namespace: '/realtime' })
export class RealtimeGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(RealtimeGateway.name);

  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly redis: RedisService,
    private readonly db: DatabaseService,
    private readonly mq: RabbitMQService,
  ) {}

  /**
   * Authenticates every WebSocket handshake using JWT and binds the socket
   * to user-specific, role-specific, and store-specific rooms.
   */
  async handleConnection(client: Socket) {
    try {
      const token =
        (client.handshake.auth?.token as string) ||
        client.handshake.headers?.authorization?.replace('Bearer ', '');

      if (!token) {
        client.disconnect(true);
        return;
      }

      const payload = await this.jwtService.verifyAsync(token, {
        secret: this.configService.getOrThrow<string>('JWT_ACCESS_SECRET'),
      });

      if (payload.status === 'SUSPENDED' || payload.status === 'BANNED') {
        client.disconnect(true);
        return;
      }

      client.data.user = payload;
      await client.join(`user:${payload.sub}`);

      if (payload.role === 'ADMIN') {
        await client.join('admin:fleet');
      } else if (payload.role === 'MERCHANT') {
        const storesRes = await this.db.query(
          `SELECT s.id FROM stores s
           JOIN merchants m ON m.id = s.merchant_id
           WHERE m.user_id = $1`,
          [payload.sub],
        );
        for (const row of storesRes.rows) {
          await client.join(`store:${row.id}`);
        }
      } else if (payload.role === 'DRIVER') {
        const drvRes = await this.db.query(
          'SELECT id FROM drivers WHERE user_id = $1',
          [payload.sub],
        );
        if (drvRes.rows[0]) {
          client.data.driverId = drvRes.rows[0].id;
          await client.join(`driver:${drvRes.rows[0].id}`);
        }
      }
    } catch {
      client.disconnect(true);
    }
  }

  async handleDisconnect(client: Socket) {
    if (client.data?.driverId) {
      this.logger.debug(`Driver socket disconnected: ${client.data.driverId}`);
    }
  }

  /**
   * Allows authorized Customer, Merchant, Driver, or Admin to subscribe
   * to live order status and driver coordinate updates.
   */
  @SubscribeMessage('order:subscribe')
  async handleOrderSubscribe(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { orderId: string },
  ) {
    const user = client.data.user;
    if (!user || !data?.orderId) return { ok: false };

    if (user.role === 'ADMIN') {
      await client.join(`order:${data.orderId}`);
      return { ok: true };
    }

    const authCheck = await this.db.query(
      `SELECT 1 FROM orders o
       LEFT JOIN customers c ON c.id = o.customer_id
       LEFT JOIN drivers d ON d.id = o.driver_id
       LEFT JOIN stores s ON s.id = o.store_id
       LEFT JOIN merchants m ON m.id = s.merchant_id
       WHERE o.id = $1 AND (c.user_id = $2 OR d.user_id = $2 OR m.user_id = $2)`,
      [data.orderId, user.sub],
    );

    if (authCheck.rows.length > 0) {
      await client.join(`order:${data.orderId}`);
      return { ok: true };
    }

    return { ok: false, error: 'Unauthorized order room' };
  }

  /**
   * High-Frequency Driver GPS Ingestion (every 3-5 seconds):
   * 1. Updates Redis GEO index for sub-millisecond dispatch queries.
   * 2. Broadcasts live coordinates to the active order room & Admin fleet map.
   * 3. Pushes breadcrumb to RabbitMQ for batched PostgreSQL PostGIS persistence.
   */
  @SubscribeMessage('driver:location:update')
  async handleDriverLocationUpdate(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: LocationPingPayload,
  ) {
    const driverId = client.data?.driverId;
    if (!driverId) return { ok: false };

    if (
      typeof payload.lat !== 'number' ||
      typeof payload.lng !== 'number' ||
      payload.lat < -90 ||
      payload.lat > 90 ||
      payload.lng < -180 ||
      payload.lng > 180
    ) {
      return { ok: false, error: 'Invalid GPS coordinates' };
    }

    await this.redis.updateDriverGeoLocation(driverId, payload.lng, payload.lat, {
      heading: payload.heading ?? 0,
      speedMps: payload.speedMps ?? 0,
      activeOrderId: payload.activeOrderId ?? null,
    });

    const telemetryEvent = {
      driverId,
      orderId: payload.activeOrderId || null,
      lat: payload.lat,
      lng: payload.lng,
      heading: payload.heading ?? 0,
      speedMps: payload.speedMps ?? 0,
      timestamp: Date.now(),
    };

    if (payload.activeOrderId) {
      this.server.to(`order:${payload.activeOrderId}`).emit('driver:location', telemetryEvent);
    }

    this.server.to('admin:fleet').emit('fleet:driver:location', telemetryEvent);

    // Queue asynchronous historical breadcrumb write
    await this.mq.publish('location.breadcrumb', telemetryEvent);

    return { ok: true };
  }

  // Helper emitters used by backend domain services
  emitToOrder(orderId: string, event: string, data: any) {
    this.server.to(`order:${orderId}`).emit(event, data);
  }

  emitToStore(storeId: string, event: string, data: any) {
    this.server.to(`store:${storeId}`).emit(event, data);
  }

  emitToDriver(driverId: string, event: string, data: any) {
    this.server.to(`driver:${driverId}`).emit(event, data);
  }

  emitToUser(userId: string, event: string, data: any) {
    this.server.to(`user:${userId}`).emit(event, data);
  }
}
