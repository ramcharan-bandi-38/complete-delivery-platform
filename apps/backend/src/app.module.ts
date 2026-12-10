import { Module, Global, Controller, Get } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import * as Joi from 'joi';

import { DatabaseService } from './common/database/database.service';
import { RedisService } from './common/redis/redis.service';
import { RabbitMQService } from './common/queue/rabbitmq.service';
import { AuthController } from './modules/auth/auth.controller';
import { AuthService } from './modules/auth/auth.service';
import { JwtStrategy } from './modules/auth/jwt.strategy';
import { StoresModule } from './modules/stores/stores.module';
import { ProductsModule } from './modules/products/products.module';
import { CartModule } from './modules/cart/cart.module';
import { OrdersModule } from './modules/orders/orders.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { LocationsModule } from './modules/locations/locations.module';
import { DeliveryModule } from './modules/delivery/delivery.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { AdminModule } from './modules/admin/admin.module';
import { RealtimeGateway } from './modules/realtime/realtime.gateway';

@Controller('health')
export class HealthController {
  constructor(
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
    private readonly config: ConfigService,
  ) {}

  @Get()
  async check() {
    await this.db.query('SELECT 1');
    const redisPong = await this.redis.client.ping();
    return {
      status: 'UP',
      instance: this.config.get('INSTANCE_ID', 'api-local'),
      postgres: 'OK',
      redis: redisPong,
      timestamp: new Date().toISOString(),
    };
  }
}

@Global()
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validationSchema: Joi.object({
        PORT: Joi.number().default(4000),
        DATABASE_URL: Joi.string().required(),
        REDIS_URL: Joi.string().required(),
        RABBITMQ_URL: Joi.string().required(),
        JWT_ACCESS_SECRET: Joi.string().min(32).required(),
        JWT_REFRESH_SECRET: Joi.string().min(32).required(),
      }),
    }),
    PassportModule.register({ defaultStrategy: 'jwt' }),
    JwtModule.register({}),
    StoresModule,
    ProductsModule,
    CartModule,
    OrdersModule,
    PaymentsModule,
    LocationsModule,
    DeliveryModule,
    NotificationsModule,
    AdminModule,
  ],
  controllers: [AuthController, HealthController],
  providers: [
    DatabaseService,
    RedisService,
    RabbitMQService,
    AuthService,
    JwtStrategy,
    RealtimeGateway,
  ],
  exports: [
    DatabaseService,
    RedisService,
    RabbitMQService,
    JwtModule,
    RealtimeGateway,
  ],
})
export class AppModule {}
