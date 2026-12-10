import {
  IsString,
  IsEmail,
  IsOptional,
  IsEnum,
  MinLength,
  MaxLength,
  Matches,
  Length,
} from 'class-validator';

export class RegisterDto {
  @IsEnum(['CUSTOMER', 'DRIVER', 'MERCHANT'])
  role: 'CUSTOMER' | 'DRIVER' | 'MERCHANT';

  @IsString()
  @MinLength(2)
  @MaxLength(150)
  fullName: string;

  @Matches(/^\+[1-9]\d{7,14}$/, {
    message: 'Phone must be in E.164 format (e.g., +919876543210)',
  })
  phone: string;

  @IsOptional()
  @IsEmail()
  email?: string;

  @IsString()
  @MinLength(8)
  @MaxLength(72)
  password: string;

  // Driver-specific registration fields
  @IsOptional()
  @IsString()
  vehicleType?: string;

  @IsOptional()
  @IsString()
  vehicleNumber?: string;

  @IsOptional()
  @IsString()
  licenseNumber?: string;

  @IsOptional()
  @IsString()
  licenseDocUrl?: string;

  @IsOptional()
  @IsString()
  idProofDocUrl?: string;

  // Merchant-specific registration fields
  @IsOptional()
  @IsString()
  businessName?: string;

  @IsOptional()
  @IsString()
  gstOrTaxId?: string;
}

export class LoginDto {
  @IsString()
  identifier: string; // Phone (+91...) or Email

  @IsString()
  @MinLength(8)
  password: string;
}

export class RequestOtpDto {
  @Matches(/^\+[1-9]\d{7,14}$/)
  phone: string;
}

export class VerifyOtpDto {
  @Matches(/^\+[1-9]\d{7,14}$/)
  phone: string;

  @IsString()
  @Length(6, 6)
  otp: string;
}

export class RefreshTokenDto {
  @IsString()
  refreshToken: string;
}
