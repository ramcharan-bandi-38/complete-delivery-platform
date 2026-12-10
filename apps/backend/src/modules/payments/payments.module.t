import {
  Module,
  Controller,
  Post,
  Get,
  Body,
  Headers,
  Param,
  UseGuards,
  Req,
  Injectable,
  BadRequestException,
  UnauthorizedException,
  NotFoundException,
  Logger,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ConfigService } from '@nestjs/config';
import { IsUUID, IsEnum, IsString, IsOptional, IsNumber, Min } from 'class-validator';
import * as crypto from 'crypto';
import axios from 'axios';
import { DatabaseService } from '../../common/database/database.service';
import { RabbitMQService } from '../../common/queue/rabbitmq.service';
import { Roles, RolesGuard } from '../../common/guards/roles.guard';

export class InitiatePaymentDto {
  @IsUUID()
  orderId: string;

  @IsEnum(['RAZORPAY', 'CASHFREE'])
  gateway: 'RAZORPAY' | 'CASHFREE';
}

export class VerifyRazorpayDto {
  @IsUUID()
  orderId: string;

  @IsString()
  razorpayOrderId: string;

  @IsString()
  razorpayPaymentId: string;

  @IsString()
  razorpaySignature: string;
}

export class ProcessRefundDto {
  @IsNumber()
  @Min(1)
  amount: number;

  @IsString()
  reason: string;
}

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly config: ConfigService,
    private readonly mq: RabbitMQService,
  ) {}

  /**
   * Creates a server-side payment order on Razorpay or Cashfree.
   * Never trusts client-provided amounts; reads exact total from PostgreSQL.
   */
  async initiateOnlinePayment(userId: string, dto: InitiatePaymentDto) {
    const orderRes = await this.db.query(
      `SELECT o.*, c.user_id AS customer_user_id, u.email, u.phone
       FROM orders o
       JOIN customers c ON c.id = o.customer_id
       JOIN users u ON u.id = c.user_id
       WHERE o.id = $1 AND c.user_id = $2`,
      [dto.orderId, userId],
    );
    const order = orderRes.rows[0];
    if (!order) throw new NotFoundException('Order not found');
    if (order.status !== 'PENDING_PAYMENT') {
      throw new BadRequestException(`Order is already in ${order.status} state`);
    }

    // Return existing initiated payment if already created (idempotency)
    const existingPay = await this.db.query(
      'SELECT * FROM payments WHERE order_id = $1',
      [order.id],
    );
    if (existingPay.rows[0] && existingPay.rows[0].status === 'INITIATED') {
      return existingPay.rows[0];
    }

    const amountInPaise = Math.round(parseFloat(order.total_amount) * 100);
    let gatewayOrderId = '';
    let paymentSessionId: string | null = null;

    if (dto.gateway === 'RAZORPAY') {
      const keyId = this.config.getOrThrow<string>('RAZORPAY_KEY_ID');
      const keySecret = this.config.getOrThrow<string>('RAZORPAY_KEY_SECRET');
      const authHeader = Buffer.from(`${keyId}:${keySecret}`).toString('base64');

      const rzpRes = await axios.post(
        'https://api.razorpay.com/v1/orders',
        {
          amount: amountInPaise,
          currency: 'INR',
          receipt: order.order_number,
          notes: { internalOrderId: order.id },
        },
        { headers: { Authorization: `Basic ${authHeader}` } },
      );
      gatewayOrderId = rzpRes.data.id;
    } else if (dto.gateway === 'CASHFREE') {
      const appId = this.config.getOrThrow<string>('CASHFREE_APP_ID');
      const secretKey = this.config.getOrThrow<string>('CASHFREE_SECRET_KEY');
      const baseUrl =
        this.config.get('CASHFREE_ENV') === 'PRODUCTION'
          ? 'https://api.cashfree.com/pg/orders'
          : 'https://sandbox.cashfree.com/pg/orders';

      const cfRes = await axios.post(
        baseUrl,
        {
          order_id: order.order_number,
          order_amount: parseFloat(order.total_amount),
          order_currency: 'INR',
          customer_details: {
            customer_id: order.customer_id,
            customer_phone: order.phone,
            customer_email: order.email || 'customer@deliveryplatform.com',
          },
        },
        {
          headers: {
            'x-client-id': appId,
            'x-client-secret': secretKey,
            'x-api-version': '2023-08-01',
          },
        },
      );
      gatewayOrderId = cfRes.data.cf_order_id;
      paymentSessionId = cfRes.data.payment_session_id;
    }

    const payRes = await this.db.query(
      `INSERT INTO payments (order_id, idempotency_key, gateway, gateway_order_id, amount, status)
       VALUES ($1, $2, $3, $4, $5, 'INITIATED')
       RETURNING *`,
      [order.id, `pg_${order.id}`, dto.gateway, gatewayOrderId, order.total_amount],
    );

    return {
      ...payRes.rows[0],
      keyId: dto.gateway === 'RAZORPAY' ? this.config.get('RAZORPAY_KEY_ID') : undefined,
      paymentSessionId,
    };
  }

  /**
   * Client-callback server-side HMAC signature verification for Razorpay
   */
  async verifyRazorpaySignature(userId: string, dto: VerifyRazorpayDto) {
    const secret = this.config.getOrThrow<string>('RAZORPAY_KEY_SECRET');
    const expectedSignature = crypto
      .createHmac('sha256', secret)
      .update(`${dto.razorpayOrderId}|${dto.razorpayPaymentId}`)
      .digest('hex');

    if (
      !crypto.timingSafeEqual(
        Buffer.from(expectedSignature, 'utf8'),
        Buffer.from(dto.razorpaySignature, 'utf8'),
      )
    ) {
      throw new UnauthorizedException('Invalid Razorpay payment signature');
    }

    return this.capturePaymentAtomically(
      dto.razorpayOrderId,
      dto.razorpayPaymentId,
      'ONLINE',
      { verifiedVia: 'CLIENT_CALLBACK' },
    );
  }

  /**
   * Authoritative Razorpay Webhook Handler (prevents missed client callbacks)
   */
  async handleRazorpayWebhook(rawBody: string, signature: string) {
    const webhookSecret = this.config.getOrThrow<string>('RAZORPAY_WEBHOOK_SECRET');
    const expected = crypto
      .createHmac('sha256', webhookSecret)
      .update(rawBody)
      .digest('hex');

    if (!signature || expected !== signature) {
      throw new UnauthorizedException('Invalid Razorpay webhook signature');
    }

    const event = JSON.parse(rawBody);
    if (event.event === 'payment.captured') {
      const entity = event.payload.payment.entity;
      await this.capturePaymentAtomically(
        entity.order_id,
        entity.id,
        entity.method?.toUpperCase() || 'ONLINE',
        event,
      );
    }
    return { received: true };
  }

  /**
   * Authoritative Cashfree Webhook Handler
   */
  async handleCashfreeWebhook(rawBody: string, timestamp: string, signature: string) {
    const webhookSecret = this.config.getOrThrow<string>('CASHFREE_WEBHOOK_SECRET');
    const signedPayload = `${timestamp}${rawBody}`;
    const expected = crypto
      .createHmac('sha256', webhookSecret)
      .update(signedPayload)
      .digest('base64');

    if (!signature || expected !== signature) {
      throw new UnauthorizedException('Invalid Cashfree webhook signature');
    }

    const event = JSON.parse(rawBody);
    if (event.type === 'PAYMENT_SUCCESS_WEBHOOK') {
      const cfOrderId = event.data?.order?.cf_order_id;
      const cfPaymentId = String(event.data?.payment?.cf_payment_id);
      const method = event.data?.payment?.payment_group || 'ONLINE';
      await this.capturePaymentAtomically(cfOrderId, cfPaymentId, method, event);
    }
    return { received: true };
  }

  /**
   * Idempotent Payment Capture + Ledger Entry + Order Transition to PLACED
   */
  private async capturePaymentAtomically(
    gatewayOrderId: string,
    gatewayPaymentId: string,
    channel: string,
    rawPayload: any,
  ) {
    const result = await this.db.withTransaction(async (client) => {
      const payRes = await client.query(
        'SELECT * FROM payments WHERE gateway_order_id = $1 FOR UPDATE',
        [gatewayOrderId],
      );
      const payment = payRes.rows[0];
      if (!payment) {
        this.logger.warn(`Webhook received for unknown gatewayOrderId: ${gatewayOrderId}`);
        return null;
      }

      // Idempotency guard: prevent duplicate capture & duplicate ledger entries
      if (payment.status === 'CAPTURED') {
        return payment;
      }

      const updPay = await client.query(
        `UPDATE payments SET
           status = 'CAPTURED',
           gateway_payment_id = $1,
           payment_channel = $2,
           raw_webhook_payload = $3::jsonb,
           paid_at = NOW(),
           updated_at = NOW()
         WHERE id = $4
         RETURNING *`,
        [gatewayPaymentId, channel, JSON.stringify(rawPayload), payment.id],
      );

      const orderRes = await client.query(
        `UPDATE orders SET status = 'PLACED', updated_at = NOW()
         WHERE id = $1 AND status = 'PENDING_PAYMENT'
         RETURNING id, store_id, customer_id, total_amount`,
        [payment.order_id],
      );

      if (orderRes.rows[0]) {
        const custUser = await client.query(
          'SELECT user_id FROM customers WHERE id = $1',
          [orderRes.rows[0].customer_id],
        );

        // Record immutable double-entry ledger transaction
        await client.query(
          `INSERT INTO transactions (reference_code, order_id, payment_id, user_id, entry_type, category, amount, description)
           VALUES ($1, $2, $3, $4, 'DEBIT', 'ORDER_PAYMENT', $5, $6)`,
          [
            `TXN-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
            payment.order_id,
            payment.id,
            custUser.rows[0].user_id,
            payment.amount,
            `Online payment captured via ${payment.gateway}`,
          ],
        );
      }

      return { payment: updPay.rows[0], order: orderRes.rows[0] };
    });

    if (result && (result as any).order) {
      const ord = (result as any).order;
      await this.mq.publish('notification.order.placed', {
        orderId: ord.id,
        storeId: ord.store_id,
        customerId: ord.customer_id,
      });
    }

    return result;
  }

  /**
   * Admin Refund Execution
   */
  async processRefund(adminUserId: string, refundId: string) {
    return this.db.withTransaction(async (client) => {
      const refRes = await client.query(
        `SELECT r.*, p.gateway, p.gateway_payment_id, o.customer_id
         FROM refunds r
         JOIN payments p ON p.id = r.payment_id
         JOIN orders o ON o.id = r.order_id
         WHERE r.id = $1 FOR UPDATE`,
        [refundId],
      );
      const refund = refRes.rows[0];
      if (!refund) throw new NotFoundException('Refund request not found');
      if (refund.status === 'PROCESSED') return refund;

      let gatewayRefundId = `rfnd_local_${Date.now()}`;
      if (refund.gateway === 'RAZORPAY' && refund.gateway_payment_id) {
        const keyId = this.config.getOrThrow<string>('RAZORPAY_KEY_ID');
        const keySecret = this.config.getOrThrow<string>('RAZORPAY_KEY_SECRET');
        const authHeader = Buffer.from(`${keyId}:${keySecret}`).toString('base64');

        const rzpRef = await axios.post(
          `https://api.razorpay.com/v1/payments/${refund.gateway_payment_id}/refund`,
          { amount: Math.round(parseFloat(refund.amount) * 100) },
          { headers: { Authorization: `Basic ${authHeader}` } },
        );
        gatewayRefundId = rzpRef.data.id;
      }

      const upd = await client.query(
        `UPDATE refunds SET
           status = 'PROCESSED',
           gateway_refund_id = $1,
           processed_by = $2,
           processed_at = NOW()
         WHERE id = $3
         RETURNING *`,
        [gatewayRefundId, adminUserId, refundId],
      );

      await client.query(
        `UPDATE payments SET status = 'REFUNDED', updated_at = NOW() WHERE id = $1`,
        [refund.payment_id],
      );

      const custUser = await client.query(
        'SELECT user_id FROM customers WHERE id = $1',
        [refund.customer_id],
      );

      await client.query(
        `INSERT INTO transactions (reference_code, order_id, payment_id, user_id, entry_type, category, amount, description)
         VALUES ($1, $2, $3, $4, 'CREDIT', 'REFUND', $5, $6)`,
        [
          `REF-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
          refund.order_id,
          refund.payment_id,
          custUser.rows[0].user_id,
          refund.amount,
          `Refund processed: ${refund.reason}`,
        ],
      );

      return upd.rows[0];
    });
  }
}

@Controller('payments')
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @Post('initiate')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles('CUSTOMER')
  initiate(@Req() req: any, @Body() dto: InitiatePaymentDto) {
    return this.paymentsService.initiateOnlinePayment(req.user.sub, dto);
  }

  @Post('verify/razorpay')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles('CUSTOMER')
  verifyRazorpay(@Req() req: any, @Body() dto: VerifyRazorpayDto) {
    return this.paymentsService.verifyRazorpaySignature(req.user.sub, dto);
  }

  @Post('webhooks/razorpay')
  razorpayWebhook(
    @Req() req: any,
    @Headers('x-razorpay-signature') signature: string,
  ) {
    const rawBody = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    return this.paymentsService.handleRazorpayWebhook(rawBody, signature);
  }

  @Post('webhooks/cashfree')
  cashfreeWebhook(
    @Req() req: any,
    @Headers('x-webhook-timestamp') timestamp: string,
    @Headers('x-webhook-signature') signature: string,
  ) {
    const rawBody = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    return this.paymentsService.handleCashfreeWebhook(rawBody, timestamp, signature);
  }

  @Post('refunds/:refundId/process')
  @UseGuards(AuthGuard('jwt'), RolesGuard)
  @Roles('ADMIN')
  processRefund(@Req() req: any, @Param('refundId') refundId: string) {
    return this.paymentsService.processRefund(req.user.sub, refundId);
  }
}

@Module({
  controllers: [PaymentsController],
  providers: [PaymentsService],
  exports: [PaymentsService],
})
export class PaymentsModule {}
