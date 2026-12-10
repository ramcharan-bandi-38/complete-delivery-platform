import {
  Injectable,
  UnauthorizedException,
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as argon2 from 'argon2';
import * as crypto from 'crypto';
import { DatabaseService } from '../../common/database/database.service';
import { RedisService } from '../../common/redis/redis.service';
import { RegisterDto, LoginDto, VerifyOtpDto } from './dto/auth.dto';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
  ) {}

  async register(dto: RegisterDto) {
    const existing = await this.db.query(
      'SELECT id FROM users WHERE phone = $1 OR ($2::text IS NOT NULL AND email = $2)',
      [dto.phone, dto.email || null],
    );
    if (existing.rows.length > 0) {
      throw new ConflictException('Phone number or email is already registered');
    }

    const passwordHash = await argon2.hash(dto.password, {
      type: argon2.argon2id,
      memoryCost: 65536,
      timeCost: 3,
      parallelism: 4,
    });

    const user = await this.db.withTransaction(async (client) => {
      const userRes = await client.query(
        `INSERT INTO users (role, email, phone, password_hash, status)
         VALUES ($1, $2, $3, $4, 'ACTIVE')
         RETURNING id, role, email, phone, status, is_phone_verified`,
        [dto.role, dto.email || null, dto.phone, passwordHash],
      );
      const createdUser = userRes.rows[0];

      if (dto.role === 'CUSTOMER') {
        const custRes = await client.query(
          `INSERT INTO customers (user_id, full_name) VALUES ($1, $2) RETURNING id`,
          [createdUser.id, dto.fullName],
        );
        await client.query(`INSERT INTO shopping_carts (customer_id) VALUES ($1)`, [
          custRes.rows[0].id,
        ]);
      } else if (dto.role === 'DRIVER') {
        if (!dto.vehicleType || !dto.vehicleNumber || !dto.licenseNumber) {
          throw new BadRequestException(
            'Vehicle type, vehicle number, and license number are required for drivers',
          );
        }
        await client.query(
          `INSERT INTO drivers (user_id, full_name, vehicle_type, vehicle_number, license_number, license_doc_url, id_proof_doc_url)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            createdUser.id,
            dto.fullName,
            dto.vehicleType,
            dto.vehicleNumber,
            dto.licenseNumber,
            dto.licenseDocUrl || 'pending_upload',
            dto.idProofDocUrl || 'pending_upload',
          ],
        );
      } else if (dto.role === 'MERCHANT') {
        await client.query(
          `INSERT INTO merchants (user_id, business_name, gst_or_tax_id)
           VALUES ($1, $2, $3)`,
          [createdUser.id, dto.businessName || dto.fullName, dto.gstOrTaxId || null],
        );
      }

      return createdUser;
    });

    await this.sendOtp(dto.phone);
    const tokens = await this.issueTokenPair(user.id, user.role, user.status);

    return {
      user,
      ...tokens,
      message: 'Registration successful. Verification OTP dispatched.',
    };
  }

  async login(dto: LoginDto) {
    const res = await this.db.query(
      `SELECT id, role, email, phone, password_hash, status, is_phone_verified
       FROM users WHERE phone = $1 OR email = $1 LIMIT 1`,
      [dto.identifier.trim()],
    );

    const user = res.rows[0];
    if (!user) {
      throw new UnauthorizedException('Invalid credentials');
    }

    if (user.status === 'SUSPENDED' || user.status === 'BANNED') {
      throw new UnauthorizedException('Account has been suspended. Contact support.');
    }

    const isValid = await argon2.verify(user.password_hash, dto.password);
    if (!isValid) {
      throw new UnauthorizedException('Invalid credentials');
    }

    await this.db.query('UPDATE users SET last_login_at = NOW() WHERE id = $1', [user.id]);
    const tokens = await this.issueTokenPair(user.id, user.role, user.status);

    delete user.password_hash;
    return { user, ...tokens };
  }

  async sendOtp(phone: string) {
    const allowed = await this.redis.checkRateLimit(`otp:limit:${phone}`, 3, 600);
    if (!allowed) {
      throw new BadRequestException('Too many OTP requests. Please wait 10 minutes.');
    }

    const otp = crypto.randomInt(100000, 999999).toString();
    const otpHash = crypto.createHash('sha256').update(otp).digest('hex');

    await this.redis.client.set(`otp:code:${phone}`, otpHash, 'EX', 300);

    if (this.configService.get('NODE_ENV') !== 'production') {
      this.logger.log(`[DEV SMS GATEWAY] OTP for ${phone}: ${otp}`);
    }

    return { sent: true, expiresInSeconds: 300 };
  }

  async verifyOtp(dto: VerifyOtpDto) {
    const storedHash = await this.redis.client.get(`otp:code:${dto.phone}`);
    if (!storedHash) {
      throw new BadRequestException('OTP expired or not requested');
    }

    const providedHash = crypto.createHash('sha256').update(dto.otp).digest('hex');
    if (storedHash !== providedHash) {
      throw new BadRequestException('Invalid OTP code');
    }

    await this.redis.client.del(`otp:code:${dto.phone}`);
    await this.db.query(
      'UPDATE users SET is_phone_verified = TRUE, updated_at = NOW() WHERE phone = $1',
      [dto.phone],
    );

    return { verified: true };
  }

  async refreshTokens(refreshToken: string) {
    try {
      const payload = await this.jwtService.verifyAsync(refreshToken, {
        secret: this.configService.getOrThrow<string>('JWT_REFRESH_SECRET'),
      });

      const res = await this.db.query(
        'SELECT id, role, status, refresh_token_hash FROM users WHERE id = $1',
        [payload.sub],
      );
      const user = res.rows[0];
      if (!user || !user.refresh_token_hash) {
        throw new UnauthorizedException('Invalid refresh session');
      }

      const tokenValid = await argon2.verify(user.refresh_token_hash, refreshToken);
      if (!tokenValid) {
        await this.db.query('UPDATE users SET refresh_token_hash = NULL WHERE id = $1', [user.id]);
        throw new UnauthorizedException('Refresh token reuse detected');
      }

      return this.issueTokenPair(user.id, user.role, user.status);
    } catch {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }
  }

  async logout(userId: string) {
    await this.db.query('UPDATE users SET refresh_token_hash = NULL WHERE id = $1', [userId]);
    return { loggedOut: true };
  }

  private async issueTokenPair(userId: string, role: string, status: string) {
    const payload = { sub: userId, role, status };

    const [accessToken, refreshToken] = await Promise.all([
      this.jwtService.signAsync(payload, {
        secret: this.configService.getOrThrow<string>('JWT_ACCESS_SECRET'),
        expiresIn: this.configService.get<string>('JWT_ACCESS_EXPIRES_IN', '15m'),
      }),
      this.jwtService.signAsync(payload, {
        secret: this.configService.getOrThrow<string>('JWT_REFRESH_SECRET'),
        expiresIn: this.configService.get<string>('JWT_REFRESH_EXPIRES_IN', '30d'),
      }),
    ]);

    const refreshTokenHash = await argon2.hash(refreshToken);
    await this.db.query('UPDATE users SET refresh_token_hash = $1 WHERE id = $2', [
      refreshTokenHash,
      userId,
    ]);

    return { accessToken, refreshToken };
  }
}
