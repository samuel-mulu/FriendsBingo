import { Module } from '@nestjs/common';
import { VerifyEtModule } from '../verify-et/verify-et.module';
import { ChekiClient } from './cheki.client';
import { ChekiDepositVerifier } from './cheki-deposit-verifier';
import { DepositVerifierService } from './deposit-verifier.service';

@Module({
  imports: [VerifyEtModule],
  providers: [ChekiClient, ChekiDepositVerifier, DepositVerifierService],
  exports: [ChekiClient, DepositVerifierService],
})
export class ChekiModule {}
