import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { DeviceMetaDto } from './device-meta.dto';

export class TelegramAuthPayloadDto {
  @ApiProperty({ example: 123456789 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  id!: number;

  @ApiPropertyOptional({ example: 'Abebe' })
  @IsString()
  @IsOptional()
  @MaxLength(120)
  first_name?: string;

  @ApiPropertyOptional({ example: 'Kebede' })
  @IsString()
  @IsOptional()
  @MaxLength(120)
  last_name?: string;

  @ApiPropertyOptional({ example: 'abebe' })
  @IsString()
  @IsOptional()
  @MaxLength(120)
  username?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  @MaxLength(512)
  photo_url?: string;

  @ApiProperty({ example: 1710000000 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  auth_date!: number;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  hash!: string;
}

export class TelegramStartDto extends DeviceMetaDto {
  @ApiPropertyOptional({ type: TelegramAuthPayloadDto })
  @ValidateNested()
  @Type(() => TelegramAuthPayloadDto)
  @IsOptional()
  telegram?: TelegramAuthPayloadDto;

  @ApiPropertyOptional({ description: 'Raw Telegram Mini App initData string' })
  @IsString()
  @IsOptional()
  initData?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  @MaxLength(128)
  deviceId?: string;
}

export class TelegramRequestOtpDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  ticket!: string;

  @ApiProperty({ example: '0912345678' })
  @IsString()
  @IsNotEmpty()
  phoneNumber!: string;
}

export class TelegramCompleteDto extends DeviceMetaDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  ticket!: string;

  @ApiProperty({ example: '0912345678' })
  @IsString()
  @IsNotEmpty()
  phoneNumber!: string;

  @ApiProperty({ example: '483920' })
  @IsString()
  @IsNotEmpty()
  otp!: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  @MaxLength(128)
  deviceId?: string;
}

/**
 * Mini App: finish Telegram sign-up by sharing the account's own phone number.
 * `contactResponse` is the raw signed `response` of `Telegram.WebApp.requestContact()`;
 * without it the server uses the contact the bot received in the chat (if any yet).
 */
export class TelegramCompleteContactDto extends DeviceMetaDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  ticket!: string;

  @ApiPropertyOptional({
    description: 'Signed response of WebApp.requestContact()',
  })
  @IsString()
  @IsOptional()
  @MaxLength(4096)
  contactResponse?: string;

  @ApiPropertyOptional({
    example: 'securePass1',
    minLength: 6,
    maxLength: 72,
    description:
      'Password to set when creating a new account or linking a password-less account.',
  })
  @IsString()
  @IsOptional()
  @MinLength(6)
  @MaxLength(72)
  password?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  @MaxLength(128)
  deviceId?: string;
}

export class TelegramLinkDto {
  @ApiProperty({ type: TelegramAuthPayloadDto })
  @ValidateNested()
  @Type(() => TelegramAuthPayloadDto)
  telegram!: TelegramAuthPayloadDto;
}
