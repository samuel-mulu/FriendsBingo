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
} as const;

/**
 * Bot commands registered with Telegram Bot API (English).
 * Exposes only play, balance, instructions, and register.
 */
export const TELEGRAM_BOT_COMMANDS_EN = [
  { command: 'play', description: 'Play 🎮' },
  { command: 'balance', description: 'My balance' },
  { command: 'instructions', description: 'Instruction' },
  { command: 'register', description: 'Register' },
] as const;

/**
 * Bot commands registered with Telegram Bot API (Amharic).
 * Exposes only play, balance, instructions, and register.
 */
export const TELEGRAM_BOT_COMMANDS_AM = [
  { command: 'play', description: 'ተጫወት 🎮' },
  { command: 'balance', description: 'የእኔ ቀሪ ሂሳብ' },
  { command: 'instructions', description: 'መመሪያ' },
  { command: 'register', description: 'ተመዝገብ' },
] as const;
