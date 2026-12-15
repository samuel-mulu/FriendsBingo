import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PaymentProvider } from '@prisma/client';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';

/** Every account change redirects player money, so each needs the PIN. */
class ApprovalPinDto {
  @ApiProperty({ description: 'Deposit manual-approval PIN' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(32)
  approvalPin!: string;
}

export class CreateDepositAccountDto extends ApprovalPinDto {
  @ApiProperty({ enum: PaymentProvider })
  @IsEnum(PaymentProvider)
  provider!: PaymentProvider;

  @ApiPropertyOptional({ example: 'Telebirr 2' })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  label?: string;

  @ApiProperty({ example: '0912345678' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(32)
  accountNumber!: string;

  @ApiProperty({ example: 'Abebe Kebede' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  receiverName!: string;

  @ApiPropertyOptional({
    description: 'TELEBIRR only: last 4 digits on receipts (derived if empty)',
  })
  @IsOptional()
  @Matches(/^\d{4}$/, { message: 'receiverPhoneLast4 must be 4 digits' })
  receiverPhoneLast4?: string;

  @ApiPropertyOptional({
    description: 'CBE: 8 digits, BOA: 5 digits (derived if empty)',
  })
  @IsOptional()
  @Matches(/^\d{5,8}$/, { message: 'accountSuffix must be 5 to 8 digits' })
  accountSuffix?: string;

  @ApiPropertyOptional({
    description:
      'Default true. For a bank, activating replaces its current account.',
  })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class UpdateDepositAccountDto extends ApprovalPinDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(60)
  label?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  receiverName?: string;

  @ApiPropertyOptional({ description: 'Empty string clears it' })
  @IsOptional()
  @Matches(/^(\d{4})?$/, { message: 'receiverPhoneLast4 must be 4 digits' })
  receiverPhoneLast4?: string;

  @ApiPropertyOptional({ description: 'Empty string clears it' })
  @IsOptional()
  @Matches(/^(\d{5,8})?$/, { message: 'accountSuffix must be 5 to 8 digits' })
  accountSuffix?: string;
}

export class SetDepositAccountStatusDto extends ApprovalPinDto {
  @ApiProperty()
  @IsBoolean()
  isActive!: boolean;
}

export class ReorderDepositAccountsDto extends ApprovalPinDto {
  @ApiProperty({ enum: PaymentProvider })
  @IsEnum(PaymentProvider)
  provider!: PaymentProvider;

  @ApiProperty({ type: [String], description: 'All account ids, in order' })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @IsUUID('4', { each: true })
  orderedIds!: string[];
}
