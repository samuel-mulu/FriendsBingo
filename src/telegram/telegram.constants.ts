export const TELEGRAM_BOT_TOKEN_KEY = 'TELEGRAM_BOT_TOKEN';
export const TELEGRAM_BOT_USERNAME_KEY = 'TELEGRAM_BOT_USERNAME';
export const TELEGRAM_WEBHOOK_SECRET_KEY = 'TELEGRAM_WEBHOOK_SECRET';
export const TELEGRAM_MINIAPP_URL_KEY = 'TELEGRAM_MINIAPP_URL';
export const TELEGRAM_BOT_POLLING_KEY = 'TELEGRAM_BOT_POLLING';

export const BOT_CALLBACK_QUERIES = {
  PLAY: 'cmd_play',
  REGISTER: 'cmd_register',
  BALANCE: 'cmd_balance',
  INSTRUCTIONS: 'cmd_instructions',
  LANGUAGE: 'cmd_language',
  SET_LANGUAGE_AM: 'lang_am',
  SET_LANGUAGE_EN: 'lang_en',
} as const;

/**
 * Bot commands registered with Telegram Bot API (English).
 * Exposes play, balance, instructions, register, and language.
 */
export const TELEGRAM_BOT_COMMANDS_EN = [
  { command: 'play', description: 'Play 🎮' },
  { command: 'balance', description: 'My balance' },
  { command: 'instructions', description: 'Instruction' },
  { command: 'register', description: 'Register' },
  { command: 'language', description: 'Language (ቋንቋ)' },
] as const;

/**
 * Bot commands registered with Telegram Bot API (Amharic).
 * Exposes play, balance, instructions, register, and language.
 */
export const TELEGRAM_BOT_COMMANDS_AM = [
  { command: 'play', description: 'ተጫወት 🎮' },
  { command: 'balance', description: 'የእኔ ቀሪ ሂሳብ' },
  { command: 'instructions', description: 'መመሪያ' },
  { command: 'register', description: 'ተመዝገብ' },
  { command: 'language', description: 'ቋንቋ / Language' },
] as const;
