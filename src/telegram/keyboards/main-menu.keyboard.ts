import { InlineKeyboard, Keyboard } from 'grammy';
import { BOT_CALLBACK_QUERIES } from '../telegram.constants';
import {
  buildMiniappStartUrl,
  type TelegramBotLang,
} from '../telegram-formatting.util';

/** Inline keyboard with just the Play Friends Bingo launcher button. */
export function getPlayKeyboard(
  miniappUrl?: string,
  startParam?: string,
  lang: TelegramBotLang = 'en',
): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  const playLabel =
    lang === 'am' ? '🎮 ፍሬንድስ ቢንጎን ክፈት' : '🎮 Play Friends Bingo';

  if (miniappUrl) {
    keyboard.webApp(playLabel, buildMiniappStartUrl(miniappUrl, startParam));
  } else {
    keyboard.text(playLabel, BOT_CALLBACK_QUERIES.PLAY);
  }

  return keyboard;
}

/**
 * Returns the 4-option inline keyboard (Play, Register, Balance, Instructions)
 * shown on `/start` and menu interactions.
 */
export function getMainMenuKeyboard(
  miniappUrl?: string,
  startParam?: string,
  lang: TelegramBotLang = 'en',
): InlineKeyboard {
  const keyboard = getPlayKeyboard(miniappUrl, startParam, lang);

  if (lang === 'am') {
    keyboard
      .row()
      .text('📝 ተመዝገብ', BOT_CALLBACK_QUERIES.REGISTER)
      .text('💰 ቀሪ ሂሳብ', BOT_CALLBACK_QUERIES.BALANCE)
      .row()
      .text('📖 መመሪያ', BOT_CALLBACK_QUERIES.INSTRUCTIONS);
  } else {
    keyboard
      .row()
      .text('📝 Register', BOT_CALLBACK_QUERIES.REGISTER)
      .text('💰 Balance', BOT_CALLBACK_QUERIES.BALANCE)
      .row()
      .text('📖 Instructions', BOT_CALLBACK_QUERIES.INSTRUCTIONS);
  }

  return keyboard;
}

/** One-time reply keyboard prompting the user to share their own Telegram contact. */
export function getShareContactKeyboard(
  lang: TelegramBotLang = 'en',
): Keyboard {
  const label = lang === 'am' ? '📱 ስልክ ቁጥሬን አጋራ' : '📱 Share My Contact';

  return new Keyboard().requestContact(label).oneTime().resized();
}
