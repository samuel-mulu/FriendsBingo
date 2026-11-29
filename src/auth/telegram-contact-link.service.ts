import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { normalizeEthiopianPhone } from '../common/utils/phone.util';
import { TelegramService } from '../telegram/telegram.service';
import { TelegramAuthService } from './telegram-auth.service';

/**
 * Fallback for Telegram clients whose `WebApp.requestContact()` returns no signed
 * response: the contact still arrives in the bot chat, so attach the
 * Telegram-verified phone to the user's open sign-in challenge. The Mini App then
 * completes with `POST /auth/telegram/complete-contact` (no contact payload).
 */
@Injectable()
export class TelegramContactLinkService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(TelegramContactLinkService.name);
  private unsubscribe: (() => void) | null = null;

  constructor(
    private readonly telegramService: TelegramService,
    private readonly telegramAuthService: TelegramAuthService,
  ) {}

  onModuleInit(): void {
    this.unsubscribe = this.telegramService.onContactShared(async (contact) => {
      const phoneNumber = normalizeEthiopianPhone(contact.phoneNumber);
      const recorded = await this.telegramAuthService.recordVerifiedContact(
        contact.telegramId,
        phoneNumber,
      );
      if (recorded > 0) {
        this.logger.log(
          `Recorded shared contact for Telegram user ${contact.telegramId}`,
        );
      }
      return recorded;
    });
  }

  onModuleDestroy(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }
}
