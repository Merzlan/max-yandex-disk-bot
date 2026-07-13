process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

import 'dotenv/config';
import fs from 'fs';
import { Bot } from '@maxhub/max-bot-api';
import Database from 'better-sqlite3'; // Импортируем SQLite

import { PNG } from 'pngjs';
import jpeg from 'jpeg-js';
import pixelmatch from 'pixelmatch';

// ============================================================================
// ИНИЦИАЛИЗАЦИЯ И КОНФИГУРАЦИЯ
// ============================================================================
const botToken = process.env.BOT_TOKEN;
const yandexToken = process.env.YANDEX_DISK_TOKEN;

if (!botToken || !yandexToken) {
  throw new Error('Проверьте BOT_TOKEN и YANDEX_DISK_TOKEN в файле .env');
}

const config = JSON.parse(fs.readFileSync('./config.json', 'utf-8'));

// Читаем массив путей из config.json
const WATCH_PATHS = (config.watchPaths || []).map(p => p === '/' ? '' : p.replace(/\/$/, ''));
const MAX_API_BASE = 'https://platform-api2.max.ru';

// Задаем секретное слово для подписки (если в конфиге нет, будет дефолтное)
const SECRET_PASSWORD = config.subscribePassword || 'my_secret_pass_2026';

const bot = new Bot(botToken);

const knownItems = new Map(); 
let isFirstRun = true;

let previousPhotoBuffer = null;
let previousPhotoDimensions = null;

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// ============================================================================
// ИНИЦИАЛИЗАЦИЯ БАЗЫ ДАННЫХ (SQLite)
// ============================================================================
const db = new Database('monitoring.db');

// Создаем таблицу подписчиков, если она еще не создана
db.prepare(`
  CREATE TABLE IF NOT EXISTS subscribers (
    user_id TEXT PRIMARY KEY,
    subscribed_at TEXT
  )
`).run();

/**
 * Вспомогательная функция для рассылки сообщений всем подписчикам из БД
 */
async function broadcastMessage(text, options = {}) {
  try {
    // Получаем список всех user_id из базы данных
    const rows = db.prepare('SELECT user_id FROM subscribers').all();
    
    if (rows.length === 0) {
      console.log('[РАССЫЛКА] Нет активных подписчиков в базе данных.');
      return;
    }

    for (const row of rows) {
      try {
        await bot.api.sendMessageToUser(row.user_id, text, options);
      } catch (err) {
        console.error(`[РАССЫЛКА] Не удалось отправить сообщение пользователю ${row.user_id}:`, err.message);
      }
    }
  } catch (error) {
    console.error('Ошибка при генерации массовой рассылки:', error.message);
  }
}

// ============================================================================
// ОБРАБОТЧИК КОМАНД БОТА
// ============================================================================
bot.on('message_created', async (ctx) => {
  const msg = ctx.message;
  
  // Безопасно проверяем структуру, чтобы ничего не упало
  if (!msg || !msg.sender || !msg.body) return;

  const senderId = msg.sender.user_id; // ID пользователя для БД
  const text = (msg.body.text || '').trim(); // Текст команды

  try {
    // ОБРАБОТКА КОМАНДЫ: /подписка [пароль]
    if (text.startsWith('/подписка')) {
      const parts = text.split(/\s+/);
      const password = parts[1]; // Пароль идет вторым аргументом через пробел

      if (!password) {
        return ctx.reply('❌ Ошибка! Введите команду вместе с паролем через пробел.\nПример: `/подписка ваш_пароль`');
      }

      if (password !== SECRET_PASSWORD) {
        return ctx.reply('❌ Неверный пароль. Доступ к уведомлениям мониторинга запрещен.');
      }

      // Записываем пользователя в БД (сохраняем senderId)
      const stmt = db.prepare('INSERT OR IGNORE INTO subscribers (user_id, subscribed_at) VALUES (?, ?)');
      const info = stmt.run(senderId.toString(), new Date().toISOString());

      if (info.changes > 0) {
        console.log(`[БД] Добавлен новый подписчик: ${senderId} (${msg.sender.first_name || 'Без имени'})`);
        return ctx.reply('✅ Успешно! Вы подписались на уведомления мониторинга Яндекс Диска.');
      } else {
        return ctx.reply('ℹ️ Вы уже подписаны на уведомления.');
      }
    }

    // ОБРАБОТКА КОМАНДЫ: /отписка
    if (text === '/отписка') {
      const stmt = db.prepare('DELETE FROM subscribers WHERE user_id = ?');
      const info = stmt.run(senderId.toString());

      if (info.changes > 0) {
        console.log(`[БД] Пользователь отписался: ${senderId}`);
        return ctx.reply('❌ Вы отписались от уведомлений мониторинга.');
      } else {
        return ctx.reply('ℹ️ Вы не были подписаны на уведомления.');
      }
    }

  } catch (handlerError) {
    console.error('🔴 Ошибка внутри обработчика команд MAX:', handlerError);
  }
});

// ============================================================================
// МОДУЛЬ ОБРАБОТКИ И МОНИТОРИНГА ФОТО
// ============================================================================
function decodeImage(buffer, isPng) {
  try {
    if (isPng) {
      return PNG.sync.read(buffer);
    } else {
      const rawImageData = jpeg.decode(buffer, { useTArray: true });
      return {
        width: rawImageData.width,
        height: rawImageData.height,
        data: rawImageData.data
      };
    }
  } catch (e) {
    console.error('Ошибка декодирования изображения:', e.message);
    return null;
  }
}

async function checkPhotoChanges() {
  const photoPath = config.trackPhotoPath;
  if (!photoPath) return;

  try {
    console.log(`[МОНИТОРИНГ ФОТО] Проверяю файл: ${photoPath}`);
    const currentBuffer = await downloadFileToBuffer(photoPath);
    if (!currentBuffer) {
      console.log(`[МОНИТОРИНГ ФОТО] Файл не найден или не удалось скачать.`);
      return;
    }

    const isPng = photoPath.toLowerCase().endsWith('.png');
    const currentImg = decodeImage(currentBuffer, isPng);
    if (!currentImg) return;

    if (!previousPhotoBuffer) {
      previousPhotoBuffer = currentImg.data;
      previousPhotoDimensions = { width: currentImg.width, height: currentImg.height };
      console.log(`[МОНИТОРИНГ ФОТО] Базовое изображение успешно сохранено в память.`);
      return;
    }

    if (currentImg.width !== previousPhotoDimensions.width || currentImg.height !== previousPhotoDimensions.height) {
      console.log(`[МОНИТОРИНГ ФОТО] Изменилось разрешение картинки. Считаем за 100% изменение.`);
      previousPhotoBuffer = currentImg.data;
      previousPhotoDimensions = { width: currentImg.width, height: currentImg.height };
      await sendPhotoAlert(currentBuffer, photoPath, 100);
      return;
    }

    const totalPixels = currentImg.width * currentImg.height;
    const diffBuffer = new Uint8Array(totalPixels * 4);

    const mismatchedPixels = pixelmatch(
      previousPhotoBuffer,
      currentImg.data,
      diffBuffer,
      currentImg.width,
      currentImg.height,
      { threshold: 0.1 }
    );

    const diffPercent = (mismatchedPixels / totalPixels) * 100;
    console.log(`[МОНИТОРИНГ ФОТО] Разница с прошлым кадром: ${diffPercent.toFixed(2)}%`);

    const targetThreshold = parseFloat(config.changeThresholdPercent || 10);

    previousPhotoBuffer = currentImg.data;

    if (diffPercent >= targetThreshold) {
      console.log(`[МОНИТОРИНГ ФОТО] Порог в ${targetThreshold}% превышен! Отправляю фото...`);
      await sendPhotoAlert(currentBuffer, photoPath, diffPercent);
    } else {
      console.log(`[МОНИТОРИНГ ФОТО] Изменения незначительны. База обновлена, жду следующий тик.`);
    }
  } catch (error) {
    console.error('Ошибка в модуле проверки фото:', error.message);
  }
}

async function sendPhotoAlert(imageBuffer, diskPath, diffPercent) {
  try {
    console.log(`[MAX API Фото] Шаг 1: Регистрируем загрузку изображения...`);
    const uploadRegResponse = await fetch(`${MAX_API_BASE}/uploads?type=image`, {
      method: 'POST',
      headers: { 'Authorization': botToken, 'Accept': 'application/json' }
    });

    if (!uploadRegResponse.ok) return;
    const regData = await uploadRegResponse.json();
    const uploadUrl = regData.url;
    if (!uploadUrl) return;

    console.log(`[MAX API Фото] Шаг 2: Отправляем файл...`);
    const formData = new FormData();
    const fileName = diskPath.split('/').pop() || 'photo.jpg';
    const isPng = fileName.toLowerCase().endsWith('.png');
    const mimeType = isPng ? 'image/png' : 'image/jpeg';
    
    const file = new File([imageBuffer], fileName, { type: mimeType });
    formData.append('data', file);

    const uploadFileResponse = await fetch(uploadUrl, { method: 'POST', body: formData });
    if (!uploadFileResponse.ok) return;

    const uploadResult = await uploadFileResponse.json();
    let imageToken = null;
    if (uploadResult && uploadResult.photos) {
      const keys = Object.keys(uploadResult.photos);
      if (keys.length > 0) imageToken = uploadResult.photos[keys[0]].token;
    }

    if (!imageToken) return;
    await delay(2000);

    const text = `📸 *Внимание! Изображение изменилось!*\n📌 Файл: \`${diskPath}\`\n📊 Процент изменений: *${diffPercent.toFixed(1)}%*`;
    
    await broadcastMessage(text, {
      attachments: [{ type: 'image', payload: { token: imageToken } }]
    });
  } catch (e) {
    console.error('🔴 Критическая ошибка во время отправки фото:', e.message);
  }
}

// ============================================================================
// МОДУЛЬ СКАЧИВАНИЯ И СКАНИРОВАНИЯ ЯНДЕКС ДИСКА
// ============================================================================
async function downloadFileToBuffer(diskPath) {
  try {
    const downloadUrlObj = `https://cloud-api.yandex.net/v1/disk/resources/download?path=${encodeURIComponent(diskPath)}`;
    const response = await fetch(downloadUrlObj, { headers: { 'Authorization': `OAuth ${yandexToken}` } });
    if (!response.ok) return null;

    const { href } = await response.json();
    const fileResponse = await fetch(href);
    if (!fileResponse.ok) return null;
    
    const arrayBuffer = await fileResponse.arrayBuffer();
    return Buffer.from(arrayBuffer);
  } catch (error) {
    return null;
  }
}

async function uploadVideoToMaxPlatform(fileBuffer, fileName) {
  try {
    const uploadRegResponse = await fetch(`${MAX_API_BASE}/uploads?type=video`, {
      method: 'POST',
      headers: { 'Authorization': botToken, 'Accept': 'application/json' }
    });

    if (!uploadRegResponse.ok) return null;
    const regData = await uploadRegResponse.json();
    const videoToken = regData.token;
    if (!regData.url || !videoToken) return null;

    const formData = new FormData();
    const file = new File([fileBuffer], fileName, { type: 'video/mp4' });
    formData.append('data', file);

    const uploadFileResponse = await fetch(regData.url, { method: 'POST', body: formData });
    if (!uploadFileResponse.ok) return null;

    return videoToken;
  } catch (error) {
    return null;
  }
}

async function scanFolderRecursive(currentPath) {
  let foundItems = [];
  try {
    const url = `https://cloud-api.yandex.net/v1/disk/resources?path=${encodeURIComponent(currentPath || '/')}&limit=100`;
    const response = await fetch(url, { headers: { 'Authorization': `OAuth ${yandexToken}`, 'Accept': 'application/json' } });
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
    console.log(`[${new Date().toLocaleTimeString()}] Запуск сканирования директорий...`);
    
    //Собираем файлы со всех указанных путей в одну общую кучу
    let currentItems = [];
    for (const path of WATCH_PATHS) {
      console.log(` -> Проверка изменений в ветке: ${path || '/'}`);
      const folderItems = await scanFolderRecursive(path);
      currentItems = currentItems.concat(folderItems);
    }

    for (const item of currentItems) {
      const itemPath = item.path;
      const cleanPath = itemPath.replace('disk:', '');
      const isDir = item.type === 'dir';
      
      const currentFileMarker = isDir ? item.modified : (item.md5 || item.modified);

      // СЛУЧАЙ 1: Новый объект
      if (!knownItems.has(itemPath)) {
        knownItems.set(itemPath, currentFileMarker);

        if (isFirstRun) continue;

        const isMp4Video = !isDir && item.name.toLowerCase().endsWith('.mp4');

        if (isDir) {
          const text = `📁 *Создана новая папка!*\n📌 Путь: ${cleanPath}\n📅 Обнаружено: ${new Date().toLocaleString('ru-RU')}`;
          await broadcastMessage(text);
        } 
        else if (isMp4Video) {
          console.log(`Найдено новое видео: ${item.name}. Загрузка...`);
          const infoText = `🎬 *Обнаружено новое видео!*\n🗂️ Имя: ${item.name}\n📌 Путь: ${cleanPath}\n⏳ Загружаю файл в мессенджер, подождите...`;
          await broadcastMessage(infoText);

          const videoBuffer = await downloadFileToBuffer(item.path);
          if (videoBuffer) {
            const videoToken = await uploadVideoToMaxPlatform(videoBuffer, item.name);
            if (videoToken) {
              await delay(4500);
              const baseText = `🎬 *Новое видео успешно загружено!*\n🗂️ Имя: ${item.name}\n📌 Путь: ${cleanPath}`;
              await broadcastMessage(baseText, {
                attachments: [{ type: 'video', payload: { token: videoToken } }]
              });
            }
          }
        } 
        else {
          const text = `📄 *Загружен новый файл!*\n🗂️ Имя: ${item.name}\n📌 Путь: ${cleanPath}\n📅 Обнаружено: ${new Date().toLocaleString('ru-RU')}`;
          await broadcastMessage(text);
        }
      } 
      // СЛУЧАЙ 2: Изменение объекта
      else if (knownItems.get(itemPath) !== currentFileMarker) {
        knownItems.set(itemPath, currentFileMarker);

        if (isFirstRun) continue;

        if (isDir) continue; 

        const isMp4Video = item.name.toLowerCase().endsWith('.mp4');

        if (isMp4Video) {
          const infoText = `🔄 *Обновлено существующее видео!*\n🗂️ Имя: ${item.name}\n📌 Путь: ${cleanPath}\n⏳ Перезагружаю обновленную версию...`;
          await broadcastMessage(infoText);

          const videoBuffer = await downloadFileToBuffer(item.path);
          if (videoBuffer) {
            const videoToken = await uploadVideoToMaxPlatform(videoBuffer, item.name);
            if (videoToken) {
              await delay(4500);
              const baseText = `🎬 *Обновленное видео успешно загружено!*\n🗂️ Имя: ${item.name}\n📌 Путь: ${cleanPath}`;
              await broadcastMessage(baseText, {
                attachments: [{ type: 'video', payload: { token: videoToken } }]
              });
            }
          }
        } else {
          const text = `📝 *Изменено содержимое файла!*\n🗂️ Имя: ${item.name}\n📌 Путь: ${cleanPath}\n📅 Изменение зафиксировано: ${new Date().toLocaleString('ru-RU')}`;
          await broadcastMessage(text);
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

// ============================================================================
// ЗАПУСК БОТА И ДИНАМИЧЕСКИХ ТАЙМЕРОВ
// ============================================================================
bot.start();

// Высчитываем миллисекунды из секунд в конфиге (с фоллбеками на 60 и 30 сек)
const updatesIntervalMs = parseInt(config.checkUpdatesIntervalSec || 60, 10) * 1000;
const photoIntervalMs = parseInt(config.checkPhotoIntervalSec || 30, 10) * 1000;

console.log(`Бот фонового мониторинга Яндекс Диска (MAX API 2026) запущен.`);
console.log(`Интервал проверки директорий: ${updatesIntervalMs / 1000} сек.`);
console.log(`Интервал проверки фото: ${photoIntervalMs / 1000} сек.`);

// Первый запуск
checkUpdates();
checkPhotoChanges();

// Установка динамических интервалов
setInterval(checkUpdates, updatesIntervalMs);
setInterval(checkPhotoChanges, photoIntervalMs);