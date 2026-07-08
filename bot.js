process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

import 'dotenv/config';
import fs from 'fs';
import { Bot } from '@maxhub/max-bot-api';

const botToken = process.env.BOT_TOKEN;
const yandexToken = process.env.YANDEX_DISK_TOKEN;

if (!botToken || !yandexToken) {
  throw new Error('Проверьте BOT_TOKEN и YANDEX_DISK_TOKEN в файле .env');
}

// Загружаем настройки пути и ID получателя
const config = JSON.parse(fs.readFileSync('./config.json', 'utf-8'));
// Приводим путь к единому стандарту без лишних слэшей на конце
const WATCH_PATH = config.watchPath === '/' ? '' : config.watchPath.replace(/\/$/, '');

const bot = new Bot(botToken);

// Хранилище путей всех объектов (файлов и папок), чтобы знать, что мы уже видели
const knownItems = new Set();
let isFirstRun = true;

/**
 * Рекурсивная функция для сканирования папки и всех её подпапок
 * @param {string} currentPath - текущий путь на Яндекс Диске
 */
async function scanFolderRecursive(currentPath) {
  let foundItems = [];
  try {
    // Запрашиваем содержимое папки (лимит 100 элементов для простоты)
    const url = `https://cloud-api.yandex.net/v1/disk/resources?path=${encodeURIComponent(currentPath || '/')}&limit=100`;
    const response = await fetch(url, {
      headers: {
        'Authorization': `OAuth ${yandexToken}`,
        'Accept': 'application/json'
      }
    });

    if (!response.ok) {
      console.error(`Не удалось отсканировать путь ${currentPath || '/'}: ${response.statusText}`);
      return [];
    }

    const data = await response.json();
    const items = data._embedded?.items || [];

    for (const item of items) {
      foundItems.push(item);
      // Если это папка, заходим внутрь неё и сканируем рекурсивно
      if (item.type === 'dir') {
        const subFolderItems = await scanFolderRecursive(item.path.replace('disk:', ''));
        foundItems = foundItems.concat(subFolderItems);
      }
    }
  } catch (error) {
    console.error(`Ошибка при сканировании пути ${currentPath}:`, error);
  }
  return foundItems;
}

/**
 * Основная функция проверки обновлений
 */
async function checkUpdates() {
  try {
    console.log(`[${new Date().toLocaleTimeString()}] Сканирую папку: ${WATCH_PATH || '/'}`);
    
    // Получаем абсолютно все файлы и папки внутри указанного пути
    const currentItems = await scanFolderRecursive(WATCH_PATH);

    for (const item of currentItems) {
      const itemPath = item.path;

      // Если мы этот объект (файл или папку) видим впервые
      if (!knownItems.has(itemPath)) {
        knownItems.add(itemPath);

        // При самом первом запуске просто строим карту файлов, уведомления не шлем
        if (isFirstRun) continue;

        const cleanPath = itemPath.replace('disk:', '');
        const isDir = item.type === 'dir';

        // Формируем строго текстовое уведомление
        let notificationText = '';
        if (isDir) {
          notificationText = `📁 *Создана новая папка!*\n📌 Путь: ${cleanPath}\n📅 Обнаружено: ${new Date().toLocaleString('ru-RU')}`;
        } else {
          notificationText = `📄 *Загружен новый файл!*\n🗂️ Имя: ${item.name}\n📌 Путь: ${cleanPath}\n📅 Обнаружено: ${new Date().toLocaleString('ru-RU')}`;
        }

        // Отправляем обычный текст в MAX
        await bot.api.sendMessageToUser(config.notifyUserId, notificationText);
        console.log(`Отправлено уведомление о: ${cleanPath}`);
      }
    }

    if (isFirstRun) {
      isFirstRun = false;
      console.log(`✅ База данных инициализирована. Успешно запомнили ${knownItems.size} объектов. Слежка запущена.`);
    }

  } catch (error) {
    console.error('Ошибка в цикле мониторинга:', error);
  }
}

// Запуск бота
bot.start();
console.log('Бот запущен в режиме чистого текстового мониторинга.');

// Первичная проверка при старте
checkUpdates();

// Каждую 0.5 минуту (30000 мс) проверяем изменения
setInterval(checkUpdates, 30000);