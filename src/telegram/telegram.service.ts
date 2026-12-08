import { Agent as HttpsAgent } from 'node:https';
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Bot } from 'grammy';
import type { Update } from 'grammy/types';
import {
  BOT_CALLBACK_QUERIES,
  TELEGRAM_BOT_COMMANDS_AM,
  TELEGRAM_BOT_POLLING_KEY,
  TELEGRAM_BOT_TOKEN_KEY,
  TELEGRAM_BOT_USERNAME_KEY,
  TELEGRAM_MINIAPP_URL_KEY,
} from './telegram.constants';
import { TelegramAccountService } from './telegram-account.service';
import { handleBalanceCommand } from './commands/balance.command';
import { handleInstructionsCommand } from './commands/instructions.command';
import {
  handleLanguageCommand,
  handleSetLanguageCallback,
} from './commands/language.command';
import { handlePlayCommand } from './commands/play.command';
import {
  handleRegisterCommand,
  handleSharedContact,
} from './commands/register.command';
import { handleStartCommand } from './commands/start.command';
import {
  buildMiniappPathUrl,
  normalizeHttpsMiniappUrl,
  type TelegramBotLang,
} from './telegram-formatting.util';

export type TelegramBotMode = 'polling' | 'webhook' | 'disabled';

/** A contact the sender shared about themselves (contact.user_id === from.id). */
export type SharedTelegramContact = {
  telegramId: string;
  /** As Telegram reports it, e.g. "251912345678" or "+251912345678". */
  phoneNumber: string;
};

@Injectable()
export class TelegramService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TelegramService.name);
  private bot: Bot | null = null;
  private httpsAgent: HttpsAgent | null = null;
  private isPolling = false;
  private mode: TelegramBotMode = 'disabled';
  private initPromise: Promise<void> | null = null;
  private miniappUrl: string | undefined;
  private readonly interactionListeners = new Set<
    (telegramId: string) => void | Promise<void>
  >();
  /** Receives Telegram-verified own contacts; resolves to how many sign-ins it completed. */
  private readonly contactListeners = new Set<
    (contact: SharedTelegramContact) => Promise<number>
  >();

  constructor(
    private readonly configService: ConfigService,
    private readonly telegramAccountService: TelegramAccountService,
  ) {}

  async onModuleInit(): Promise<void> {
    const token = this.configService.get<string>(TELEGRAM_BOT_TOKEN_KEY);
    if (!token?.trim()) {
      this.logger.warn(
        'TELEGRAM_BOT_TOKEN is not configured. Telegram bot features are inactive.',
      );
      return;
    }

    const rawMiniappUrl = this.configService.get<string>(
      TELEGRAM_MINIAPP_URL_KEY,
    );
    const miniappUrl = normalizeHttpsMiniappUrl(rawMiniappUrl);
    this.miniappUrl = miniappUrl;
    const botUsername =
      this.configService.get<string>(TELEGRAM_BOT_USERNAME_KEY) ||
      'FriendsBingoDevBot';

    const pollingRaw = this.configService.get(TELEGRAM_BOT_POLLING_KEY);
    const pollingEnabled = pollingRaw === true || pollingRaw === 'true';

    this.httpsAgent = new HttpsAgent({
      keepAlive: true,
      keepAliveMsecs: 10_000,
      maxSockets: 25,
      family: 4,
    });

    this.bot = new Bot(token.trim(), {
      client: {
        // Bound Bot API sockets below grammY's 500s default so stalled TCP
        // connections cannot freeze polling or webhook handlers.
        timeoutSeconds: pollingEnabled ? 40 : 15,
        baseFetchConfig: {
          compress: true,
          agent: this.httpsAgent,
        } as NonNullable<ConstructorParameters<typeof Bot>[1]>['client'] extends infer C
          ? C extends { baseFetchConfig?: infer F }
            ? F
            : never
          : never,
      },
    });

    // Global error boundary
    this.bot.catch((err) => {
      this.logger.error(`[Telegram Bot Error] ${err.message}`, err.stack);
    });

    // Any incoming update from a user means they can receive bot messages again.
    this.bot.use(async (ctx, next) => {
      const startedAt = Date.now();
      const fromId = ctx.from?.id;
      if (fromId) this.emitUserInteraction(String(fromId));
      try {
        await next();
      } finally {
        const elapsedMs = Date.now() - startedAt;
        if (elapsedMs > 1500) {
          this.logger.warn(
            `Slow Telegram update updateId=${ctx.update.update_id} elapsedMs=${elapsedMs}`,
          );
        }
      }
    });

    // 1. Commands (/start, /play, /register, /balance, /instructions, /language)
    this.bot.command('start', async (ctx) => {
      const lang = await this.resolveUserLang(ctx.from?.id);
      await handleStartCommand(ctx, miniappUrl, lang);
    });

    this.bot.command(['play', 'app', 'game', 'lobby', 'open'], async (ctx) => {
      const lang = await this.resolveUserLang(ctx.from?.id);
      await handlePlayCommand(ctx, miniappUrl, lang);
    });

    this.bot.command('register', async (ctx) => {
      const lang = await this.resolveUserLang(ctx.from?.id);
      await handleRegisterCommand(
        ctx,
        this.telegramAccountService,
        miniappUrl,
        lang,
      );
    });

    this.bot.command('balance', async (ctx) => {
      const lang = await this.resolveUserLang(ctx.from?.id);
      await handleBalanceCommand(
        ctx,
        this.telegramAccountService,
        miniappUrl,
        lang,
      );
    });

    this.bot.command('instructions', async (ctx) => {
      const lang = await this.resolveUserLang(ctx.from?.id);
      await handleInstructionsCommand(ctx, miniappUrl, lang);
    });

    this.bot.command(['language', 'lang'], async (ctx) => {
      const lang = await this.resolveUserLang(ctx.from?.id);
      await handleLanguageCommand(
        ctx,
        this.telegramAccountService,
        miniappUrl,
        lang,
      );
    });

    // 2. Callback queries for main menu and language selection actions
    this.bot.callbackQuery(BOT_CALLBACK_QUERIES.PLAY, async (ctx) => {
      const [, lang] = await Promise.all([
        ctx.answerCallbackQuery(),
        this.resolveUserLang(ctx.from?.id),
      ]);
      await handlePlayCommand(ctx, miniappUrl, lang);
    });

    this.bot.callbackQuery(BOT_CALLBACK_QUERIES.REGISTER, async (ctx) => {
      const [, lang] = await Promise.all([
        ctx.answerCallbackQuery(),
        this.resolveUserLang(ctx.from?.id),
      ]);
      await handleRegisterCommand(
        ctx,
        this.telegramAccountService,
        miniappUrl,
        lang,
      );
    });

    this.bot.callbackQuery(BOT_CALLBACK_QUERIES.BALANCE, async (ctx) => {
      const [, lang] = await Promise.all([
        ctx.answerCallbackQuery(),
        this.resolveUserLang(ctx.from?.id),
      ]);
      await handleBalanceCommand(
        ctx,
        this.telegramAccountService,
        miniappUrl,
        lang,
      );
    });

    this.bot.callbackQuery(BOT_CALLBACK_QUERIES.INSTRUCTIONS, async (ctx) => {
      const [, lang] = await Promise.all([
        ctx.answerCallbackQuery(),
        this.resolveUserLang(ctx.from?.id),
      ]);
      await handleInstructionsCommand(ctx, miniappUrl, lang);
    });

    this.bot.callbackQuery(BOT_CALLBACK_QUERIES.LANGUAGE, async (ctx) => {
      const [, lang] = await Promise.all([
        ctx.answerCallbackQuery(),
        this.resolveUserLang(ctx.from?.id),
      ]);
      await handleLanguageCommand(
        ctx,
        this.telegramAccountService,
        miniappUrl,
        lang,
      );
    });

    this.bot.callbackQuery(BOT_CALLBACK_QUERIES.SET_LANGUAGE_AM, async (ctx) => {
      await handleSetLanguageCallback(
        ctx,
        'am',
        this.telegramAccountService,
        miniappUrl,
      );
    });

    this.bot.callbackQuery(BOT_CALLBACK_QUERIES.SET_LANGUAGE_EN, async (ctx) => {
      await handleSetLanguageCallback(
        ctx,
        'en',
        this.telegramAccountService,
        miniappUrl,
      );
    });

    // 3. Shared contact: Mini App sign-in fallback first, otherwise bot /register flow.
    this.bot.on('message:contact', async (ctx) => {
      const lang = await this.resolveUserLang(ctx.from?.id);
      await handleSharedContact(
        ctx,
        this.telegramAccountService,
        (contact) => this.emitContactShared(contact),
        miniappUrl,
        lang,
      );
    });

    // 4. Fallback message handler:
    // Guides any user text or message back to the menu.
    this.bot.on('message', async (ctx) => {
      const lang = await this.resolveUserLang(ctx.from?.id);
      await handleStartCommand(ctx, miniappUrl, lang);
    });

    if (pollingEnabled) {
      this.mode = 'polling';
      void this.syncBotMenu();
      this.startPolling(botUsername);
    } else {
      this.mode = 'webhook';
      this.logger.log(
        `Telegram Bot configured for webhook mode (@${botUsername}). Polling disabled.`,
      );
      // Warm botInfo and menu commands in the background so cold-start HTTP binding
      // never waits on multiple sequential Telegram API round-trips.
      void this.initializeWebhookBotInBackground();
    }
  }

  /** True when a bot token is configured and outgoing messages can be sent. */
  canSendMessages(): boolean {
    return this.bot !== null;
  }

  /** Absolute Mini App URL for `path`, or undefined when no HTTPS Mini App URL is configured. */
  buildMiniappUrl(path: string): string | undefined {
    return this.miniappUrl
      ? buildMiniappPathUrl(this.miniappUrl, path)
      : undefined;
  }

  /**
   * Sends an HTML message to a user chat, optionally with a `web_app` button
   * that opens the Mini App signed in. Errors (e.g. GrammyError 403/429) propagate.
   */
  async sendUserMessage(
    chatId: string | number,
    html: string,
    button?: { label: string; url: string },
  ): Promise<void> {
    if (!this.bot) throw new Error('Telegram bot is not configured');
    await this.bot.api.sendMessage(chatId, html, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      ...(button
        ? {
            reply_markup: {
              inline_keyboard: [
                [{ text: button.label, web_app: { url: button.url } }],
              ],
            },
          }
        : {}),
    });
  }

  /** Subscribe to Telegram-verified contacts users share with the bot. */
  onContactShared(
    listener: (contact: SharedTelegramContact) => Promise<number>,
  ): () => void {
    this.contactListeners.add(listener);
    return () => this.contactListeners.delete(listener);
  }

  private async emitContactShared(
    contact: SharedTelegramContact,
  ): Promise<number> {
    let recorded = 0;
    for (const listener of this.contactListeners) {
      try {
        recorded += await listener(contact);
      } catch (err) {
        this.logger.warn(
          `Shared contact listener failed for ${contact.telegramId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return recorded;
  }

  onUserInteraction(
    listener: (telegramId: string) => void | Promise<void>,
  ): () => void {
    this.interactionListeners.add(listener);
    return () => this.interactionListeners.delete(listener);
  }

  emitUserInteraction(telegramId: string): void {
    this.interactionListeners.forEach((listener) => {
      void Promise.resolve(listener(telegramId)).catch(() => undefined);
    });
  }

  async onModuleDestroy(): Promise<void> {
    if (this.bot && this.isPolling) {
      this.logger.log('Stopping Telegram long polling...');
      await this.bot.stop();
      this.isPolling = false;
    }
    if (this.httpsAgent) {
      this.httpsAgent.destroy();
      this.httpsAgent = null;
    }
  }

  private async resolveUserLang(fromId?: number): Promise<TelegramBotLang> {
    return this.telegramAccountService.getBotLanguage(
      fromId !== undefined ? String(fromId) : undefined,
    );
  }

  private async initializeWebhookBotInBackground(): Promise<void> {
    if (!this.bot) return;
    try {
      await this.ensureBotInitialized();
      this.logger.log(
        `Telegram Bot fully initialized: @${this.bot.botInfo.username} (id: ${this.bot.botInfo.id})`,
      );
      await this.syncBotMenu();
    } catch (err: any) {
      this.logger.warn(
        `Telegram Bot background startup init failed (will retry lazily on first webhook): ${err?.message}`,
      );
    }
  }

  /**
   * Ensure the grammY bot is initialized (bot.init() called, bot.me populated).
   * Deduplicates concurrent calls via a shared promise.
   * On failure, clears the promise so the next call retries.
   */
  async ensureBotInitialized(): Promise<void> {
    if (!this.bot) {
      throw new Error('Telegram bot is not configured');
    }

    if (this.bot.isInited()) {
      return;
    }

    if (this.initPromise) {
      await this.initPromise;
      return;
    }

    this.initPromise = this.bot
      .init()
      .then(() => {
        // Success: keep initPromise set so future calls resolve immediately
      })
      .catch((err) => {
        // Failure: clear the promise so next call retries
        this.initPromise = null;
        throw err;
      });

    await this.initPromise;
  }

  private async syncBotMenu(): Promise<void> {
    if (!this.bot) return;
    try {
      await Promise.all([
        this.bot.api.setMyCommands([...TELEGRAM_BOT_COMMANDS_AM]),
        this.bot.api.setMyCommands([...TELEGRAM_BOT_COMMANDS_AM], {
          language_code: 'am',
        }),
        this.bot.api
          .deleteMyCommands({ language_code: 'en' })
          .catch(() => undefined),
        this.bot.api.setChatMenuButton({
          menu_button: { type: 'commands' },
        }),
      ]);
    } catch (err) {
      this.logger.warn(
        `Failed to sync Telegram bot commands/menu: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Starts grammY long polling in development
   */
  private startPolling(username: string): void {
    if (!this.bot || this.isPolling) return;

    this.isPolling = true;
    this.logger.log(`Starting Telegram long polling for @${username}...`);

    this.bot
      .start({
        drop_pending_updates: false,
        allowed_updates: ['message', 'callback_query'],
        onStart: (botInfo) => {
          this.logger.log(
            `Telegram Bot long polling active: @${botInfo.username} (id: ${botInfo.id})`,
          );
        },
      })
      .catch((err) => {
        this.isPolling = false;
        this.logger.error(
          `Failed to start Telegram long polling: ${err.message}`,
          err.stack,
        );
      });
  }

  /**
   * Handles incoming webhook updates forwarded by TelegramController.
   * Ensures bot.init() has been called before processing.
   */
  async handleWebhookUpdate(update: Update): Promise<void> {
    if (!this.bot) {
      throw new Error('Telegram bot is not configured');
    }

    await this.ensureBotInitialized();
    await this.bot.handleUpdate(update);
  }

  getBotInstance(): Bot | null {
    return this.bot;
  }

  getMode(): TelegramBotMode {
    return this.mode;
  }

  getStatus(): {
    configured: boolean;
    initialized: boolean;
    mode: TelegramBotMode;
    botUsername?: string;
    botId?: number;
  } {
    const configured = this.bot !== null;
    const initialized = this.bot?.isInited() ?? false;

    return {
      configured,
      initialized,
      mode: this.mode,
      botUsername: initialized ? this.bot?.botInfo?.username : undefined,
      botId: initialized ? this.bot?.botInfo?.id : undefined,
    };
  }
}
