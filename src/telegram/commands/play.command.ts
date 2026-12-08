import { Context } from 'grammy';
import { getPlayKeyboard } from '../keyboards/main-menu.keyboard';
import {
  resolveTelegramBotLang,
  type TelegramBotLang,
} from '../telegram-formatting.util';

export async function handlePlayCommand(
  ctx: Context,
  miniappUrl?: string,
  preferredLang?: TelegramBotLang,
): Promise<void> {
  const startParam =
    typeof ctx.match === 'string' && ctx.match.trim().length > 0
      ? ctx.match.trim()
      : undefined;
  const lang = preferredLang ?? resolveTelegramBotLang(undefined);

  const text =
    lang === 'am'
      ? '🎮 <b>ለመጫወት ዝግጁ ነዎት?</b>\n\nየቀጥታ ጨዋታውን ለመቀላቀል እና አፑን ለመክፈት ከታች ያለውን ቁልፍ ይጫኑ!'
      : '🎮 <b>Ready to play Friends Bingo?</b>\n\nTap the button below to launch the app and enter the live game lobby!';

  await ctx.reply(text, {
    parse_mode: 'HTML',
    reply_markup: getPlayKeyboard(miniappUrl, startParam, lang),
  });
}
