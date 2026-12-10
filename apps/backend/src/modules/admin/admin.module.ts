import {
  Module,
  Controller,
  Get,
  Post,
  Patch,
  Body,
  Param,
  Query,
  UseGuards,
  Req,
  Injectable,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ConfigService } from '@nestjs/config';
import { IsString, IsEnum, IsOptional, IsInt, Min, Max, IsUUID, IsNumber } from 'class-validator';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import * as crypto from 'crypto';
import { DatabaseService } from '../../common/database/database.service';
import { RedisService } from '../../common/redis/redis.service';
import { Roles, RolesGuard } from '../../common/guards/roles.guard';

export class VerifyKycDto {
  @IsEnum(['APPROVED', 'REJECTED'])
  status: 'APPROVED' | 'REJECTED';
}

export class UpdateAccountStatusDto {
  @IsEnum(['ACTIVE', 'SUSPENDED', 'BANNED'])
  status: 'ACTIVE' | 'SUSPENDED' | 'BANNED';
}

export class UpdateCommissionDto {
  @IsNumber()
  @Min(0)
  @Max(50)
  commissionRate: number;
}

export class CreateReviewDto {
  @IsUUID()
  orderId: string;

  @IsInt()
  @Min(1)
  @Max(5)
  storeRating: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(5)
  driverRating?: number;

  @IsOptional()
  @IsString()
  comment?: string;
}

export class CreateTicketDto {
  @IsOptional()
  @IsUUID()
  orderId?: string;

  @IsString()
  subject: string;

  @IsString()
  description: string;
}

export class ResolveTicketDto {
  @IsEnum(['IN_PROGRESS', 'RESOLVED', 'CLOSED'])
  status: 'IN_PROGRESS' | 'RESOLVED' | 'CLOSED';

  @IsString()
  resolutionNotes: string;
}

@Injectable()
export class AdminAndPlatformService {
  private s3Client: S3Client | null = null;

  constructor(
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
    private readonly config: ConfigService,
  ) {
    const endpoint = this.config.get<string>('S3_ENDPOINT');
    const accessKeyId = this.config.get<string>('S3_ACCESS_KEY_ID');
    const secretAccessKey = this.config.get<string>('S3_SECRET_ACCESS_KEY');

    if (endpoint && accessKeyId && secretAccessKey && !accessKeyId.includes('your_r2')) {
      this.s3Client = new S3Client({
        region: this.config.get<string>('S3_REGION', 'auto'),
        endpoint,
        credentials: { accessKeyId, secretAccessKey },
      });
    }
  }

  async getPlatformAnalytics() {
    const [users, orders, revenue, activeDrivers] = await Promise.all([
      this.db.query(`SELECT role, COUNT(*)::int AS count FROM users GROUP BY role`),
      this.db.query(
        `SELECT status, COUNT(*)::int AS count FROM orders GROUP BY status`,
      ),
      this.db.query(
        `SELECT
           COALESCE(SUM(total_amount) FILTER (WHERE status = 'DELIVERED'), 0)::numeric(12,2) AS gross_merchandise_value,
           COALESCE(SUM(platform_commission) FILTER (WHERE status = 'DELIVERED'), 0)::numeric(12,2) AS net_commission_revenue,
           COUNT(*) FILTER (WHERE created_at >= CURRENT_DATE)::int AS orders_today
         FROM orders`,
      ),
      this.redis.client.zcard('drivers:active:geo'),
    ]);

    return {
      usersByRole: users.rows,
      ordersByStatus: orders.rows,
      financials: revenue.rows[0],
      liveOnlineDriversCount: activeDrivers,
      serverTimestamp: new Date().toISOString(),
    };
  }

  async listUsers(role?: string) {
    const params: any[] = [];
    let where = '';
    if (role) {
      params.push(role);
      where = 'WHERE u.role = $1';
    }

    const res = await this.db.query(
      `SELECT u.id, u.role, u.email, u.phone, u.status, u.is_phone_verified, u.created_at,
              c.full_name AS customer_name,
              d.id AS driver_id, d.full_name AS driver_name, d.verification_status AS driver_kyc, d.vehicle_number,
              m.id AS merchant_id, m.business_name, m.verification_status AS merchant_kyc, m.commission_rate
       FROM users u
       LEFT JOIN customers c ON c.user_id = u.id
       LEFT JOIN drivers d ON d.user_id = u.id
       LEFT JOIN merchants m ON m.user_id = u.id
       ${where}
       ORDER BY u.created_at DESC
       LIMIT 200`,
      params,
    );
    return res.rows;
  }

  async setUserAccountStatus(targetUserId: string, status: 'ACTIVE' | 'SUSPENDED' | 'BANNED') {
    const res = await this.db.query(
      `UPDATE users SET status = $1, refresh_token_hash = NULL, updated_at = NOW()
       WHERE id = $2 RETURNING id, role, phone, status`,
      [status, targetUserId],
    );
    if (!res.rows[0]) throw new NotFoundException('User not found');
    return res.rows[0];
  }

  async verifyDriverKyc(driverId: string, status: 'APPROVED' | 'REJECTED') {
    const res = await this.db.query(
      `UPDATE drivers SET verification_status = $1, updated_at = NOW()
       WHERE id = $2 RETURNING id, full_name, verification_status`,
      [status, driverId],
    );
    if (!res.rows[0]) throw new NotFoundException('Driver not found');
    return res.rows[0];
  }

  async verifyMerchantKyc(merchantId: string, status: 'APPROVED' | 'REJECTED') {
    const res = await this.db.query(
      `UPDATE merchants SET verification_status = $1, updated_at = NOW()
       WHERE id = $2 RETURNING id, business_name, verification_status`,
      [status, merchantId],
    );
    if (!res.rows[0]) throw new NotFoundException('Merchant not found');
    return res.rows[0];
  }

  async updateMerchantCommission(merchantId: string, commissionRate: number) {
    const res = await this.db.query(
      `UPDATE merchants SET commission_rate = $1, updated_at = NOW()
       WHERE id = $2 RETURNING id, business_name, commission_rate`,
      [commissionRate, merchantId],
    );
    if (!res.rows[0]) throw new NotFoundException('Merchant not found');
    return res.rows[0];
  }

  async listRefunds() {
    const res = await this.db.query(
      `SELECT r.*, o.order_number, p.gateway
       FROM refunds r
       JOIN orders o ON o.id = r.order_id
       JOIN payments p ON p.id = r.payment_id
       ORDER BY r.created_at DESC
       LIMIT 100`,
    );
    return res.rows;
  }

  async submitReview(userId: string, dto: CreateReviewDto) {
    return this.db.withTransaction(async (client) => {
      const ordRes = await client.query(
        `SELECT o.id, o.customer_id, o.store_id, o.driver_id, o.status
         FROM orders o
         JOIN customers c ON c.id = o.customer_id
         WHERE o.id = $1 AND c.user_id = $2`,
        [dto.orderId, userId],
      );
      const order = ordRes.rows[0];
      if (!order) throw new NotFoundException('Order not found');
      if (order.status !== 'DELIVERED') {
        throw new BadRequestException('Only delivered orders can be reviewed');
      }

      const revRes = await client.query(
        `INSERT INTO reviews (order_id, customer_id, store_id, driver_id, store_rating, driver_rating, comment)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *`,
        [
          order.id,
          order.customer_id,
          order.store_id,
          order.driver_id,
          dto.storeRating,
          dto.driverRating ?? null,
          dto.comment || null,
        ],
      );

      // Update Store rolling rating
      await client.query(
        `UPDATE stores SET
           rating_avg = (SELECT ROUND(AVG(store_rating)::numeric, 2) FROM reviews WHERE store_id = $1),
           total_reviews = (SELECT COUNT(*)::int FROM reviews WHERE store_id = $1)
         WHERE id = $1`,
        [order.store_id],
      );

      if (order.driver_id && dto.driverRating) {
        await client.query(
          `UPDATE drivers SET
             rating_avg = (SELECT ROUND(AVG(driver_rating)::numeric, 2) FROM reviews WHERE driver_id = $1 AND driver_rating IS NOT NULL)
           WHERE id = $1`,
          [order.driver_id],
        );
      }

      return revRes.rows[0];
    });
  }

  async createSupportTicket(userId: string, dto: CreateTicketDto) {
    const ticketNumber = `TKT-${Date.now().toString(36).toUpperCase()}`;
    const res = await this.db.query(
      `INSERT INTO support_tickets (ticket_number, user_id, order_id, subject, description)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [ticketNumber, userId, dto.orderId || null, dto.subject, dto.description],
    );
    return res.rows[0];
  }

  async listSupportTickets(userId: string, role: string) {
    if (role === 'ADMIN') {
      const res = await this.db.query(
        `SELECT t.*, u.phone, u.role AS user_role
         FROM support_tickets t
         JOIN users u ON u.id = t.user_id
         ORDER BY t.created_at DESC LIMIT 100`,
      );
      return res.rows;
    }

    const res = await this.db.query(
      'SELECT * FROM support_tickets WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50',
      [userId],
    );
    return res.rows;
  }

  async resolveTicket(adminUserId: string, ticketId: string, dto: ResolveTicketDto) {
    const res = await this.db.query(
      `UPDATE support_tickets SET
         status = $1,
         resolution_notes = $2,
         assigned_admin_id = $3,
         updated_at = NOW()
       WHERE id = $4
       RETURNING *`,
      [dto.status, dto.resolutionNotes, adminUserId, ticketId],
    );
    if (!res.rows[0]) throw new NotFoundException('Ticket not found');
    return res.rows[0];
  }

  async generatePresignedUploadUrl(folder: string, contentType: string) {
    const allowedTypes = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
    if (!allowedTypes.includes(contentType)) {
      throw new BadRequestException('Unsupported file MIME type');
    }

    const ext = contentType.split('/')[1];
    const key = `${folder}/${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${ext}`;
    const cdnUrl = `${this.config.get('CDN_PUBLIC_URL', 'https://cdn.deliveryplatform.com')}/${key}`;

    if (!this.s3Client) {
      return {
        uploadUrl: `http://localhost:4000/mock-upload/${key}`,
        publicUrl: cdnUrl,
        key,
      };
    }

    const command = new PutObjectCommand({
      Bucket: this.config.getOrThrow<string>('S3_BUCKET'),
      Key: key,
      ContentType: contentType,
    });
    const uploadUrl = await getSignedUrl(this.s3Client, command, { expiresIn: 300 });
    return { uploadUrl, publicUrl: cdnUrl, key };
  }
}

@Controller()
@UseGuards(AuthGuard('jwt'), RolesGuard)
export class AdminAndPlatformController {
  constructor(private readonly service: AdminAndPlatformService) {}

  @Get('admin/analytics')
  @Roles('ADMIN')
  analytics() {
    return this.service.getPlatformAnalytics();
  }

  @Get('admin/users')
  @Roles('ADMIN')
  users(@Query('role') role?: string) {
    return this.service.listUsers(role);
  }

  @Patch('admin/users/:userId/status')
  @Roles('ADMIN')
  userStatus(@Param('userId') userId: string, @Body() dto: UpdateAccountStatusDto) {
    return this.service.setUserAccountStatus(userId, dto.status);
  }

  @Patch('admin/drivers/:driverId/verify')
  @Roles('ADMIN')
  verifyDriver(@Param('driverId') driverId: string, @Body() dto: VerifyKycDto) {
    return this.service.verifyDriverKyc(driverId, dto.status);
  }

  @Patch('admin/merchants/:merchantId/verify')
  @Roles('ADMIN')
  verifyMerchant(@Param('merchantId') merchantId: string, @Body() dto: VerifyKycDto) {
    return this.service.verifyMerchantKyc(merchantId, dto.status);
  }

  @Patch('admin/merchants/:merchantId/commission')
  @Roles('ADMIN')
  updateCommission(@Param('merchantId') merchantId: string, @Body() dto: UpdateCommissionDto) {
    return this.service.updateMerchantCommission(merchantId, dto.commissionRate);
  }

  @Get('admin/refunds')
  @Roles('ADMIN')
  refunds() {
    return this.service.listRefunds();
  }

  @Post('reviews')
  @Roles('CUSTOMER')
  createReview(@Req() req: any, @Body() dto: CreateReviewDto) {
    return this.service.submitReview(req.user.sub, dto);
  }

  @Post('support/tickets')
  createTicket(@Req() req: any, @Body() dto: CreateTicketDto) {
    return this.service.createSupportTicket(req.user.sub, dto);
  }

  @Get('support/tickets')
  listTickets(@Req() req: any) {
    return this.service.listSupportTickets(req.user.sub, req.user.role);
  }

  @Patch('admin/support/tickets/:id')
  @Roles('ADMIN')
  resolveTicket(
    @Req() req: any,
    @Param('id') id: string,
    @Body() dto: ResolveTicketDto,
  ) {
    return this.service.resolveTicket(req.user.sub, id, dto);
  }

  @Get('storage/presigned-url')
  presignedUrl(
    @Query('folder') folder = 'uploads',
    @Query('contentType') contentType = 'image/jpeg',
  ) {
    return this.service.generatePresignedUploadUrl(folder, contentType);
  }
}

@Module({
  controllers: [AdminAndPlatformController],
  providers: [AdminAndPlatformService],
  exports: [AdminAndPlatformService],
})
export class AdminModule {}
