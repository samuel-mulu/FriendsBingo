import { Module } from '@nestjs/common';
import { CommonModule } from '../common/common.module';
import { DepositManualApprovalPinModule } from '../deposit-manual-approval-pin/deposit-manual-approval-pin.module';
import { PrismaModule } from '../prisma/prisma.module';
import { DepositAccountsService } from './deposit-accounts.service';

@Module({
  imports: [PrismaModule, CommonModule, DepositManualApprovalPinModule],
  providers: [DepositAccountsService],
  exports: [DepositAccountsService],
})
export class DepositAccountsModule {}
