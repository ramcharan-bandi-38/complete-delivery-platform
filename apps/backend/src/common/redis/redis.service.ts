import { Injectable, OnModuleInit, OnModuleDestroy, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  public client: Redis;

  constructor(private readonly configService: ConfigService) {}

  onModuleInit() {
    const redisUrl = this.configService.getOrThrow<string>('REDIS_URL');
    this.client = new Redis(redisUrl, {
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
    });

    this.client.on('error', (err) => {
      this.logger.error('Redis connection error', err.message);
    });
  }

  async onModuleDestroy() {
    await this.client.quit();
  }

  // Driver Live Geo-Index Operations
  async updateDriverGeoLocation(driverId: string, lng: number, lat: number, meta: Record<string, any>) {
    const pipeline = this.client.pipeline();
    pipeline.geoadd('drivers:active:geo', lng, lat, driverId);
    pipeline.set(
      `driver:telemetry:${driverId}`,
      JSON.stringify({ ...meta, lng, lat, updatedAt: Date.now() }),
      'EX',
      120, // Auto-expire stale offline drivers after 2 minutes
    );
    await pipeline.exec();
  }

  async removeDriverFromActiveGeo(driverId: string) {
    await this.client.zrem('drivers:active:geo', driverId);
    await this.client.del(`driver:telemetry:${driverId}`);
  }

  async findNearestDrivers(lng: number, lat: number, radiusKm: number, limit = 15): Promise<Array<{ driverId: string; distanceKm: number }>> {
    const results = (await this.client.call(
      'GEOSEARCH',
      'drivers:active:geo',
      'FROMLONLAT',
      lng.toString(),
      lat.toString(),
      'BYRADIUS',
      radiusKm.toString(),
      'km',
      'ASC',
      'COUNT',
      limit.toString(),
      'WITHDIST',
    )) as Array<[string, string]>;

    return results.map(([driverId, dist]) => ({
      driverId,
      distanceKm: parseFloat(dist),
    }));
  }

  // Sliding Window Rate Limiter
  async checkRateLimit(key: string, limit: number, windowSec: number): Promise<boolean> {
    const current = await this.client.incr(key);
    if (current === 1) {
      await this.client.expire(key, windowSec);
    }
    return current <= limit;
  }
}
