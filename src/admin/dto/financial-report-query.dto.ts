import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, Matches } from 'class-validator';
import { DateRangeQueryDto } from './date-range-query.dto';

/**
 * 'all', or a key from the report's settlementAccounts: a receiving-account id,
 * or a legacy env key (telebirr_1, telebirr_2, cbe…) while a provider has no
 * database accounts.
 */
export type FinancialSettlementAccountKey = string;

export class FinancialReportQueryDto extends DateRangeQueryDto {
  @ApiPropertyOptional({
    default: 'all',
    description:
      "Filter deposits by receiving account: 'all' or a key from settlementAccounts",
  })
  @IsOptional()
  @Matches(/^[A-Za-z0-9_-]{1,64}$/)
  settlementAccount?: FinancialSettlementAccountKey;
}
