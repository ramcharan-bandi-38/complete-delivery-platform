import {
  Module,
  Controller,
  Get,
  Post,
  Patch,
  Body,
  Param,
  UseGuards,
  Req,
  Injectable,
  OnModuleInit,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { IsBoolean, IsNumber, IsEnum, Min, Max } from 'class-validator';
import { DatabaseService } from '../../common/database/database.service';
import { RedisService } from '../../common/redis/redis.service';
import { RabbitMQService, QUEUES } from '../../common/queue/rabbitmq.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { LocationsService, LocationsModule } from '../locations/locations.module';
import { Roles, RolesGuard } from '../../common/guards/roles.guard';

export class ToggleAvailabilityDto {
  @IsBoolean()
  isOnline: boolean;

  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude: number;

  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude: number;
}

export class DriverDeliveryStepDto {
  @IsEnum(['PICKED_UP', 'OUT_FOR_DELIVERY', 'DELIVERED'])
  status: 'PICKED_UP' | 'OUT_FOR_DELIVERY' | 'DELIVERED';
}

@Injectable()
export class DeliveryService implements OnModuleInit {
  private readonly logger = new Logger(DeliveryService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
    private readonly mq: RabbitMQService,
    private readonly realtime: RealtimeGateway,
    private readonly locations: LocationsService,
  ) {}

  async onModuleInit() {
    // Subscribe to RabbitMQ dispatch queue
    await this.mq.consume(QUEUES.ORDER_DISPATCH, async (msg) => {
      if (msg.orderId) {
        await this.dispatchNearestDriver(msg.orderId);
      }
    });
  }

  /**
   * Updates driver online/offline status and registers/removes them from Redis GEO index.
   */
  async setDriverAvailability(userId: string, dto: ToggleAvailabilityDto) {
    const drvRes = await this.db.query(
      'SELECT id, verification_status, is_available FROM drivers WHERE user_id = $1',
      [userId],
    );
    const driver = drvRes.rows[0];
    if (!driver) throw new NotFoundException('Driver profile not found');

    if (dto.isOnline && driver.verification_status !== 'APPROVED') {
      throw new ForbiddenException('Your KYC documents must be approved before going online');
    }

    await this.db.query(
      `UPDATE drivers SET
         is_online = $1,
         current_location = ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography,
         updated_at = NOW()
       WHERE id = $4`,
      [dto.isOnline, dto.longitude, dto.latitude, driver.id],
    );

    if (dto.isOnline && driver.is_available) {
      await this.redis.updateDriverGeoLocation(driver.id, dto.longitude, dto.latitude, {
        status: 'IDLE',
      });
    } else if (!dto.isOnline) {
      await this.redis.removeDriverFromActiveGeo(driver.id);
    }

    return { driverId: driver.id, isOnline: dto.isOnline };
  }

  /**
   * Spatial Nearest-Driver Matching Engine:
   * 1. Queries Redis GEOSEARCH within 8km of store coordinates.
   * 2. Filters out busy, unverified, or previously rejected drivers for this order.
   * 3. Creates OFFERED assignment and pushes real-time WebSocket + FCM offer.
   */
  async dispatchNearestDriver(orderId: string) {
    const orderRes = await this.db.query(
      `SELECT o.id, o.order_number, o.status, o.driver_id, o.delivery_snapshot, o.total_amount,
              s.id AS store_id, s.name AS store_name, s.address_line AS store_address,
              ST_Y(s.location::geometry) AS store_lat, ST_X(s.location::geometry) AS store_lng
       FROM orders o
       JOIN stores s ON s.id = o.store_id
       WHERE o.id = $1`,
      [orderId],
    );
    const order = orderRes.rows[0];
    if (!order || order.driver_id || order.status === 'CANCELLED' || order.status === 'DELIVERED') {
      return;
    }

    const candidates = await this.redis.findNearestDrivers(
      parseFloat(order.store_lng),
      parseFloat(order.store_lat),
      8, // 8 km search radius
      20,
    );

    if (candidates.length === 0) {
      this.logger.warn(`No online drivers found near store for order ${order.order_number}`);
      return;
    }

    // Exclude drivers who already rejected/expired this order
    const priorRes = await this.db.query(
      'SELECT driver_id FROM delivery_assignments WHERE order_id = $1',
      [orderId],
    );
    const excludedIds = new Set(priorRes.rows.map((r) => r.driver_id));

    for (const candidate of candidates) {
      if (excludedIds.has(candidate.driverId)) continue;

      // Verify DB availability and lock candidate
      const drvCheck = await this.db.query(
        `SELECT d.id, d.user_id FROM drivers d
         JOIN users u ON u.id = d.user_id
         WHERE d.id = $1 AND d.is_online = TRUE AND d.is_available = TRUE
           AND d.verification_status = 'APPROVED' AND u.status = 'ACTIVE'`,
        [candidate.driverId],
      );
      if (!drvCheck.rows[0]) continue;

      const routeInfo = await this.locations.computeRouteAndEta(
        parseFloat(order.store_lat),
        parseFloat(order.store_lng),
        order.delivery_snapshot.lat,
        order.delivery_snapshot.lng,
      );

      const assignRes = await this.db.query(
        `INSERT INTO delivery_assignments (order_id, driver_id, status, distance_to_store_km, estimated_duration_sec)
         VALUES ($1, $2, 'OFFERED', $3, $4)
         RETURNING id, offered_at`,
        [orderId, candidate.driverId, candidate.distanceKm, routeInfo.durationSeconds],
      );

      const offerPayload = {
        assignmentId: assignRes.rows[0].id,
        orderId: order.id,
        orderNumber: order.order_number,
        storeName: order.store_name,
        storeAddress: order.store_address,
        storeLat: parseFloat(order.store_lat),
        storeLng: parseFloat(order.store_lng),
        dropAddress: order.delivery_snapshot.streetAddress,
        dropLat: order.delivery_snapshot.lat,
        dropLng: order.delivery_snapshot.lng,
        distanceToStoreKm: candidate.distanceKm,
        estimatedTripSeconds: routeInfo.durationSeconds,
        estimatedEarning: Number((35 + (routeInfo.distanceMeters / 1000) * 7).toFixed(2)),
      };

      this.realtime.emitToDriver(candidate.driverId, 'delivery:offer', offerPayload);
      await this.mq.publish('notification.driver.offer', {
        driverUserId: drvCheck.rows[0].user_id,
        ...offerPayload,
      });

      this.logger.log(`Dispatched order ${order.order_number} to driver ${candidate.driverId}`);
      return offerPayload;
    }
  }

  /**
   * Atomic Driver Acceptance (prevents race condition when multiple drivers tap Accept)
   */
  async respondToAssignment(userId: string, assignmentId: string, accept: boolean) {
    const drvRes = await this.db.query('SELECT id, full_name, vehicle_number FROM drivers WHERE user_id = $1', [userId]);
    const driver = drvRes.rows[0];
    if (!driver) throw new NotFoundException('Driver not found');

    if (!accept) {
      const rejRes = await this.db.query(
        `UPDATE delivery_assignments SET status = 'REJECTED', responded_at = NOW()
         WHERE id = $1 AND driver_id = $2 AND status = 'OFFERED'
         RETURNING order_id`,
        [assignmentId, driver.id],
      );
      if (rejRes.rows[0]) {
        // Re-dispatch immediately to next nearest driver
        await this.mq.publish('order.ready_for_dispatch', { orderId: rejRes.rows[0].order_id });
      }
      return { accepted: false };
    }

    const acceptedData = await this.db.withTransaction(async (client) => {
      const assignRes = await client.query(
        `SELECT * FROM delivery_assignments WHERE id = $1 AND driver_id = $2 FOR UPDATE`,
        [assignmentId, driver.id],
      );
      const assignment = assignRes.rows[0];
      if (!assignment || assignment.status !== 'OFFERED') {
        throw new BadRequestException('Delivery offer is no longer available');
      }

      const orderRes = await client.query(
        `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
        [assignment.order_id],
      );
      const order = orderRes.rows[0];
      if (!order || order.driver_id || order.status === 'CANCELLED') {
        throw new BadRequestException('Order was already assigned or cancelled');
      }

      await client.query(
        `UPDATE delivery_assignments SET status = 'ACCEPTED', responded_at = NOW() WHERE id = $1`,
        [assignmentId],
      );

      // Expire any other pending offers for this order
      await client.query(
        `UPDATE delivery_assignments SET status = 'EXPIRED', responded_at = NOW()
         WHERE order_id = $1 AND id <> $2 AND status = 'OFFERED'`,
        [order.id, assignmentId],
      );

      const updatedOrder = await client.query(
        `UPDATE orders SET
           driver_id = $1,
           status = CASE WHEN status IN ('MERCHANT_ACCEPTED', 'PREPARING', 'READY_FOR_PICKUP') THEN 'DRIVER_ASSIGNED' ELSE status END,
           updated_at = NOW()
         WHERE id = $2
         RETURNING *`,
        [driver.id, order.id],
      );

      await client.query('UPDATE drivers SET is_available = FALSE WHERE id = $1', [driver.id]);

      return { order: updatedOrder.rows[0], assignment };
    });

    await this.redis.removeDriverFromActiveGeo(driver.id);

    this.realtime.emitToOrder(acceptedData.order.id, 'order:status', {
      orderId: acceptedData.order.id,
      status: acceptedData.order.status,
      driver: {
        id: driver.id,
        name: driver.full_name,
        vehicleNumber: driver.vehicle_number,
      },
    });

    this.realtime.emitToStore(acceptedData.order.store_id, 'order:driver_assigned', {
      orderId: acceptedData.order.id,
      driverName: driver.full_name,
      vehicleNumber: driver.vehicle_number,
    });

    await this.mq.publish('notification.order.status', {
      orderId: acceptedData.order.id,
      status: 'DRIVER_ASSIGNED',
      customerId: acceptedData.order.customer_id,
    });

    return { accepted: true, order: acceptedData.order };
  }

  /**
   * Driver Execution Steps:
   * DRIVER_ASSIGNED -> PICKED_UP -> OUT_FOR_DELIVERY -> DELIVERED
   * On DELIVERED: settles COD payment, credits driver_earnings ledger, and frees driver.
   */
  async updateDeliveryProgress(
    userId: string,
    orderId: string,
    nextStatus: 'PICKED_UP' | 'OUT_FOR_DELIVERY' | 'DELIVERED',
  ) {
    const drvRes = await this.db.query('SELECT id FROM drivers WHERE user_id = $1', [userId]);
    const driverId = drvRes.rows[0]?.id;
    if (!driverId) throw new NotFoundException('Driver profile not found');

    const result = await this.db.withTransaction(async (client) => {
      const orderRes = await client.query(
        'SELECT * FROM orders WHERE id = $1 AND driver_id = $2 FOR UPDATE',
        [orderId, driverId],
      );
      const order = orderRes.rows[0];
      if (!order) throw new ForbiddenException('Order not assigned to you');

      const allowed: Record<string, string[]> = {
        DRIVER_ASSIGNED: ['PICKED_UP'],
        READY_FOR_PICKUP: ['PICKED_UP'],
        PICKED_UP: ['OUT_FOR_DELIVERY', 'DELIVERED'],
        OUT_FOR_DELIVERY: ['DELIVERED'],
      };

      if (!allowed[order.status]?.includes(nextStatus)) {
        throw new BadRequestException(`Cannot move order from ${order.status} to ${nextStatus}`);
      }

      const updOrder = await client.query(
        `UPDATE orders SET
           status = $1,
           picked_up_at = CASE WHEN $1 = 'PICKED_UP' THEN NOW() ELSE picked_up_at END,
           delivered_at = CASE WHEN $1 = 'DELIVERED' THEN NOW() ELSE delivered_at END,
           updated_at = NOW()
         WHERE id = $2
         RETURNING *`,
        [nextStatus, orderId],
      );

      if (nextStatus === 'PICKED_UP') {
        await client.query(
          `UPDATE delivery_assignments SET status = 'PICKED_UP', picked_up_at = NOW()
           WHERE order_id = $1 AND driver_id = $2 AND status = 'ACCEPTED'`,
          [orderId, driverId],
        );
      } else if (nextStatus === 'DELIVERED') {
        await client.query(
          `UPDATE delivery_assignments SET status = 'COMPLETED', completed_at = NOW()
           WHERE order_id = $1 AND driver_id = $2`,
          [orderId, driverId],
        );

        // Mark COD payment as CAPTURED upon cash collection
        if (order.payment_method === 'COD') {
          await client.query(
            `UPDATE payments SET status = 'CAPTURED', paid_at = NOW(), updated_at = NOW()
             WHERE order_id = $1`,
            [orderId],
          );
        }

        // Calculate & credit driver earnings
        const baseFee = 35.0;
        const distanceBonus = Number((parseFloat(order.delivery_fee) * 0.75).toFixed(2));
        const totalEarned = Number((baseFee + distanceBonus).toFixed(2));

        await client.query(
          `INSERT INTO driver_earnings (driver_id, order_id, base_fee, distance_bonus, total_earned)
           VALUES ($1, $2, $3, $4, $5)`,
          [driverId, orderId, baseFee, distanceBonus, totalEarned],
        );

        await client.query(
          `INSERT INTO transactions (reference_code, order_id, user_id, entry_type, category, amount, description)
           VALUES ($1, $2, $3, 'CREDIT', 'DRIVER_EARNING', $4, $5)`,
          [
            `ERN-${Date.now()}-${order.order_number}`,
            orderId,
            userId,
            totalEarned,
            `Delivery payout for ${order.order_number}`,
          ],
        );

        // Free driver for next delivery & increment total deliveries
        await client.query(
          `UPDATE drivers SET is_available = TRUE, total_deliveries = total_deliveries + 1, updated_at = NOW()
           WHERE id = $1`,
          [driverId],
        );
      }

      return updOrder.rows[0];
    });

    this.realtime.emitToOrder(orderId, 'order:status', {
      orderId,
      status: nextStatus,
      timestamp: Date.now(),
    });

    await this.mq.publish('notification.order.status', {
      orderId,
      status: nextStatus,
      customerId: result.customer_id,
    });

    return result;
  }

  async getDriverEarningsAndHistory(userId: string) {
    const drvRes = await this.db.query(
      'SELECT id, rating_avg, total_deliveries, is_online, verification_status FROM drivers WHERE user_id = $1',
      [userId],
    );
    const driver = drvRes.rows[0];
    if (!driver) throw new NotFoundException('Driver profile not found');

    const summaryRes = await this.db.query(
      `SELECT
         COALESCE(SUM(total_earned), 0)::numeric(10,2) AS lifetime_earnings,
         COALESCE(SUM(total_earned) FILTER (WHERE created_at >= CURRENT_DATE), 0)::numeric(10,2) AS today_earnings,
         COALESCE(SUM(total_earned) FILTER (WHERE payout_status = 'UNPAID'), 0)::numeric(10,2) AS pending_payout
       FROM driver_earnings WHERE driver_id = $1`,
      [driver.id],
    );

    const tripsRes = await this.db.query(
      `SELECT de.*, o.order_number, o.delivered_at, s.name AS store_name
       FROM driver_earnings de
       JOIN orders o ON o.id = de.order_id
       JOIN stores s ON s.id = o.store_id
       WHERE de.driver_id = $1
       ORDER BY de.created_at DESC
       LIMIT 50`,
      [driver.id],
    );

    return {
      profile: driver,
      summary: summaryRes.rows[0],
      trips: tripsRes.rows,
    };
  }
}

@Controller('delivery')
@UseGuards(AuthGuard('jwt'), RolesGuard)
export class DeliveryController {
  constructor(private readonly deliveryService: DeliveryService) {}

  @Post('driver/availability')
  @Roles('DRIVER')
  toggleAvailability(@Req() req: any, @Body() dto: ToggleAvailabilityDto) {
    return this.deliveryService.setDriverAvailability(req.user.sub, dto);
  }

  @Post('assignments/:id/accept')
  @Roles('DRIVER')
  acceptAssignment(@Req() req: any, @Param('id') id: string) {
    return this.deliveryService.respondToAssignment(req.user.sub, id, true);
  }

  @Post('assignments/:id/reject')
  @Roles('DRIVER')
  rejectAssignment(@Req() req: any, @Param('id') id: string) {
    return this.deliveryService.respondToAssignment(req.user.sub, id, false);
  }

  @Patch('orders/:orderId/status')
  @Roles('DRIVER')
  updateStatus(
    @Req() req: any,
    @Param('orderId') orderId: string,
    @Body() dto: DriverDeliveryStepDto,
  ) {
    return this.deliveryService.updateDeliveryProgress(req.user.sub, orderId, dto.status);
  }

  @Get('driver/earnings')
  @Roles('DRIVER')
  earnings(@Req() req: any) {
    return this.deliveryService.getDriverEarningsAndHistory(req.user.sub);
  }
}

@Module({
  imports: [LocationsModule],
  controllers: [DeliveryController],
  providers: [DeliveryService],
  exports: [DeliveryService],
})
export class DeliveryModule {}
