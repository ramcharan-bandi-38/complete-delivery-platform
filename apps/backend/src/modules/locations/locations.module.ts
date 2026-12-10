import {
  Module,
  Controller,
  Get,
  Post,
  Body,
  Query,
  UseGuards,
  Req,
  Injectable,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ConfigService } from '@nestjs/config';
import { IsString, IsNumber, IsOptional, IsBoolean, Min, Max } from 'class-validator';
import axios from 'axios';
import { DatabaseService } from '../../common/database/database.service';
import { RedisService } from '../../common/redis/redis.service';
import { Roles, RolesGuard } from '../../common/guards/roles.guard';

export class CreateAddressDto {
  @IsOptional()
  @IsString()
  label?: string;

  @IsString()
  recipientName: string;

  @IsString()
  recipientPhone: string;

  @IsString()
  streetAddress: string;

  @IsOptional()
  @IsString()
  landmark?: string;

  @IsString()
  city: string;

  @IsString()
  state: string;

  @IsString()
  postalCode: string;

  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude: number;

  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude: number;

  @IsOptional()
  @IsBoolean()
  isDefault?: boolean;
}

@Injectable()
export class LocationsService {
  private readonly logger = new Logger(LocationsService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly redis: RedisService,
    private readonly config: ConfigService,
  ) {}

  /**
   * Computes driving route polyline, exact road distance, and live traffic ETA
   * using the current Google Routes API (routes.googleapis.com/directions/v2:computeRoutes).
   * Falls back to Haversine road-factor calculation if external quota is exceeded.
   */
  async computeRouteAndEta(
    originLat: number,
    originLng: number,
    destLat: number,
    destLng: number,
  ): Promise<{
    distanceMeters: number;
    durationSeconds: number;
    encodedPolyline: string | null;
  }> {
    const cacheKey = `route:${originLat.toFixed(4)},${originLng.toFixed(4)}:${destLat.toFixed(4)},${destLng.toFixed(4)}`;
    const cached = await this.redis.client.get(cacheKey);
    if (cached) return JSON.parse(cached);

    const apiKey = this.config.get<string>('GOOGLE_MAPS_SERVER_API_KEY');
    if (apiKey && !apiKey.includes('YourServerRestricted')) {
      try {
        const res = await axios.post(
          'https://routes.googleapis.com/directions/v2:computeRoutes',
          {
            origin: {
              location: { latLng: { latitude: originLat, longitude: originLng } },
            },
            destination: {
              location: { latLng: { latitude: destLat, longitude: destLng } },
            },
            travelMode: 'DRIVE',
            routingPreference: 'TRAFFIC_AWARE',
            computeAlternativeRoutes: false,
            units: 'METRIC',
          },
          {
            headers: {
              'Content-Type': 'application/json',
              'X-Goog-Api-Key': apiKey,
              'X-Goog-FieldMask':
                'routes.duration,routes.distanceMeters,routes.polyline.encodedPolyline',
            },
            timeout: 4000,
          },
        );

        const route = res.data?.routes?.[0];
        if (route) {
          const durationSec = parseInt(String(route.duration || '600s').replace('s', ''), 10);
          const result = {
            distanceMeters: route.distanceMeters || 1000,
            durationSeconds: isNaN(durationSec) ? 600 : durationSec,
            encodedPolyline: route.polyline?.encodedPolyline || null,
          };
          await this.redis.client.set(cacheKey, JSON.stringify(result), 'EX', 45);
          return result;
        }
      } catch (err: any) {
        this.logger.warn(`Google Routes API fallback triggered: ${err.message}`);
      }
    }

    // Deterministic Haversine fallback (1.35x urban road tortuosity factor at ~28 km/h)
    const straightMeters = this.haversineMeters(originLat, originLng, destLat, destLng);
    const roadMeters = Math.round(straightMeters * 1.35);
    const durationSeconds = Math.max(180, Math.round(roadMeters / 7.8));
    return {
      distanceMeters: roadMeters,
      durationSeconds,
      encodedPolyline: null,
    };
  }

  async reverseGeocode(lat: number, lng: number) {
    const apiKey = this.config.get<string>('GOOGLE_MAPS_SERVER_API_KEY');
    if (!apiKey || apiKey.includes('YourServerRestricted')) {
      return {
        formattedAddress: `${lat.toFixed(5)}, ${lng.toFixed(5)}`,
        city: 'Hyderabad',
        state: 'Telangana',
        postalCode: '500081',
      };
    }

    const res = await axios.get('https://maps.googleapis.com/maps/api/geocode/json', {
      params: { latlng: `${lat},${lng}`, key: apiKey },
      timeout: 4000,
    });

    const first = res.data?.results?.[0];
    if (!first) throw new BadRequestException('Unable to resolve address for coordinates');

    const getComponent = (type: string) =>
      first.address_components?.find((c: any) => c.types.includes(type))?.long_name || '';

    return {
      formattedAddress: first.formatted_address,
      city: getComponent('locality') || getComponent('administrative_area_level_2'),
      state: getComponent('administrative_area_level_1'),
      postalCode: getComponent('postal_code'),
    };
  }

  async addCustomerAddress(userId: string, dto: CreateAddressDto) {
    const custRes = await this.db.query('SELECT id FROM customers WHERE user_id = $1', [userId]);
    const customerId = custRes.rows[0]?.id;

    return this.db.withTransaction(async (client) => {
      if (dto.isDefault) {
        await client.query(
          'UPDATE delivery_addresses SET is_default = FALSE WHERE customer_id = $1',
          [customerId],
        );
      }

      const res = await client.query(
        `INSERT INTO delivery_addresses (
           customer_id, label, recipient_name, recipient_phone, street_address,
           landmark, city, state, postal_code, location, is_default
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, ST_SetSRID(ST_MakePoint($10, $11), 4326)::geography, $12)
         RETURNING id, label, recipient_name, recipient_phone, street_address, landmark, city, state, postal_code, is_default,
                   ST_Y(location::geometry) AS latitude, ST_X(location::geometry) AS longitude`,
        [
          customerId,
          dto.label || 'Home',
          dto.recipientName,
          dto.recipientPhone,
          dto.streetAddress,
          dto.landmark || null,
          dto.city,
          dto.state,
          dto.postalCode,
          dto.longitude,
          dto.latitude,
          dto.isDefault ?? false,
        ],
      );
      return res.rows[0];
    });
  }

  async getCustomerAddresses(userId: string) {
    const res = await this.db.query(
      `SELECT da.id, da.label, da.recipient_name, da.recipient_phone, da.street_address,
              da.landmark, da.city, da.state, da.postal_code, da.is_default,
              ST_Y(da.location::geometry) AS latitude, ST_X(da.location::geometry) AS longitude
       FROM delivery_addresses da
       JOIN customers c ON c.id = da.customer_id
       WHERE c.user_id = $1
       ORDER BY da.is_default DESC, da.created_at DESC`,
      [userId],
    );
    return res.rows;
  }

  private haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
    const R = 6371000;
    const toRad = (deg: number) => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }
}

@Controller('locations')
@UseGuards(AuthGuard('jwt'), RolesGuard)
export class LocationsController {
  constructor(private readonly locationsService: LocationsService) {}

  @Get('route')
  getRoute(
    @Query('originLat') originLat: number,
    @Query('originLng') originLng: number,
    @Query('destLat') destLat: number,
    @Query('destLng') destLng: number,
  ) {
    return this.locationsService.computeRouteAndEta(
      Number(originLat),
      Number(originLng),
      Number(destLat),
      Number(destLng),
    );
  }

  @Get('reverse-geocode')
  reverseGeocode(@Query('lat') lat: number, @Query('lng') lng: number) {
    return this.locationsService.reverseGeocode(Number(lat), Number(lng));
  }

  @Get('addresses')
  @Roles('CUSTOMER')
  listAddresses(@Req() req: any) {
    return this.locationsService.getCustomerAddresses(req.user.sub);
  }

  @Post('addresses')
  @Roles('CUSTOMER')
  createAddress(@Req() req: any, @Body() dto: CreateAddressDto) {
    return this.locationsService.addCustomerAddress(req.user.sub, dto);
  }
}

@Module({
  controllers: [LocationsController],
  providers: [LocationsService],
  exports: [LocationsService],
})
export class LocationsModule {}
