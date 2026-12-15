import { Module } from '@nestjs/common';
import { DepositAccountsModule } from '../deposit-accounts/deposit-accounts.module';
import { VerifyEtClient } from './verify-et.client';
import { VerifyEtService } from './verify-et.service';

@Module({
  imports: [DepositAccountsModule],
  providers: [VerifyEtClient, VerifyEtService],
  exports: [VerifyEtService],
})
export class VerifyEtModule {}
