import { Context } from 'grammy';
import {
  getLanguageKeyboard,
  getMainMenuKeyboard,
} from '../keyboards/main-menu.keyboard';
import type { TelegramAccountService } from '../telegram-account.service';
import {
  parseTelegramBotLangInput,
  resolveTelegramBotLang,
  type TelegramBotLang,
} from '../telegram-formatting.util';

function formatLanguagePrompt(currentLang: TelegramBotLang): string {
  if (currentLang === 'am') {
    return (
      '🌐 <b>የቦት ቋንቋ</b>\n\n' +
      'አሁን የተመረጠው ቋንቋ: <b>አማርኛ (🇪🇹)</b>\n' +
      'ቋንቋ ለመቀየር ከታች ይምረጡ፦'
    );
  }
  return (
    '🌐 <b>Bot Language</b>\n\n' +
    'Current language: <b>English (🇬🇧)</b>\n' +
    'Choose your preferred bot language below:'
  );
}

function formatLanguageUpdated(nextLang: TelegramBotLang): string {
  if (nextLang === 'am') {
    return '✅ የቦት ቋንቋ ወደ <b>አማርኛ</b> ተቀይሯል።';
  }
  return '✅ Bot language changed to <b>English</b>.';
}

/** Handles `/language` (and optional `/language am|en`) or the Language menu button. */
export async function handleLanguageCommand(
  ctx: Context,
  accountService: TelegramAccountService,
  miniappUrl?: string,
  preferredLang?: TelegramBotLang,
): Promise<void> {
  const fromId = ctx.from?.id ? String(ctx.from.id) : undefined;
  const argLang =
    typeof ctx.match === 'string'
      ? parseTelegramBotLangInput(ctx.match)
      : null;

  if (argLang && fromId) {
    const saved = await accountService.setBotLanguage(fromId, argLang);
    await ctx.reply(formatLanguageUpdated(saved), {
      parse_mode: 'HTML',
      reply_markup: getMainMenuKeyboard(miniappUrl, undefined, saved),
    });
    return;
  }

  const currentLang =
    preferredLang ??
    (fromId
      ? await accountService.getBotLanguage(fromId)
      : resolveTelegramBotLang(undefined));

  await ctx.reply(formatLanguagePrompt(currentLang), {
    parse_mode: 'HTML',
    reply_markup: getLanguageKeyboard(currentLang),
  });
}

/** Handles inline language selection callbacks (`lang_am` / `lang_en`). */
export async function handleSetLanguageCallback(
  ctx: Context,
  nextLang: TelegramBotLang,
  accountService: TelegramAccountService,
  miniappUrl?: string,
): Promise<void> {
  const fromId = ctx.from?.id ? String(ctx.from.id) : undefined;
  const saved = fromId
    ? await accountService.setBotLanguage(fromId, nextLang)
    : nextLang;

  await ctx.answerCallbackQuery({
    text: saved === 'am' ? 'አማርኛ ተመርጧል' : 'English selected',
  });

  const text = `${formatLanguageUpdated(saved)}\n\n${
    saved === 'am'
      ? 'ከታች ባሉት ቁልፎች በአማርኛ መጠቀም ይችላሉ፦'
      : 'You can use the menu below in English:'
  }`;

  try {
    await ctx.editMessageText(text, {
      parse_mode: 'HTML',
      reply_markup: getMainMenuKeyboard(miniappUrl, undefined, saved),
    });
  } catch {
    await ctx.reply(text, {
      parse_mode: 'HTML',
      reply_markup: getMainMenuKeyboard(miniappUrl, undefined, saved),
    });
  }
}
