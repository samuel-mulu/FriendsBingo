import { Context } from 'grammy';
import type { TelegramAccountService } from '../telegram-account.service';
import { getPlayKeyboard } from '../keyboards/main-menu.keyboard';
import {
  escapeTelegramHtml,
  resolveTelegramBotLang,
  type TelegramBotLang,
} from '../telegram-formatting.util';
import { promptShareContact, replyBlockedUser } from './register.command';

export async function handleBalanceCommand(
  ctx: Context,
  accountService: TelegramAccountService,
  miniappUrl?: string,
  preferredLang?: TelegramBotLang,
): Promise<void> {
  const lang = preferredLang ?? resolveTelegramBotLang(undefined);
  const fromId = ctx.from?.id;

  if (!fromId) {
    await promptShareContact(ctx, lang, 'balance_unregistered');
    return;
  }

  const account = await accountService.getBalanceByTelegramId(String(fromId));
  if (!account) {
    await promptShareContact(ctx, lang, 'balance_unregistered');
    return;
  }

  if (account.status === 'BLOCKED') {
    await replyBlockedUser(ctx, lang, account.blockReason);
    return;
  }

  const safeName = escapeTelegramHtml(account.fullName);
  const safePhone = escapeTelegramHtml(account.maskedPhone);

  const lines: string[] =
    lang === 'am'
      ? [
          '💰 <b>የእኔ ቀሪ ሂሳብ</b>',
          `👤 ${safeName} (${safePhone})`,
          '',
          `• የሚገኝ ቀሪ ሂሳብ: <b>${account.balance} ETB</b>`,
        ]
      : [
          '💰 <b>My Balance</b>',
          `👤 ${safeName} (${safePhone})`,
          '',
          `• Available Balance: <b>${account.balance} ETB</b>`,
        ];

  if (Number(account.lockedBalance) > 0) {
    lines.push(
      lang === 'am'
        ? `• የታገደ (በማውጣት ላይ): <b>${account.lockedBalance} ETB</b>`
        : `• Locked (Pending Withdrawal): <b>${account.lockedBalance} ETB</b>`,
    );
    lines.push(
      lang === 'am'
        ? `• ጠቅላላ ቀሪ ሂሳብ: <b>${account.totalBalance} ETB</b>`
        : `• Total Balance: <b>${account.totalBalance} ETB</b>`,
    );
  }

  if (account.bonusCartelaBalance > 0) {
    lines.push(
      lang === 'am'
        ? `• ነፃ ቦነስ ካርቴላ: <b>${account.bonusCartelaBalance}</b>`
        : `• Bonus Cartelas: <b>${account.bonusCartelaBalance}</b>`,
    );
  }

  if (account.bigGameTickets > 0) {
    lines.push(
      lang === 'am'
        ? `• የቢግ ጌም ቲኬቶች: <b>${account.bigGameTickets}</b>`
        : `• Big Game Tickets: <b>${account.bigGameTickets}</b>`,
    );
  }

  await ctx.reply(lines.join('\n'), {
    parse_mode: 'HTML',
    reply_markup: getPlayKeyboard(miniappUrl, undefined, lang),
  });
}
