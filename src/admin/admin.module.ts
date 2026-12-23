import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { GameTimingConfigModule } from '../game-timing-config/game-timing-config.module';
import { BingoClaimsModule } from '../bingo-claims/bingo-claims.module';
import { DepositsModule } from '../deposits/deposits.module';
import { GamesModule } from '../games/games.module';
import { GameRulesModule } from '../game-rules/game-rules.module';
import { PrismaModule } from '../prisma/prisma.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { SmsModule } from '../sms/sms.module';
import { SupportModule } from '../support/support.module';
import { TelegramModule } from '../telegram/telegram.module';
import { UsersModule } from '../users/users.module';
import { WithdrawalsModule } from '../withdrawals/withdrawals.module';
import { LeaderboardModule } from '../leaderboard/leaderboard.module';
import { DepositAccountsModule } from '../deposit-accounts/deposit-accounts.module';
import { DepositApprovalConfigModule } from '../deposit-approval-config/deposit-approval-config.module';
import { DepositManualApprovalPinModule } from '../deposit-manual-approval-pin/deposit-manual-approval-pin.module';
import { AppDisplayConfigModule } from '../app-display-config/app-display-config.module';
import { AppSupportConfigModule } from '../app-support-config/app-support-config.module';
import { AppVersionConfigModule } from '../app-version-config/app-version-config.module';
import { NotificationConfigModule } from '../notification-config/notification-config.module';
import { RegistrationCashbackModule } from '../registration-cashback/registration-cashback.module';
import { AdminBroadcastsService } from './admin-broadcasts.service';
import { AdminExpensesService } from './admin-expenses.service';
import { AdminReportsService } from './admin-reports.service';
import { AdminController } from './admin.controller';

@Module({
  imports: [
    AuthModule,
    GameTimingConfigModule,
    AppDisplayConfigModule,
    AppSupportConfigModule,
    AppVersionConfigModule,
    NotificationConfigModule,
    RegistrationCashbackModule,
    BingoClaimsModule,
    DepositsModule,
    WithdrawalsModule,
    GamesModule,
    GameRulesModule,
    LeaderboardModule,
    DepositApprovalConfigModule,
    DepositManualApprovalPinModule,
    DepositAccountsModule,
    UsersModule,
    PrismaModule,
    RealtimeModule,
    SupportModule,
    SmsModule,
    TelegramModule,
  ],
  controllers: [AdminController],
  providers: [
    AdminBroadcastsService,
    AdminExpensesService,
    AdminReportsService,
  ],
  exports: [AdminBroadcastsService],
})
export class AdminModule {}
