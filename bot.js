process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

import 'dotenv/config';
import fs from 'fs';
import { Bot } from '@maxhub/max-bot-api';

const botToken = process.env.BOT_TOKEN;
const yandexToken = process.env.YANDEX_DISK_TOKEN;

if (!botToken || !yandexToken) {
  throw new Error('Проверьте BOT_TOKEN и YANDEX_DISK_TOKEN в файле .env');
}

// Загружаем настройки из config.json
const config = JSON.parse(fs.readFileSync('./config.json', 'utf-8'));
const WATCH_PATH = config.watchPath === '/' ? '' : config.watchPath.replace(/\/$/, '');

// Базовый URL для запросов к API мессенджера MAX
const MAX_API_BASE = 'https://platform-api2.max.ru';

const bot = new Bot(botToken);

// Хранилище путей всех объектов, чтобы не слать дубли
const knownItems = new Set();
let isFirstRun = true;

/**
 * Вспомогательная функция для ожидания (паузы)
 */
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Скачивает файл с Яндекс Диска во временный буфер в оперативной памяти
 */
async function downloadFileToBuffer(diskPath) {
  try {
    const downloadUrlObj = `https://cloud-api.yandex.net/v1/disk/resources/download?path=${encodeURIComponent(diskPath)}`;
    const response = await fetch(downloadUrlObj, {
      headers: { 'Authorization': `OAuth ${yandexToken}` }
    });

    if (!response.ok) return null;

    const { href } = await response.json();
    const fileResponse = await fetch(href);
    
    if (!fileResponse.ok) return null;
    
    const arrayBuffer = await fileResponse.arrayBuffer();
    return Buffer.from(arrayBuffer);
  } catch (error) {
    console.error(`Ошибка при скачивании файла ${diskPath}:`, error.message);
    return null;
  }
}

/**
 * Загрузка видео согласно официальной документации MAX API (2026)
 * Возвращает токен, полученный на Шаге 1 регистрации
 */
async function uploadVideoToMaxPlatform(fileBuffer, fileName) {
  try {
    console.log(`[MAX API] Шаг 1: Регистрируем загрузку видео (type=video)...`);
    
    // 1. Делаем POST на /uploads и получаем И ссылку на CDN, И токен вложения одновременно
    const uploadRegResponse = await fetch(`${MAX_API_BASE}/uploads?type=video`, {
      method: 'POST',
      headers: {
        'Authorization': botToken,
        'Accept': 'application/json'
      }
    });

    if (!uploadRegResponse.ok) {
      const errText = await uploadRegResponse.text();
      console.error(`[MAX API] Ошибка регистрации uploads: ${errText}`);
      return null;
    }

    const regData = await uploadRegResponse.json();
    const uploadUrl = regData.url;
    const videoToken = regData.token; // Берем токен именно отсюда

    if (!uploadUrl || !videoToken) {
      console.error(`[MAX API] Сервер не вернул url или token на Шаге 1`, regData);
      return null;
    }

    console.log(`[MAX API] Шаг 2: Отправляем файл методом Multipart Form Data...`);

    // 2. Собираем форму для отправки на распределенный CDN хост (vu.okcdn.ru)
    const formData = new FormData();
    const file = new File([fileBuffer], fileName, { type: 'video/mp4' });
    formData.append('data', file);

    const uploadFileResponse = await fetch(uploadUrl, {
      method: 'POST',
      body: formData
    });

    if (!uploadFileResponse.ok) {
      const responseErrorText = await uploadFileResponse.text();
      console.error(`[MAX API] Ошибка при передаче файла на CDN: ${responseErrorText}`);
      return null;
    }

    const cdnResult = await uploadFileResponse.text();
    console.log(`[MAX API] CDN сервер вернул ответ: ${cdnResult.trim()}`); 
    // Ожидаемый ответ от okcdn: <retval>1</retval>, сигнализирующий об успешном приеме в очередь

    // Возвращаем токен, который выдала платформа MAX на первом шаге
    return videoToken;

  } catch (error) {
    console.error('Критическая ошибка при обработке видео:', error.message);
    return null;
  }
}

/**
 * Рекурсивная функция для сканирования структуры папок Яндекс Диска
 */
async function scanFolderRecursive(currentPath) {
  let foundItems = [];
  try {
    const url = `https://cloud-api.yandex.net/v1/disk/resources?path=${encodeURIComponent(currentPath || '/')}&limit=100`;
    const response = await fetch(url, {
      headers: { 'Authorization': `OAuth ${yandexToken}`, 'Accept': 'application/json' }
    });

    if (!response.ok) return [];

    const data = await response.json();
    const items = data._embedded?.items || [];

    for (const item of items) {
      foundItems.push(item);
      if (item.type === 'dir') {
        const subFolderItems = await scanFolderRecursive(item.path.replace('disk:', ''));
        foundItems = foundItems.concat(subFolderItems);
      }
    }
  } catch (error) {
    console.error(`Ошибка при сканировании пути ${currentPath}:`, error.message);
  }
  return foundItems;
}

/**
 * Основной цикл фонового мониторинга изменений
 */
async function checkUpdates() {
  try {
    console.log(`[${new Date().toLocaleTimeString()}] Проверка изменений в папке: ${WATCH_PATH || '/'}`);
    const currentItems = await scanFolderRecursive(WATCH_PATH);

    for (const item of currentItems) {
      const itemPath = item.path;

      if (!knownItems.has(itemPath)) {
        knownItems.add(itemPath);

        // На первом запуске только наполняем кэш существующих файлов
        if (isFirstRun) continue;

        const cleanPath = itemPath.replace('disk:', '');
        const isDir = item.type === 'dir';
        const isMp4Video = !isDir && item.name.toLowerCase().endsWith('.mp4');

        if (isDir) {
          // Уведомление о создании новой папки
          const text = `📁 *Создана новая папка!*\n📌 Путь: ${cleanPath}\n📅 Обнаружено: ${new Date().toLocaleString('ru-RU')}`;
          await bot.api.sendMessageToUser(config.notifyUserId, text);
        } 
        else if (isMp4Video) {
          console.log(`Найдено новое видео: ${item.name}. Загрузка...`);
          
          const infoText = `🎬 *Обнаружено новое видео!*\n🗂️ Имя: ${item.name}\n📌 Путь: ${cleanPath}\n⏳ Загружаю файл в мессенджер, подождите...`;
          await bot.api.sendMessageToUser(config.notifyUserId, infoText);

          // Скачиваем во внутренний буфер
          const videoBuffer = await downloadFileToBuffer(item.path);
          
          if (videoBuffer) {
            // Отправляем на сервера MAX по официальной схеме
            const videoToken = await uploadVideoToMaxPlatform(videoBuffer, item.name);
            
            if (videoToken) {
              // Даем серверам Одноклассников/MAX пару секунд на обработку и индексацию видеоконтента
              console.log(`Ждем обработки видео кодеками MAX...`);
              await delay(4500);

              const baseText = `🎬 *Новое видео успешно загружено!*\n🗂️ Имя: ${item.name}\n📌 Путь: ${cleanPath}`;

              // Публикуем сообщение со встроенным нативным плеером
              await bot.api.sendMessageToUser(config.notifyUserId, baseText, {
                attachments: [
                  {
                    type: 'video',
                    payload: {
                      token: videoToken
                    }
                  }
                ]
              });
              console.log(`Видео ${item.name} успешно отправлено во вложении.`);
            } else {
              await bot.api.sendMessageToUser(config.notifyUserId, `❌ Ошибка: Не удалось сгенерировать медиа-токен MAX для видео ${item.name}`);
            }
          } else {
            await bot.api.sendMessageToUser(config.notifyUserId, `❌ Ошибка: Не удалось скачать файл ${item.name} с Яндекс Диска.`);
          }
        } 
        else {
          // Уведомление обо всех остальных обычных файлах
          const text = `📄 *Загружен новый файл!*\n🗂️ Имя: ${item.name}\n📌 Путь: ${cleanPath}\n📅 Обнаружено: ${new Date().toLocaleString('ru-RU')}`;
          await bot.api.sendMessageToUser(config.notifyUserId, text);
        }
      }
    }

    if (isFirstRun) {
      isFirstRun = false;
      console.log(`✅ База данных инициализирована. Запомнили объектов: ${knownItems.size}. Мониторинг запущен.`);
    }

  } catch (error) {
    console.error('Ошибка в цикле мониторинга:', error.message);
  }
}

// Стартуем бота
bot.start();
console.log('Бот фонового мониторинга Яндекс Диска (MAX API 2026) успешно запущен.');

// Первый моментальный запуск и последующий интервал раз в минуту
checkUpdates();
setInterval(checkUpdates, 60000);