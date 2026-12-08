import { InlineKeyboard, Keyboard } from 'grammy';
import { BOT_CALLBACK_QUERIES } from '../telegram.constants';
import {
  buildMiniappPathUrl,
  buildMiniappStartUrl,
  DEFAULT_TELEGRAM_BOT_LANG,
  type TelegramBotLang,
} from '../telegram-formatting.util';

/**
 * The Play button opens `/play` directly. The site root costs two redirects
 * (`/` -> `/{locale}` -> `/{locale}/play`) before the first byte of the app;
 * `/play` costs one, and the Mini App still picks the user's saved locale.
 */
export function miniappPlayUrl(
  miniappUrl: string,
  startParam?: string,
): string {
  return buildMiniappStartUrl(
    buildMiniappPathUrl(miniappUrl, '/play'),
    startParam,
  );
}

/** Inline keyboard with just the Play Friends Bingo launcher button. */
export function getPlayKeyboard(
  miniappUrl?: string,
  startParam?: string,
  lang: TelegramBotLang = DEFAULT_TELEGRAM_BOT_LANG,
): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  const playLabel =
    lang === 'am' ? '🎮 ፍሬንድስ ቢንጎን ክፈት' : '🎮 Play Friends Bingo';

  if (miniappUrl) {
    keyboard.webApp(playLabel, miniappPlayUrl(miniappUrl, startParam));
  } else {
    keyboard.text(playLabel, BOT_CALLBACK_QUERIES.PLAY);
  }

  return keyboard;
}

/**
 * Returns the main inline menu keyboard (Play, Register, Balance, Instructions, Language)
 * shown on `/start` and menu interactions.
 */
export function getMainMenuKeyboard(
  miniappUrl?: string,
  startParam?: string,
  lang: TelegramBotLang = DEFAULT_TELEGRAM_BOT_LANG,
): InlineKeyboard {
  const keyboard = getPlayKeyboard(miniappUrl, startParam, lang);

  if (lang === 'am') {
    keyboard
      .row()
      .text('📝 ተመዝገብ', BOT_CALLBACK_QUERIES.REGISTER)
      .text('💰 ቀሪ ሂሳብ', BOT_CALLBACK_QUERIES.BALANCE)
      .row()
      .text('📖 መመሪያ', BOT_CALLBACK_QUERIES.INSTRUCTIONS)
      .text('🌐 ቋንቋ', BOT_CALLBACK_QUERIES.LANGUAGE);
  } else {
    keyboard
      .row()
      .text('📝 Register', BOT_CALLBACK_QUERIES.REGISTER)
      .text('💰 Balance', BOT_CALLBACK_QUERIES.BALANCE)
      .row()
      .text('📖 Instructions', BOT_CALLBACK_QUERIES.INSTRUCTIONS)
      .text('🌐 Language', BOT_CALLBACK_QUERIES.LANGUAGE);
  }

  return keyboard;
}

/** Inline keyboard allowing players to switch the bot's display language. */
export function getLanguageKeyboard(
  currentLang: TelegramBotLang = DEFAULT_TELEGRAM_BOT_LANG,
): InlineKeyboard {
  return new InlineKeyboard()
    .text(
      currentLang === 'am' ? '🇪🇹 አማርኛ ✓' : '🇪🇹 አማርኛ',
      BOT_CALLBACK_QUERIES.SET_LANGUAGE_AM,
    )
    .text(
      currentLang === 'en' ? '🇬🇧 English ✓' : '🇬🇧 English',
      BOT_CALLBACK_QUERIES.SET_LANGUAGE_EN,
    );
}

/** One-time reply keyboard prompting the user to share their own Telegram contact. */
export function getShareContactKeyboard(
  lang: TelegramBotLang = DEFAULT_TELEGRAM_BOT_LANG,
): Keyboard {
  const label = lang === 'am' ? '📱 ስልክ ቁጥሬን አጋራ' : '📱 Share My Contact';

  return new Keyboard().requestContact(label).oneTime().resized();
}
