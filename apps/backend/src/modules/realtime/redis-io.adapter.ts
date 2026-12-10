import { IoAdapter } from '@nestjs/platform-socket.io';
import { INestApplicationContext, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ServerOptions } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import Redis from 'ioredis';

export class RedisIoAdapter extends IoAdapter {
  private readonly logger = new Logger(RedisIoAdapter.name);
  private adapterConstructor: ReturnType<typeof createAdapter>;

  constructor(
    app: INestApplicationContext,
    private readonly configService: ConfigService,
  ) {
    super(app);
  }

  async connectToRedis(): Promise<void> {
    const redisUrl = this.configService.getOrThrow<string>('REDIS_URL');
    const pubClient = new Redis(redisUrl);
    const subClient = pubClient.duplicate();

    pubClient.on('error', (err) => this.logger.error('Socket.IO Redis Pub error', err.message));
    subClient.on('error', (err) => this.logger.error('Socket.IO Redis Sub error', err.message));

    this.adapterConstructor = createAdapter(pubClient, subClient);
    this.logger.log('Socket.IO Redis Pub/Sub adapter initialized for horizontal scaling');
  }

  createIOServer(port: number, options?: ServerOptions): any {
    const corsOrigins = this.configService
      .get<string>('CORS_ORIGINS', '*')
      .split(',')
      .map((o) => o.trim());

    const server = super.createIOServer(port, {
      ...options,
      cors: {
        origin: corsOrigins.includes('*') ? true : corsOrigins,
        credentials: true,
      },
      pingTimeout: 20000,
      pingInterval: 10000,
    });

    server.adapter(this.adapterConstructor);
    return server;
  }
}
