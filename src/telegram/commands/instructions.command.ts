import { Context } from 'grammy';
import { getPlayKeyboard } from '../keyboards/main-menu.keyboard';
import {
  resolveTelegramBotLang,
  type TelegramBotLang,
} from '../telegram-formatting.util';

export async function handleInstructionsCommand(
  ctx: Context,
  miniappUrl?: string,
  preferredLang?: TelegramBotLang,
): Promise<void> {
  const lang = preferredLang ?? resolveTelegramBotLang(undefined);

  const text =
    lang === 'am'
      ? `📖 <b>እንዴት እንደሚጫወቱ (Friends Bingo)</b>

1️⃣ <b>ይመዝገቡ:</b> /register በመጫን ስልክ ቁጥርዎን (09…) ያጋሩ።
2️⃣ <b>ገንዘብ ያስገቡ:</b> ሚኒ አፑን ከፍተው በቴሌብር፣ ንግድ ባንክ፣ አዋሽ ወይም አቢሲኒያ ተቀማጭ ያድርጉ።
3️⃣ <b>ካርቴላ ይምረጡ:</b> ንቁ ጨዋታ ውስጥ ገብተው የሚፈልጉትን ካርቴላ ይመዝገቡ።
4️⃣ <b>ይጫወቱ እና ቢንጎ ይበሉ:</b> ቁጥሮች ሲጠሩ ምልክት ያድርጉና የማሸነፊያ ቅርጽ ሲሞላ <b>BINGO</b> ይጫኑ።
5️⃣ <b>ገንዘብ ያውጡ:</b> ያሸነፉትን ገንዘብ በWallet በኩል በቀላሉ ያውጡ።`
      : `📖 <b>How to Play Friends Bingo</b>

1️⃣ <b>Register:</b> Tap /register and share your Ethio Telecom (09…) phone number.
2️⃣ <b>Deposit:</b> Open the app and deposit via Telebirr, CBE, Awash, or BOA.
3️⃣ <b>Pick Cartelas:</b> Join an active game lobby and reserve your cartela(s).
4️⃣ <b>Play &amp; Claim Bingo:</b> Mark called numbers on your board and tap <b>BINGO</b> as soon as you complete the winning pattern.
5️⃣ <b>Withdraw:</b> Cash out your winnings anytime from the Wallet tab.`;

  await ctx.reply(text, {
    parse_mode: 'HTML',
    reply_markup: getPlayKeyboard(miniappUrl, undefined, lang),
  });
}
