process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

import 'dotenv/config';
import { Bot } from '@maxhub/max-bot-api';

const botToken = process.env.BOT_TOKEN;

if (!botToken) {
  throw new Error('BOT_TOKEN не указан в .env');
}

const bot = new Bot(botToken);

// Эхо-обработчик - отвечает тем же текстом
bot.on('message_created', async (ctx) => {
  const text = ctx.message.body.text || '';
  const userId = ctx.message.sender.user_id;
  
  // Если есть текст - отвечаем им же
  if (text) {
    await bot.api.sendMessageToUser(userId, `Эхо: ${text}`);
    console.log(`Эхо для ${userId}: ${text}`);
  }
});

// Запуск бота
bot.start();
console.log('Echo-бот запущен.');