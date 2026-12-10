import {
  Module,
  Controller,
  Get,
  Post,
  Patch,
  Body,
  Param,
  Headers,
  UseGuards,
  Req,
  Injectable,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { IsUUID, IsEnum, IsOptional, IsString } from 'class-validator';
import * as crypto from 'crypto';
import { DatabaseService } from '../../common/database/database.service';
import { RabbitMQService } from '../../common/queue/rabbitmq.service';
import { Roles, RolesGuard } from '../../common/guards/roles.guard';

export class PlaceOrderDto {
  @IsUUID()
  deliveryAddressId: string;

  @IsEnum(['RAZORPAY', 'CASHFREE', 'COD'])
  paymentMethod: 'RAZORPAY' | 'CASHFREE' | 'COD';
}

export class CancelOrderDto {
  @IsString()
  reason: string;
}

export class UpdateOrderStatusDto {
  @IsEnum(['MERCHANT_ACCEPTED', 'PREPARING', 'READY_FOR_PICKUP'])
  status: 'MERCHANT_ACCEPTED' | 'PREPARING' | 'READY_FOR_PICKUP';
}

@Injectable()
export class OrdersService {
  constructor(
    private readonly db: DatabaseService,
    private readonly mq: RabbitMQService,
  ) {}

  /**
   * Idempotent ACID Checkout:
   * 1. Prevents duplicate orders via Idempotency-Key.
   * 2. Validates delivery radius using PostGIS ST_Distance.
   * 3. Locks product inventory rows (FOR UPDATE) to prevent overselling.
   * 4. Computes taxes, delivery fee, and platform commission.
   * 5. Clears cart and emits RabbitMQ domain events.
   */
  async placeOrder(userId: string, dto: PlaceOrderDto, idempotencyKey?: string) {
    if (!idempotencyKey || idempotencyKey.trim().length < 8) {
      throw new BadRequestException('Valid Idempotency-Key header is required');
    }

    // Check existing order for idempotent retry safety
    const existing = await this.db.query(
      'SELECT * FROM orders WHERE idempotency_key = $1',
      [idempotencyKey],
    );
    if (existing.rows[0]) {
      return existing.rows[0];
    }

    const result = await this.db.withTransaction(async (client) => {
      const custRes = await client.query(
        'SELECT id FROM customers WHERE user_id = $1',
        [userId],
      );
      const customer = custRes.rows[0];
      if (!customer) throw new NotFoundException('Customer profile not found');

      // Validate address ownership
      const addrRes = await client.query(
        `SELECT *, ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng
         FROM delivery_addresses WHERE id = $1 AND customer_id = $2`,
        [dto.deliveryAddressId, customer.id],
      );
      const address = addrRes.rows[0];
      if (!address) throw new BadRequestException('Invalid delivery address');

      // Fetch active cart
      const cartRes = await client.query(
        'SELECT id, store_id FROM shopping_carts WHERE customer_id = $1 FOR UPDATE',
        [customer.id],
      );
      const cart = cartRes.rows[0];
      if (!cart || !cart.store_id) {
        throw new BadRequestException('Shopping cart is empty');
      }

      // Fetch store + merchant commission + check delivery distance via PostGIS
      const storeRes = await client.query(
        `SELECT s.*, m.commission_rate,
                ST_Y(s.location::geometry) AS store_lat,
                ST_X(s.location::geometry) AS store_lng,
                (ST_Distance(s.location, $2::geography) / 1000.0) AS distance_km
         FROM stores s
         JOIN merchants m ON m.id = s.merchant_id
         WHERE s.id = $1`,
        [cart.store_id, address.location],
      );
      const store = storeRes.rows[0];
      if (!store || !store.is_open) {
        throw new BadRequestException('Store is currently closed');
      }
      if (parseFloat(store.distance_km) > parseFloat(store.delivery_radius_km)) {
        throw new BadRequestException(
          `Delivery address is ${parseFloat(store.distance_km).toFixed(1)} km away, exceeding store radius (${store.delivery_radius_km} km)`,
        );
      }

      // Lock product rows in deterministic UUID order to prevent deadlocks
      const cartItemsRes = await client.query(
        `SELECT ci.product_id, ci.quantity
         FROM cart_items ci
         WHERE ci.cart_id = $1
         ORDER BY ci.product_id ASC`,
        [cart.id],
      );
      if (cartItemsRes.rows.length === 0) {
        throw new BadRequestException('Shopping cart has no items');
      }

      let subtotal = 0;
      const lockedLines: Array<{
        productId: string;
        name: string;
        unitPrice: number;
        quantity: number;
        lineTotal: number;
      }> = [];

      for (const item of cartItemsRes.rows) {
        const prodRes = await client.query(
          `SELECT id, name, price, discount_price, stock_quantity, is_available
           FROM products WHERE id = $1 FOR UPDATE`,
          [item.product_id],
        );
        const product = prodRes.rows[0];
        if (!product || !product.is_available || product.stock_quantity < item.quantity) {
          throw new BadRequestException(
            `Insufficient stock for "${product?.name || item.product_id}"`,
          );
        }

        const unitPrice = parseFloat(product.discount_price ?? product.price);
        const lineTotal = Number((unitPrice * item.quantity).toFixed(2));
        subtotal += lineTotal;

        lockedLines.push({
          productId: product.id,
          name: product.name,
          unitPrice,
          quantity: item.quantity,
          lineTotal,
        });

        // Decrement inventory atomically
        await client.query(
          'UPDATE products SET stock_quantity = stock_quantity - $1, updated_at = NOW() WHERE id = $2',
          [item.quantity, product.id],
        );
      }

      const distanceKm = parseFloat(store.distance_km);
      const deliveryFee = Number((25 + Math.max(0, distanceKm - 2) * 8).toFixed(2));
      const taxAmount = Number((subtotal * 0.05).toFixed(2));
      const totalAmount = Number((subtotal + deliveryFee + taxAmount).toFixed(2));
      const platformCommission = Number(
        ((subtotal * parseFloat(store.commission_rate)) / 100).toFixed(2),
      );

      const initialStatus = dto.paymentMethod === 'COD' ? 'PLACED' : 'PENDING_PAYMENT';
      const orderNumber = `ORD-${Date.now().toString(36).toUpperCase()}-${crypto
        .randomBytes(2)
        .toString('hex')
        .toUpperCase()}`;

      const etaMinutes = (store.prep_time_minutes || 20) + Math.ceil(distanceKm * 4) + 10;

      const orderRes = await client.query(
        `INSERT INTO orders (
           order_number, idempotency_key, customer_id, store_id, delivery_address_id,
           delivery_snapshot, status, subtotal_amount, delivery_fee, tax_amount,
           total_amount, platform_commission, payment_method, estimated_delivery_at
         )
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12, $13, NOW() + ($14 || ' minutes')::interval)
         RETURNING *`,
        [
          orderNumber,
          idempotencyKey,
          customer.id,
          store.id,
          address.id,
          JSON.stringify({
            recipientName: address.recipient_name,
            recipientPhone: address.recipient_phone,
            streetAddress: address.street_address,
            landmark: address.landmark,
            city: address.city,
            postalCode: address.postal_code,
            lat: address.lat,
            lng: address.lng,
          }),
          initialStatus,
          subtotal,
          deliveryFee,
          taxAmount,
          totalAmount,
          platformCommission,
          dto.paymentMethod,
          etaMinutes.toString(),
        ],
      );
      const order = orderRes.rows[0];

      for (const line of lockedLines) {
        await client.query(
          `INSERT INTO order_items (order_id, product_id, product_name, unit_price, quantity, total_price)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [order.id, line.productId, line.name, line.unitPrice, line.quantity, line.lineTotal],
        );
      }

      if (dto.paymentMethod === 'COD') {
        await client.query(
          `INSERT INTO payments (order_id, idempotency_key, gateway, amount, status, payment_channel)
           VALUES ($1, $2, 'COD', $3, 'AUTHORIZED', 'CASH')`,
          [order.id, `pay_${idempotencyKey}`, totalAmount],
        );
      }

      // Clear shopping cart
      await client.query('DELETE FROM cart_items WHERE cart_id = $1', [cart.id]);
      await client.query('UPDATE shopping_carts SET store_id = NULL WHERE id = $1', [cart.id]);

      return { order, storeUserId: store.merchant_id };
    });

    if (dto.paymentMethod === 'COD') {
      await this.mq.publish('notification.order.placed', {
        orderId: result.order.id,
        storeId: result.order.store_id,
        customerUserId: userId,
      });
    }

    return result.order;
  }

  /**
   * Merchant Order Lifecycle Transitions:
   * PLACED -> MERCHANT_ACCEPTED -> PREPARING -> READY_FOR_PICKUP
   */
  async updateMerchantOrderStatus(
    userId: string,
    orderId: string,
    nextStatus: 'MERCHANT_ACCEPTED' | 'PREPARING' | 'READY_FOR_PICKUP',
  ) {
    const validTransitions: Record<string, string[]> = {
      PLACED: ['MERCHANT_ACCEPTED'],
      MERCHANT_ACCEPTED: ['PREPARING', 'READY_FOR_PICKUP'],
      PREPARING: ['READY_FOR_PICKUP'],
    };

    const orderRes = await this.db.query(
      `SELECT o.*, s.merchant_id
       FROM orders o
       JOIN stores s ON s.id = o.store_id
       JOIN merchants m ON m.id = s.merchant_id
       WHERE o.id = $1 AND m.user_id = $2`,
      [orderId, userId],
    );
    const order = orderRes.rows[0];
    if (!order) throw new ForbiddenException('Order not found for your store');

    if (!validTransitions[order.status]?.includes(nextStatus)) {
      throw new BadRequestException(
        `Invalid status transition from ${order.status} to ${nextStatus}`,
      );
    }

    const updated = await this.db.query(
      `UPDATE orders SET
         status = $1,
         accepted_at = CASE WHEN $1 = 'MERCHANT_ACCEPTED' THEN NOW() ELSE accepted_at END,
         updated_at = NOW()
       WHERE id = $2
       RETURNING *`,
      [nextStatus, orderId],
    );

    // Trigger automated nearest-driver dispatch as soon as merchant accepts order
    if (nextStatus === 'MERCHANT_ACCEPTED') {
      await this.mq.publish('order.ready_for_dispatch', {
        orderId: order.id,
        storeId: order.store_id,
      });
    }

    await this.mq.publish('notification.order.status', {
      orderId: order.id,
      status: nextStatus,
      customerId: order.customer_id,
    });

    return updated.rows[0];
  }

  /**
   * Deterministic Business Rule Cancellation:
   * - Customers can cancel only BEFORE 'PREPARING' (i.e. PENDING_PAYMENT, PLACED, MERCHANT_ACCEPTED).
   * - Merchants/Admins can cancel any non-delivered order.
   * - Restores inventory atomically and triggers automatic refund if payment was captured.
   */
  async cancelOrder(
    userId: string,
    role: 'CUSTOMER' | 'MERCHANT' | 'ADMIN',
    orderId: string,
    reason: string,
  ) {
    const cancelledOrder = await this.db.withTransaction(async (client) => {
      const orderRes = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [
        orderId,
      ]);
      const order = orderRes.rows[0];
      if (!order) throw new NotFoundException('Order not found');

      if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
        throw new BadRequestException(`Order cannot be cancelled in ${order.status} state`);
      }

      if (role === 'CUSTOMER') {
        const custCheck = await client.query(
          'SELECT 1 FROM customers WHERE id = $1 AND user_id = $2',
          [order.customer_id, userId],
        );
        if (!custCheck.rows[0]) throw new ForbiddenException('Not your order');

        const customerAllowedStates = ['PENDING_PAYMENT', 'PLACED', 'MERCHANT_ACCEPTED'];
        if (!customerAllowedStates.includes(order.status)) {
          throw new BadRequestException(
            'Order is already being prepared or out for delivery and cannot be cancelled',
          );
        }
      }

      // Restore product stock quantities
      const itemsRes = await client.query(
        'SELECT product_id, quantity FROM order_items WHERE order_id = $1',
        [orderId],
      );
      for (const item of itemsRes.rows) {
        await client.query(
          'UPDATE products SET stock_quantity = stock_quantity + $1 WHERE id = $2',
          [item.quantity, item.product_id],
        );
      }

      // Free assigned driver if any
      if (order.driver_id) {
        await client.query('UPDATE drivers SET is_available = TRUE WHERE id = $1', [
          order.driver_id,
        ]);
      }

      // Queue refund if online payment was already captured
      const payRes = await client.query(
        `SELECT id, amount FROM payments WHERE order_id = $1 AND status = 'CAPTURED'`,
        [orderId],
      );
      if (payRes.rows[0]) {
        await client.query(
          `INSERT INTO refunds (order_id, payment_id, amount, reason, status)
           VALUES ($1, $2, $3, $4, 'PENDING')`,
          [orderId, payRes.rows[0].id, payRes.rows[0].amount, reason],
        );
      }

      const upd = await client.query(
        `UPDATE orders SET
           status = 'CANCELLED',
           cancelled_at = NOW(),
           cancellation_reason = $1,
           cancelled_by = $2,
           updated_at = NOW()
         WHERE id = $3
         RETURNING *`,
        [reason, role, orderId],
      );

      return upd.rows[0];
    });

    await this.mq.publish('notification.order.cancelled', {
      orderId: cancelledOrder.id,
      customerId: cancelledOrder.customer_id,
      reason,
    });

    return cancelledOrder;
  }

  async getCustomerOrders(userId: string) {
    const res = await this.db.query(
      `SELECT o.*, s.name AS store_name, s.logo_url AS store_logo
       FROM orders o
       JOIN customers c ON c.id = o.customer_id
       JOIN stores s ON s.id = o.store_id
       WHERE c.user_id = $1
       ORDER BY o.created_at DESC
       LIMIT 50`,
      [userId],
    );
    return res.rows;
  }

  async getMerchantOrders(userId: string) {
    const res = await this.db.query(
      `SELECT o.*,
              json_agg(json_build_object(
                'productName', oi.product_name,
                'quantity', oi.quantity,
                'unitPrice', oi.unit_price,
                'totalPrice', oi.total_price
              )) AS items
       FROM orders o
       JOIN stores s ON s.id = o.store_id
       JOIN merchants m ON m.id = s.merchant_id
       JOIN order_items oi ON oi.order_id = o.id
       WHERE m.user_id = $1
       GROUP BY o.id
       ORDER BY o.created_at DESC
       LIMIT 100`,
      [userId],
    );
    return res.rows;
  }
}

@Controller('orders')
@UseGuards(AuthGuard('jwt'), RolesGuard)
export class OrdersController {
  constructor(private readonly ordersService: OrdersService) {}

  @Post()
  @Roles('CUSTOMER')
  placeOrder(
    @Req() req: any,
    @Body() dto: PlaceOrderDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.ordersService.placeOrder(req.user.sub, dto, idempotencyKey);
  }

  @Get('customer/mine')
  @Roles('CUSTOMER')
  customerOrders(@Req() req: any) {
    return this.ordersService.getCustomerOrders(req.user.sub);
  }

  @Get('merchant/mine')
  @Roles('MERCHANT')
  merchantOrders(@Req() req: any) {
    return this.ordersService.getMerchantOrders(req.user.sub);
  }

  @Patch(':id/merchant-status')
  @Roles('MERCHANT')
  updateMerchantStatus(
    @Req() req: any,
    @Param('id') id: string,
    @Body() dto: UpdateOrderStatusDto,
  ) {
    return this.ordersService.updateMerchantOrderStatus(req.user.sub, id, dto.status);
  }

  @Post(':id/cancel')
  @Roles('CUSTOMER', 'MERCHANT', 'ADMIN')
  cancel(@Req() req: any, @Param('id') id: string, @Body() dto: CancelOrderDto) {
    return this.ordersService.cancelOrder(req.user.sub, req.user.role, id, dto.reason);
  }
}

@Module({
  controllers: [OrdersController],
  providers: [OrdersService],
  exports: [OrdersService],
})
export class OrdersModule {}
