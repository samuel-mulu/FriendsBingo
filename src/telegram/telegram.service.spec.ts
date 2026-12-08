import {
  buildMiniappPathUrl,
  buildMiniappStartUrl,
  escapeTelegramHtml,
  normalizeHttpsMiniappUrl,
  parseTelegramBotLangInput,
  resolveTelegramBotLang,
} from './telegram-formatting.util';
import { handleStartCommand } from './commands/start.command';
import { handlePlayCommand } from './commands/play.command';
import {
  handleRegisterCommand,
  handleSharedContact,
} from './commands/register.command';
import { handleBalanceCommand } from './commands/balance.command';
import { handleInstructionsCommand } from './commands/instructions.command';
import {
  handleLanguageCommand,
  handleSetLanguageCallback,
} from './commands/language.command';
import { getMainMenuKeyboard } from './keyboards/main-menu.keyboard';
import {
  BOT_CALLBACK_QUERIES,
  TELEGRAM_BOT_COMMANDS_AM,
  TELEGRAM_BOT_COMMANDS_EN,
} from './telegram.constants';
import { envValidationSchema } from '../config/env.validation';

describe('Telegram Formatting Utilities', () => {
  describe('escapeTelegramHtml', () => {
    it('should escape &, <, and > characters', () => {
      expect(escapeTelegramHtml('John & Jane')).toBe('John &amp; Jane');
      expect(escapeTelegramHtml('<script>alert("xss")</script>')).toBe(
        '&lt;script&gt;alert("xss")&lt;/script&gt;',
      );
      expect(escapeTelegramHtml('A < B & B > C')).toBe(
        'A &lt; B &amp; B &gt; C',
      );
    });

    it('should leave strings without special characters untouched', () => {
      expect(escapeTelegramHtml('Hello World 123!')).toBe('Hello World 123!');
    });
  });

  describe('normalizeHttpsMiniappUrl', () => {
    it('should normalize valid HTTPS URLs and strip trailing slashes', () => {
      expect(normalizeHttpsMiniappUrl('https://example.com/')).toBe(
        'https://example.com',
      );
      expect(
        normalizeHttpsMiniappUrl('  https://friends-mini-app.vercel.app///  '),
      ).toBe('https://friends-mini-app.vercel.app');
    });

    it('should reject non-HTTPS URLs', () => {
      expect(normalizeHttpsMiniappUrl('http://localhost:3000')).toBeUndefined();
      expect(normalizeHttpsMiniappUrl('ftp://example.com')).toBeUndefined();
    });

    it('should return undefined for empty or invalid inputs', () => {
      expect(normalizeHttpsMiniappUrl(undefined)).toBeUndefined();
      expect(normalizeHttpsMiniappUrl('')).toBeUndefined();
      expect(normalizeHttpsMiniappUrl('   ')).toBeUndefined();
      expect(normalizeHttpsMiniappUrl('not-a-url')).toBeUndefined();
    });
  });

  describe('buildMiniappPathUrl', () => {
    it('should cleanly join base URL and relative path without double slashes', () => {
      expect(buildMiniappPathUrl('https://example.com', '/wallet')).toBe(
        'https://example.com/wallet',
      );
      expect(buildMiniappPathUrl('https://example.com/', 'wallet')).toBe(
        'https://example.com/wallet',
      );
      expect(buildMiniappPathUrl('https://example.com///', '/wallet')).toBe(
        'https://example.com/wallet',
      );
    });
  });

  describe('buildMiniappStartUrl', () => {
    it('should append startapp query param when provided', () => {
      expect(buildMiniappStartUrl('https://example.com', 'referral_123')).toBe(
        'https://example.com/?startapp=referral_123',
      );
    });

    it('should return baseUrl unchanged when startParam is missing or empty', () => {
      expect(buildMiniappStartUrl('https://example.com', undefined)).toBe(
        'https://example.com',
      );
      expect(buildMiniappStartUrl('https://example.com', '   ')).toBe(
        'https://example.com',
      );
    });
  });
  describe('resolveTelegramBotLang & parseTelegramBotLangInput', () => {
    it('should fall back to Amharic when no explicit preference is set', () => {
      expect(resolveTelegramBotLang(undefined)).toBe('am');
      expect(resolveTelegramBotLang(null)).toBe('am');
      expect(resolveTelegramBotLang('')).toBe('am');
      expect(resolveTelegramBotLang('am')).toBe('am');
      expect(resolveTelegramBotLang('om')).toBe('am');
      expect(resolveTelegramBotLang('en')).toBe('en');
      expect(resolveTelegramBotLang('en-US')).toBe('en');
    });

    it('should parse explicit /language command arguments', () => {
      expect(parseTelegramBotLangInput('am')).toBe('am');
      expect(parseTelegramBotLangInput('Amharic')).toBe('am');
      expect(parseTelegramBotLangInput('አማርኛ')).toBe('am');
      expect(parseTelegramBotLangInput('en')).toBe('en');
      expect(parseTelegramBotLangInput('English')).toBe('en');
      expect(parseTelegramBotLangInput('fr')).toBeNull();
    });
  });
});

describe('Telegram Bot Commands & Launcher', () => {
  describe('Command Lists', () => {
    it('should register play, balance, instructions, register, and language commands', () => {
      const enCommands = TELEGRAM_BOT_COMMANDS_EN.map((c) => c.command);
      expect(enCommands).toEqual([
        'play',
        'balance',
        'instructions',
        'register',
        'language',
      ]);

      const amCommands = TELEGRAM_BOT_COMMANDS_AM.map((c) => c.command);
      expect(amCommands).toEqual([
        'play',
        'balance',
        'instructions',
        'register',
        'language',
      ]);
    });
  });

  describe('getMainMenuKeyboard', () => {
    it('should include Play, Register, Balance, Instructions, and Language inline buttons', () => {
      const keyboard = getMainMenuKeyboard(
        'https://example.com',
        'ref123',
        'en',
      );
      const inlineKeyboard = keyboard.inline_keyboard;
      expect(inlineKeyboard.length).toBe(3);
      expect(inlineKeyboard[0][0].text).toBe('🎮 Play Friends Bingo');
      expect((inlineKeyboard[0][0] as any).web_app?.url).toBe(
        'https://example.com/play?startapp=ref123',
      );
      expect((inlineKeyboard[1][0] as any).callback_data).toBe(
        BOT_CALLBACK_QUERIES.REGISTER,
      );
      expect((inlineKeyboard[1][1] as any).callback_data).toBe(
        BOT_CALLBACK_QUERIES.BALANCE,
      );
      expect((inlineKeyboard[2][0] as any).callback_data).toBe(
        BOT_CALLBACK_QUERIES.INSTRUCTIONS,
      );
      expect((inlineKeyboard[2][1] as any).callback_data).toBe(
        BOT_CALLBACK_QUERIES.LANGUAGE,
      );
    });

    it('should default to Amharic labels when language is omitted or am', () => {
      const keyboard = getMainMenuKeyboard('https://example.com');
      const inlineKeyboard = keyboard.inline_keyboard;
      expect(inlineKeyboard[0][0].text).toBe('🎮 ፍሬንድስ ቢንጎን ክፈት');
      expect((inlineKeyboard[2][1] as any).callback_data).toBe(
        BOT_CALLBACK_QUERIES.LANGUAGE,
      );
    });
  });

  describe('handleStartCommand', () => {
    it('should escape user name in HTML mode and attach launcher keyboard', async () => {
      const mockReply = jest.fn().mockResolvedValue(undefined);
      const mockCtx: any = {
        from: {
          first_name: '<Scary&Name>',
          language_code: 'en',
        },
        match: '',
        reply: mockReply,
      };

      await handleStartCommand(mockCtx, 'https://example.com');

      expect(mockReply).toHaveBeenCalledTimes(1);
      const [text, options] = mockReply.mock.calls[0];
      expect(options.parse_mode).toBe('HTML');
      expect(text).toContain('&lt;Scary&amp;Name&gt;');
      expect(text).not.toContain('<Scary&Name>');
      expect(options.reply_markup).toBeDefined();
    });
  });

  describe('handlePlayCommand', () => {
    it('should reply with play prompt and launcher keyboard', async () => {
      const mockReply = jest.fn().mockResolvedValue(undefined);
      const mockCtx: any = {
        from: {
          first_name: 'Player',
          language_code: 'am',
        },
        match: '',
        reply: mockReply,
      };

      await handlePlayCommand(mockCtx, 'https://example.com');

      expect(mockReply).toHaveBeenCalledTimes(1);
      const [text, options] = mockReply.mock.calls[0];
      expect(options.parse_mode).toBe('HTML');
      expect(text).toContain('ለመጫወት ዝግጁ ነዎት?');
      expect(options.reply_markup).toBeDefined();
    });
  });

  describe('handleRegisterCommand', () => {
    it('shows existing balance when user is already registered', async () => {
      const mockReply = jest.fn().mockResolvedValue(undefined);
      const mockAccountService: any = {
        getBalanceByTelegramId: jest.fn().mockResolvedValue({
          status: 'ACTIVE',
          fullName: 'Abebe',
          balance: '120.00',
          lockedBalance: '0.00',
          bonusCartelaBalance: 1,
          bigGameTickets: 0,
        }),
      };

      await handleRegisterCommand(
        {
          from: { id: 1001, language_code: 'en' },
          reply: mockReply,
        } as any,
        mockAccountService,
        'https://example.com',
      );

      expect(mockReply).toHaveBeenCalledTimes(1);
      const [text, options] = mockReply.mock.calls[0];
      expect(text).toContain('120.00 ETB');
      expect(options.reply_markup?.inline_keyboard).toBeDefined();
    });

    it('requests contact via one-time reply keyboard when user is not registered', async () => {
      const mockReply = jest.fn().mockResolvedValue(undefined);
      const mockAccountService: any = {
        getBalanceByTelegramId: jest.fn().mockResolvedValue(null),
      };

      await handleRegisterCommand(
        {
          from: { id: 1001, language_code: 'en' },
          reply: mockReply,
        } as any,
        mockAccountService,
        'https://example.com',
      );

      expect(mockReply).toHaveBeenCalledTimes(1);
      const [, options] = mockReply.mock.calls[0];
      expect(options.reply_markup?.keyboard[0][0].request_contact).toBe(true);
      expect(options.reply_markup?.one_time_keyboard).toBe(true);
    });
  });

  describe('handleBalanceCommand', () => {
    it('prompts unregistered user to share contact in Amharic by default (even on en Telegram client)', async () => {
      const mockReply = jest.fn().mockResolvedValue(undefined);
      const mockAccountService: any = {
        getBalanceByTelegramId: jest.fn().mockResolvedValue(null),
      };

      await handleBalanceCommand(
        {
          from: { id: 1001, language_code: 'en' },
          reply: mockReply,
        } as any,
        mockAccountService,
        'https://example.com',
      );

      const [text, options] = mockReply.mock.calls[0];
      expect(text).toContain('አልተመዘገቡም');
      expect(options.reply_markup?.keyboard[0][0].request_contact).toBe(true);
    });

    it('uses English when the user explicitly selected en', async () => {
      const mockReply = jest.fn().mockResolvedValue(undefined);
      const mockAccountService: any = {
        getBalanceByTelegramId: jest.fn().mockResolvedValue(null),
      };

      await handleBalanceCommand(
        {
          from: { id: 1001, language_code: 'en' },
          reply: mockReply,
        } as any,
        mockAccountService,
        'https://example.com',
        'en',
      );

      const [text] = mockReply.mock.calls[0];
      expect(text).toContain('not registered');
    });

    it('prints balance details, masked phone, and total balance for active registered user', async () => {
      const mockReply = jest.fn().mockResolvedValue(undefined);
      const mockAccountService: any = {
        getBalanceByTelegramId: jest.fn().mockResolvedValue({
          status: 'ACTIVE',
          fullName: 'Abebe <Admin>',
          maskedPhone: '0911******',
          balance: '250.00',
          lockedBalance: '50.00',
          totalBalance: '300.00',
          bonusCartelaBalance: 2,
          bigGameTickets: 1,
        }),
      };

      await handleBalanceCommand(
        {
          from: { id: 1001, language_code: 'en' },
          reply: mockReply,
        } as any,
        mockAccountService,
        'https://example.com',
      );

      const [text, options] = mockReply.mock.calls[0];
      expect(text).toContain('Abebe &lt;Admin&gt;');
      expect(text).toContain('0911******');
      expect(text).toContain('250.00 ETB');
      expect(text).toContain('50.00 ETB');
      expect(text).toContain('300.00 ETB');
      expect(text).toContain('2');
      expect(options.reply_markup?.inline_keyboard).toBeDefined();
    });
  });

  describe('handleInstructionsCommand', () => {
    it('defaults to Amharic even when Telegram language_code is en, and honors explicit en choice', async () => {
      const mockReplyDefault = jest.fn().mockResolvedValue(undefined);
      await handleInstructionsCommand(
        { from: { language_code: 'en' }, reply: mockReplyDefault } as any,
        'https://example.com',
      );
      expect(mockReplyDefault.mock.calls[0][0]).toContain('እንዴት እንደሚጫወቱ');

      const mockReplyEn = jest.fn().mockResolvedValue(undefined);
      await handleInstructionsCommand(
        { from: { language_code: 'en' }, reply: mockReplyEn } as any,
        'https://example.com',
        'en',
      );
      expect(mockReplyEn.mock.calls[0][0]).toContain('How to Play');
    });
  });

  describe('handleLanguageCommand & handleSetLanguageCallback', () => {
    it('shows language selector with Amharic active by default', async () => {
      const mockReply = jest.fn().mockResolvedValue(undefined);
      const mockAccountService: any = {
        getBotLanguage: jest.fn().mockResolvedValue('am'),
      };

      await handleLanguageCommand(
        { from: { id: 1001 }, match: '', reply: mockReply } as any,
        mockAccountService,
        'https://example.com',
      );

      const [text, options] = mockReply.mock.calls[0];
      expect(text).toContain('የቦት ቋንቋ');
      expect(options.reply_markup.inline_keyboard[0][0].text).toContain('✓');
    });

    it('switches language directly when /language en is invoked', async () => {
      const mockReply = jest.fn().mockResolvedValue(undefined);
      const mockAccountService: any = {
        setBotLanguage: jest.fn().mockResolvedValue('en'),
      };

      await handleLanguageCommand(
        { from: { id: 1001 }, match: 'en', reply: mockReply } as any,
        mockAccountService,
        'https://example.com',
      );

      expect(mockAccountService.setBotLanguage).toHaveBeenCalledWith(
        '1001',
        'en',
      );
      expect(mockReply.mock.calls[0][0]).toContain('English');
    });

    it('persists callback selection and updates menu in selected language', async () => {
      const mockAnswer = jest.fn().mockResolvedValue(undefined);
      const mockEdit = jest.fn().mockResolvedValue(undefined);
      const mockAccountService: any = {
        setBotLanguage: jest.fn().mockResolvedValue('en'),
      };

      await handleSetLanguageCallback(
        {
          from: { id: 1001 },
          answerCallbackQuery: mockAnswer,
          editMessageText: mockEdit,
        } as any,
        'en',
        mockAccountService,
        'https://example.com',
      );

      expect(mockAccountService.setBotLanguage).toHaveBeenCalledWith(
        '1001',
        'en',
      );
      expect(mockAnswer).toHaveBeenCalled();
      expect(mockEdit.mock.calls[0][0]).toContain('English');
    });
  });

  describe('handleSharedContact', () => {
    it('rejects contacts shared from another user', async () => {
      const mockReply = jest.fn().mockResolvedValue(undefined);
      const mockAccountService: any = {
        registerOrLinkFromContact: jest.fn(),
      };
      const emitMiniappContact = jest.fn();

      await handleSharedContact(
        {
          from: { id: 1001, language_code: 'en' },
          message: {
            contact: { user_id: 2002, phone_number: '+251911223344' },
          },
          reply: mockReply,
        } as any,
        mockAccountService,
        emitMiniappContact,
        'https://example.com',
      );

      expect(emitMiniappContact).not.toHaveBeenCalled();
      expect(
        mockAccountService.registerOrLinkFromContact,
      ).not.toHaveBeenCalled();
      expect(mockReply.mock.calls[0][0]).toContain('የራስዎን ስልክ ቁጥር');
    });

    it('uses Mini App contact sign-in flow first when an open challenge exists', async () => {
      const mockReply = jest.fn().mockResolvedValue(undefined);
      const mockAccountService: any = {
        registerOrLinkFromContact: jest.fn(),
      };
      const emitMiniappContact = jest.fn().mockResolvedValue(1);

      await handleSharedContact(
        {
          from: { id: 1001, language_code: 'en' },
          message: {
            contact: { user_id: 1001, phone_number: '+251911223344' },
          },
          reply: mockReply,
        } as any,
        mockAccountService,
        emitMiniappContact,
        'https://example.com',
      );

      expect(
        mockAccountService.registerOrLinkFromContact,
      ).not.toHaveBeenCalled();
      expect(mockReply.mock.calls[0][0]).toContain('Friends Bingo');
    });

    it('registers user directly in chat in Amharic by default and prints balance', async () => {
      const mockReply = jest.fn().mockResolvedValue(undefined);
      const mockAccountService: any = {
        registerOrLinkFromContact: jest.fn().mockResolvedValue({
          outcome: 'registered',
          balance: '0.00',
          lockedBalance: '0.00',
          bonusCartelaBalance: 0,
        }),
      };
      const emitMiniappContact = jest.fn().mockResolvedValue(0);

      await handleSharedContact(
        {
          from: { id: 1001, first_name: 'Abebe', language_code: 'en' },
          message: {
            contact: { user_id: 1001, phone_number: '+251911223344' },
          },
          reply: mockReply,
        } as any,
        mockAccountService,
        emitMiniappContact,
        'https://example.com',
      );

      expect(mockReply).toHaveBeenCalledTimes(2);
      expect(mockReply.mock.calls[0][0]).toContain(
        '✅ ተመዝግበዋል! ቀሪ ሂሳብ: <b>0.00 ETB</b>',
      );
      expect(mockReply.mock.calls[0][1].reply_markup).toEqual({
        remove_keyboard: true,
      });
      expect(
        mockReply.mock.calls[1][1].reply_markup.inline_keyboard,
      ).toBeDefined();
    });
  });
});

describe('Telegram Environment Validation', () => {
  const baseValidEnv = {
    NODE_ENV: 'production',
    PORT: 4000,
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
    JWT_SECRET: 'super_secret_jwt_key_at_least_16_chars',
    JWT_EXPIRES_IN: '7d',
    CBE_SETTLEMENT_ACCOUNT: '1000000000000',
    AWASH_SETTLEMENT_ACCOUNT: '01320000000000',
    BOA_SETTLEMENT_ACCOUNT: '148000000',
    TELEBIRR_RECEIVER_PHONE: '0900000000',
    TELEBIRR_SETTLEMENT_ACCOUNT: '0900000000',
    VERIFY_ET_API_KEY: 'verify_key',
    FIREBASE_PROJECT_ID: 'test-project',
    FIREBASE_CLIENT_EMAIL: 'test@example.com',
    FIREBASE_PRIVATE_KEY: 'key',
    CORS_ORIGINS: 'https://friends-mini-app.vercel.app',
  };

  it('should require TELEGRAM_WEBHOOK_SECRET (>=16 chars) in production when bot token is set in webhook mode', () => {
    const invalidEnv = {
      ...baseValidEnv,
      TELEGRAM_BOT_TOKEN: '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11',
      TELEGRAM_BOT_POLLING: false,
      TELEGRAM_WEBHOOK_SECRET: 'short',
    };

    const result = envValidationSchema.validate(invalidEnv);
    expect(result.error).toBeDefined();
    expect(result.error?.message).toMatch(/TELEGRAM_WEBHOOK_SECRET/);
  });

  it('should accept valid TELEGRAM_WEBHOOK_SECRET in production when bot token is set', () => {
    const validEnv = {
      ...baseValidEnv,
      TELEGRAM_BOT_TOKEN: '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11',
      TELEGRAM_BOT_POLLING: false,
      TELEGRAM_WEBHOOK_SECRET: 'valid_webhook_secret_min_16_chars_long',
    };

    const result = envValidationSchema.validate(validEnv);
    expect(result.error).toBeUndefined();
  });

  it('should allow empty TELEGRAM_WEBHOOK_SECRET when bot token is not set', () => {
    const validEnvWithoutBot = {
      ...baseValidEnv,
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_WEBHOOK_SECRET: '',
    };

    const result = envValidationSchema.validate(validEnvWithoutBot);
    expect(result.error).toBeUndefined();
  });

  it('should allow empty TELEGRAM_WEBHOOK_SECRET in development mode', () => {
    const devEnv = {
      ...baseValidEnv,
      NODE_ENV: 'development',
      CORS_ORIGINS: '*',
      TELEGRAM_BOT_TOKEN: '123456:ABC-DEF',
      TELEGRAM_BOT_POLLING: false,
      TELEGRAM_WEBHOOK_SECRET: '',
    };

    const result = envValidationSchema.validate(devEnv);
    expect(result.error).toBeUndefined();
  });
});
