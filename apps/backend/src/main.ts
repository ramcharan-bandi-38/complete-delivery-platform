import { NestFactory } from '@nestjs/core';
import { ValidationPipe, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import helmet from 'helmet';
import * as compression from 'compression';
import { AppModule } from './app.module';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { RedisIoAdapter } from './modules/realtime/redis-io.adapter';

async function bootstrap() {
  const logger = new Logger('Bootstrap');
  const app = await NestFactory.create(AppModule, {
    logger: ['error', 'warn', 'log'],
  });

  const configService = app.get(ConfigService);
  const port = configService.get<number>('PORT', 4000);
  const instanceId = configService.get<string>('INSTANCE_ID', 'api-local');

  // Security & Performance Middleware
  app.use(helmet());
  app.use(compression());

  const corsOrigins = configService
    .get<string>('CORS_ORIGINS', '*')
    .split(',')
    .map((o) => o.trim());

  app.enableCors({
    origin: corsOrigins.includes('*') ? true : corsOrigins,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  });

  app.setGlobalPrefix('api/v1');

  // Strict DTO Input Validation & Sanitization
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  // Centralized Exception Handling
  app.useGlobalFilters(new AllExceptionsFilter());

  // Redis Pub/Sub Socket.IO Adapter for Horizontal WebSocket Scaling
  const redisIoAdapter = new RedisIoAdapter(app, configService);
  await redisIoAdapter.connectToRedis();
  app.useWebSocketAdapter(redisIoAdapter);

  // Graceful Shutdown Hooks for Zero-Drop Kubernetes/Docker Restarts
  app.enableShutdownHooks();

  await app.listen(port, '0.0.0.0');
  logger.log(`Instance [${instanceId}] listening on port ${port}`);
}

bootstrap();
