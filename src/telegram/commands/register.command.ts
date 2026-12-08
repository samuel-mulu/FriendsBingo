import { Context } from 'grammy';
import type { TelegramAccountService } from '../telegram-account.service';
import {
  getPlayKeyboard,
  getShareContactKeyboard,
} from '../keyboards/main-menu.keyboard';
import {
  escapeTelegramHtml,
  resolveTelegramBotLang,
  type TelegramBotLang,
} from '../telegram-formatting.util';

export async function replyBlockedUser(
  ctx: Context,
  lang: TelegramBotLang,
  blockReason: string | null,
): Promise<void> {
  const reasonText = blockReason?.trim()
    ? `\n${escapeTelegramHtml(blockReason.trim())}`
    : '';
  const text =
    lang === 'am'
      ? `🚫 <b>መለያዎ ታግዷል።</b>${reasonText}`
      : `🚫 <b>Your account is blocked.</b>${reasonText}`;
  await ctx.reply(text, {
    parse_mode: 'HTML',
    reply_markup: { remove_keyboard: true },
  });
}

export async function promptShareContact(
  ctx: Context,
  lang: TelegramBotLang,
  reason: 'register' | 'balance_unregistered',
): Promise<void> {
  const text =
    reason === 'balance_unregistered'
      ? lang === 'am'
        ? 'ℹ️ እስካሁን አልተመዘገቡም። ለመመዝገብ እና ቀሪ ሂሳብዎን ለማየት ከታች ያለውን <b>📱 ስልክ ቁጥሬን አጋራ</b> ቁልፍ ይጫኑ።'
        : 'ℹ️ You are not registered yet. Tap <b>📱 Share My Contact</b> below to register with your phone number and view your balance.'
      : lang === 'am'
        ? '📝 <b>መመዝገቢያ</b>\n\nመለያዎን ለመፍጠር ወይም ለማገናኘት ከታች ያለውን <b>📱 ስልክ ቁጥሬን አጋራ</b> ቁልፍ ይጫኑ (09… የኢትዮ ቴሌኮም ቁጥር)።'
        : '📝 <b>Register for Friends Bingo</b>\n\nTap <b>📱 Share My Contact</b> below to register or link your account using your Ethio Telecom (09…) phone number.';

  await ctx.reply(text, {
    parse_mode: 'HTML',
    reply_markup: getShareContactKeyboard(lang),
  });
}

export async function handleRegisterCommand(
  ctx: Context,
  accountService: TelegramAccountService,
  miniappUrl?: string,
  preferredLang?: TelegramBotLang,
): Promise<void> {
  const lang = preferredLang ?? resolveTelegramBotLang(undefined);
  const fromId = ctx.from?.id;

  if (fromId) {
    const account = await accountService.getBalanceByTelegramId(String(fromId));
    if (account?.status === 'BLOCKED') {
      await replyBlockedUser(ctx, lang, account.blockReason);
      return;
    }
    if (account?.status === 'ACTIVE') {
      const text =
        lang === 'am'
          ? `✅ አስቀድመው ተመዝግበዋል! ቀሪ ሂሳብ: <b>${account.balance} ETB</b>`
          : `✅ Already registered! Balance: <b>${account.balance} ETB</b>`;
      await ctx.reply(text, {
        parse_mode: 'HTML',
        reply_markup: getPlayKeyboard(miniappUrl, undefined, lang),
      });
      return;
    }
  }

  await promptShareContact(ctx, lang, 'register');
}

export async function handleSharedContact(
  ctx: Context,
  accountService: TelegramAccountService,
  emitMiniappContact: (contact: {
    telegramId: string;
    phoneNumber: string;
  }) => Promise<number>,
  miniappUrl?: string,
  preferredLang?: TelegramBotLang,
): Promise<void> {
  const contact = ctx.message?.contact;
  const fromId = ctx.from?.id;
  const lang = preferredLang ?? resolveTelegramBotLang(undefined);

  if (!contact || !fromId || contact.user_id !== fromId) {
    const msg =
      lang === 'am'
        ? 'እባክዎ ከታች ያለውን ቁልፍ በመጠቀም የራስዎን ስልክ ቁጥር ብቻ ያጋሩ።'
        : 'Please share your own phone number using the Share Contact button.';
    await ctx.reply(msg);
    return;
  }

  const telegramId = String(fromId);
  const recorded = await emitMiniappContact({
    telegramId,
    phoneNumber: contact.phone_number,
  });
  if (recorded > 0) {
    await ctx.reply(
      lang === 'am'
        ? 'እናመሰግናለን! ስልክ ቁጥርዎ ተቀብሏል። መግባቱን ለመጨረስ ወደ Friends Bingo ይመለሱ።'
        : 'Thanks! Your number was received. Return to Friends Bingo to finish signing in.',
      { reply_markup: { remove_keyboard: true } },
    );
    return;
  }

  const result = await accountService.registerOrLinkFromContact({
    telegramId,
    phoneNumber: contact.phone_number,
    firstName: ctx.from?.first_name,
    lastName: ctx.from?.last_name,
    username: ctx.from?.username,
  });

  if (result.outcome === 'invalid_phone') {
    await ctx.reply(
      lang === 'am'
        ? '❌ የኢትዮ ቴሌኮም ስልክ ቁጥር (09…) ብቻ ይደገፋል።'
        : '❌ Only Ethio Telecom (09…) phone numbers are supported.',
      { reply_markup: { remove_keyboard: true } },
    );
    return;
  }

  if (result.outcome === 'blocked') {
    await replyBlockedUser(ctx, lang, result.blockReason);
    return;
  }

  if (result.outcome === 'phone_taken') {
    await ctx.reply(
      lang === 'am'
        ? '❌ ይህ ስልክ ቁጥር ከሌላ የቴሌግራም መለያ ጋር ተገናኝቷል።'
        : '❌ This phone number is already linked to another Telegram account.',
      { reply_markup: { remove_keyboard: true } },
    );
    return;
  }

  const confirmationText =
    result.outcome === 'already_registered'
      ? lang === 'am'
        ? `✅ አስቀድመው ተመዝግበዋል! ቀሪ ሂሳብ: <b>${result.balance} ETB</b>`
        : `✅ Already registered! Balance: <b>${result.balance} ETB</b>`
      : result.outcome === 'linked'
        ? lang === 'am'
          ? `✅ መለያዎ ተገናኝቷል! ቀሪ ሂሳብ: <b>${result.balance} ETB</b>`
          : `✅ Registered &amp; linked! Balance: <b>${result.balance} ETB</b>`
        : lang === 'am'
          ? `✅ ተመዝግበዋል! ቀሪ ሂሳብ: <b>${result.balance} ETB</b>`
          : `✅ Registered! Balance: <b>${result.balance} ETB</b>`;

  await ctx.reply(confirmationText, {
    parse_mode: 'HTML',
    reply_markup: { remove_keyboard: true },
  });

  const playPrompt =
    lang === 'am'
      ? '🎮 ጨዋታ ለመጀመር ከታች ያለውን ቁልፍ ይጫኑ።'
      : '🎮 Tap below whenever you are ready to play!';
  await ctx.reply(playPrompt, {
    reply_markup: getPlayKeyboard(miniappUrl, undefined, lang),
  });
}
