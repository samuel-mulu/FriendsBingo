import { Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { UserStatus } from '@prisma/client';
import { GrammyError } from 'grammy';
import { PrismaService } from '../prisma/prisma.service';
import type { AppPushNotificationPayload } from '../notifications/types/push-category.type';
import { mapWithConcurrency } from '../notifications/utils/map-with-concurrency';
import { TelegramAccountService } from './telegram-account.service';
import { mapPushRouteToMiniappPath } from './telegram-deeplink.util';
import { escapeTelegramHtml } from './telegram-formatting.util';
import { TelegramService } from './telegram.service';

/** Telegram allows ~30 messages/second per bot; stay comfortably below it. */
const SEND_CONCURRENCY = 15;
const MAX_RETRY_AFTER_SECONDS = 30;
const DEFAULT_BROADCAST_BATCH_SIZE = 500;
const UNBLOCK_CLEAR_COOLDOWN_MS = 60_000;
const OPEN_BUTTON_LABEL_AM = '🎮 ፍሬንድስ ቢንጎን ክፈት';
const OPEN_BUTTON_LABEL_EN = '🎮 Open Friends Bingo';

export type TelegramNotifyPayload = Pick<
  AppPushNotificationPayload,
  'category' | 'title' | 'body' | 'route'
>;

export interface TelegramNotifyOptions {
  buttonLabel?: string;
}

export interface TelegramBroadcastOptions extends TelegramNotifyOptions {
  batchSize?: number;
}

export interface TelegramNotifySummary {
  targeted: number;
  sent: number;
  blocked: number;
  failed: number;
  /** User ids whose Telegram message was delivered. */
  deliveredUserIds: string[];
}

const EMPTY_SUMMARY: TelegramNotifySummary = {
  targeted: 0,
  sent: 0,
  blocked: 0,
  failed: 0,
  deliveredUserIds: [],
};

type SendOutcome = 'sent' | 'blocked' | 'failed';
type TelegramRecipient = { id: string; telegramId: string | null };

/**
 * Delivers app notifications and broadcasts to players through the Telegram bot,
 * with a `web_app` button that opens the matching Mini App screen already signed in.
 * Players who blocked the bot are flagged and skipped until they come back.
 */
@Injectable()
export class TelegramNotifierService implements OnModuleInit {
  private readonly logger = new Logger(TelegramNotifierService.name);
  private readonly recentUnblockedAt = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly telegramService: TelegramService,
    @Optional() private readonly telegramAccountService?: TelegramAccountService,
  ) {}

  onModuleInit(): void {
    // A player who messages the bot again has unblocked it: resume notifications.
    this.telegramService.onUserInteraction((telegramId) =>
      this.clearBlockedFlag(telegramId),
    );
  }

  async notifyUsers(
    userIds: string[],
    payload: TelegramNotifyPayload,
    options?: TelegramNotifyOptions,
  ): Promise<TelegramNotifySummary> {
    const uniqueUserIds = [...new Set(userIds.filter(Boolean))];
    if (uniqueUserIds.length === 0 || !this.telegramService.canSendMessages()) {
      return { ...EMPTY_SUMMARY, deliveredUserIds: [] };
    }

    const recipients = await this.prisma.user.findMany({
      where: {
        id: { in: uniqueUserIds },
        status: UserStatus.ACTIVE,
        telegramId: { not: null },
        telegramNotificationsBlockedAt: null,
      },
      select: { id: true, telegramId: true },
    });
    if (recipients.length === 0) {
      return { ...EMPTY_SUMMARY, deliveredUserIds: [] };
    }

    const summary = await this.deliverToRecipients(
      recipients,
      payload,
      options,
    );
    this.logger.log(
      `Telegram notify category=${payload.category} targeted=${summary.targeted} sent=${summary.sent} blocked=${summary.blocked} failed=${summary.failed}`,
    );
    return summary;
  }

  /**
   * Streams a broadcast across all active, unblocked Telegram-linked users in
   * cursor-paginated batches so large user tables stay memory-bounded.
   */
  async notifyAllActiveUsers(
    payload: TelegramNotifyPayload,
    options?: TelegramBroadcastOptions,
  ): Promise<TelegramNotifySummary> {
    if (!this.telegramService.canSendMessages()) {
      return { ...EMPTY_SUMMARY, deliveredUserIds: [] };
    }

    const batchSize = Math.max(
      1,
      options?.batchSize ?? DEFAULT_BROADCAST_BATCH_SIZE,
    );
    const totalSummary: TelegramNotifySummary = {
      targeted: 0,
      sent: 0,
      blocked: 0,
      failed: 0,
      deliveredUserIds: [],
    };

    let cursorId: string | undefined;
    while (true) {
      const batch = await this.prisma.user.findMany({
        where: {
          status: UserStatus.ACTIVE,
          telegramId: { not: null },
          telegramNotificationsBlockedAt: null,
        },
        select: { id: true, telegramId: true },
        orderBy: { id: 'asc' },
        take: batchSize,
        ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
      });

      if (batch.length === 0) break;

      const batchSummary = await this.deliverToRecipients(
        batch,
        payload,
        options,
      );
      totalSummary.targeted += batchSummary.targeted;
      totalSummary.sent += batchSummary.sent;
      totalSummary.blocked += batchSummary.blocked;
      totalSummary.failed += batchSummary.failed;
      totalSummary.deliveredUserIds.push(...batchSummary.deliveredUserIds);

      if (batch.length < batchSize) break;
      cursorId = batch[batch.length - 1].id;
    }

    this.logger.log(
      `Telegram broadcast category=${payload.category} targeted=${totalSummary.targeted} sent=${totalSummary.sent} blocked=${totalSummary.blocked} failed=${totalSummary.failed}`,
    );
    return totalSummary;
  }

  /** Called when a player interacts with the bot again (sending a message implies they unblocked it). */
  async clearBlockedFlag(telegramId: string): Promise<void> {
    const now = Date.now();
    const lastClearedAt = this.recentUnblockedAt.get(telegramId);
    if (lastClearedAt && now - lastClearedAt < UNBLOCK_CLEAR_COOLDOWN_MS) {
      return;
    }
    if (this.recentUnblockedAt.size >= 10_000) {
      this.recentUnblockedAt.clear();
    }
    this.recentUnblockedAt.set(telegramId, now);

    try {
      await this.prisma.user.updateMany({
        where: { telegramId, telegramNotificationsBlockedAt: { not: null } },
        data: { telegramNotificationsBlockedAt: null },
      });
    } catch (error) {
      this.recentUnblockedAt.delete(telegramId);
      this.logger.warn(
        `Failed to clear Telegram blocked flag: ${(error as Error).message}`,
      );
    }
  }

  private async deliverToRecipients(
    recipients: TelegramRecipient[],
    payload: TelegramNotifyPayload,
    options?: TelegramNotifyOptions,
  ): Promise<TelegramNotifySummary> {
    const text = this.renderText(payload);
    const url = this.telegramService.buildMiniappUrl(
      mapPushRouteToMiniappPath(payload.route),
    );
    const explicitButtonLabel = options?.buttonLabel?.trim();
    const langMap =
      !explicitButtonLabel && this.telegramAccountService
        ? await this.telegramAccountService.getBotLanguageMap(
            recipients
              .map((r) => r.telegramId)
              .filter((id): id is string => Boolean(id)),
          )
        : undefined;

    const outcomes = await mapWithConcurrency(
      recipients,
      SEND_CONCURRENCY,
      async (recipient) => {
        const chatId = recipient.telegramId as string;
        const recipientLabel =
          explicitButtonLabel ||
          (langMap?.get(chatId) === 'en'
            ? OPEN_BUTTON_LABEL_EN
            : OPEN_BUTTON_LABEL_AM);
        return {
          userId: recipient.id,
          outcome: await this.sendWithRetry(
            recipient.id,
            chatId,
            text,
            url,
            recipientLabel,
          ),
        };
      },
    );

    const summary: TelegramNotifySummary = {
      targeted: recipients.length,
      sent: 0,
      blocked: 0,
      failed: 0,
      deliveredUserIds: [],
    };
    for (const result of outcomes) {
      if (!result.ok) {
        summary.failed += 1;
        continue;
      }
      const { userId, outcome } = result.value;
      summary[outcome] += 1;
      if (outcome === 'sent') summary.deliveredUserIds.push(userId);
    }

    return summary;
  }

  private renderText(
    payload: Pick<AppPushNotificationPayload, 'title' | 'body'>,
  ): string {
    const title = escapeTelegramHtml(payload.title.trim());
    const body = escapeTelegramHtml(payload.body.trim());
    return body ? `<b>${title}</b>\n${body}` : `<b>${title}</b>`;
  }

  private async sendWithRetry(
    userId: string,
    chatId: string,
    text: string,
    url: string | undefined,
    buttonLabel: string,
    attempt = 0,
  ): Promise<SendOutcome> {
    try {
      await this.telegramService.sendUserMessage(
        chatId,
        text,
        url ? { label: buttonLabel, url } : undefined,
      );
      return 'sent';
    } catch (error) {
      if (error instanceof GrammyError) {
        if (error.error_code === 403) {
          this.recentUnblockedAt.delete(chatId);
          await this.markBlocked(userId);
          return 'blocked';
        }
        const retryAfter = error.parameters?.retry_after;
        if (
          error.error_code === 429 &&
          attempt === 0 &&
          retryAfter &&
          retryAfter <= MAX_RETRY_AFTER_SECONDS
        ) {
          await new Promise((resolve) =>
            setTimeout(resolve, retryAfter * 1000),
          );
          return this.sendWithRetry(
            userId,
            chatId,
            text,
            url,
            buttonLabel,
            attempt + 1,
          );
        }
        this.logger.warn(
          `Telegram send failed userId=${userId} code=${error.error_code} ${error.description}`,
        );
        return 'failed';
      }
      this.logger.warn(
        `Telegram send failed userId=${userId} ${(error as Error)?.message}`,
      );
      return 'failed';
    }
  }

  private async markBlocked(userId: string): Promise<void> {
    try {
      await this.prisma.user.update({
        where: { id: userId },
        data: { telegramNotificationsBlockedAt: new Date() },
      });
    } catch (error) {
      this.logger.warn(
        `Failed to flag Telegram-blocked user ${userId}: ${(error as Error).message}`,
      );
    }
  }
}
