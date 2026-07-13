//Для запуска без сертификата
//process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

import 'dotenv/config';
import fs from 'fs';
import { Bot } from '@maxhub/max-bot-api';
import Database from 'better-sqlite3'; 

import { PNG } from 'pngjs';
import jpeg from 'jpeg-js';
import pixelmatch from 'pixelmatch';

// ============================================================================
// МОДУЛЬ ЛОГИРОВАНИЯ В ФАЙЛ И КОНСОЛЬ
// ============================================================================
const LOG_FILE_PATH = './app.log';

/**
 * Универсальная функция для логирования событий с меткой времени по МСК.
 * @param {string} message - Текст лога
 * @param {boolean} isError - Флаг, является ли сообщение ошибкой
 */
function log(message, isError = false) {
  // Получаем текущую дату и время строго по московскому часовому поясу
  const mskFormatter = new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Moscow',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  });

  // Преобразуем в привычный формат: ДД.ММ.ГГГГ, ЧЧ:ММ:СС
  const timestamp = mskFormatter.format(new Date()); 
  const logLine = `[${timestamp}] ${isError ? '🔴 ERROR:' : 'ℹ️ INFO:'} ${message}\n`;

  fs.appendFile(LOG_FILE_PATH, logLine, 'utf-8', (err) => {
    if (err) console.error(`Не удалось записать лог в файл: ${err.message}`);
  });

  if (isError) {
    console.error(message);
  } else {
    console.log(message);
  }
}

// ============================================================================
// ИНИЦИАЛИЗАЦИЯ И КОНФИГУРАЦИЯ
// ============================================================================
const botToken = process.env.BOT_TOKEN;
const yandexToken = process.env.YANDEX_DISK_TOKEN;

if (!botToken || !yandexToken) {
  const errText = 'Проверьте BOT_TOKEN и YANDEX_DISK_TOKEN в файле .env';
  log(errText, true);
  throw new Error(errText);
}

const config = JSON.parse(fs.readFileSync('./config.json', 'utf-8'));

const WATCH_PATHS = (config.watchPaths || []).map(p => p === '/' ? '' : p.replace(/\/$/, ''));
const MAX_API_BASE = 'https://platform-api2.max.ru';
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

db.prepare(`
  CREATE TABLE IF NOT EXISTS subscribers (
    user_id TEXT PRIMARY KEY,
    subscribed_at TEXT
  )
`).run();

async function broadcastMessage(text, options = {}) {
  try {
    const rows = db.prepare('SELECT user_id FROM subscribers').all();
    
    if (rows.length === 0) {
      log('[РАССЫЛКА] Нет активных подписчиков в базе данных.');
      return;
    }

    for (const row of rows) {
      try {
        await bot.api.sendMessageToUser(row.user_id, text, options);
        // ЛОГ: Успешная отправка сообщения/медиа пользователю
        const contentType = options.attachments ? `медиа (${options.attachments[0].type})` : 'текст';
        log(`[РАССЫЛКА] Уведомление [${contentType}] успешно отправлено пользователю ${row.user_id}`);
      } catch (err) {
        log(`[РАССЫЛКА] Не удалось отправить сообщение пользователю ${row.user_id}: ${err.message}`, true);
      }
    }
  } catch (error) {
    log(`Ошибка при генерации массовой рассылки: ${error.message}`, true);
  }
}

// ============================================================================
// ОБРАБОТЧИК КОМАНД БОТА
// ============================================================================
bot.on('message_created', async (ctx) => {
  const msg = ctx.message;
  if (!msg || !msg.sender || !msg.body) return;

  const senderId = msg.sender.user_id; 
  const text = (msg.body.text || '').trim(); 

  try {
    if (text.startsWith('/подписка')) {
      const parts = text.split(/\s+/);
      const password = parts[1]; 

      if (!password) {
        return ctx.reply('❌ Ошибка! Введите команду вместе с паролем через пробел.\nПример: `/подписка ваш_пароль`');
      }

      if (password !== SECRET_PASSWORD) {
        return ctx.reply('❌ Неверный пароль. Доступ к уведомлениям мониторинга запрещен.');
      }

      const stmt = db.prepare('INSERT OR IGNORE INTO subscribers (user_id, subscribed_at) VALUES (?, ?)');
      const info = stmt.run(senderId.toString(), new Date().toISOString());

      if (info.changes > 0) {
        log(`[БД] Добавлен новый подписчик: ${senderId} (${msg.sender.first_name || 'Без имени'})`);
        return ctx.reply('✅ Успешно! Вы подписались на уведомления мониторинга Яндекс Диска.');
      } else {
        return ctx.reply('ℹ️ Вы уже подписаны на уведомления.');
      }
    }

    if (text === '/отписка') {
      const stmt = db.prepare('DELETE FROM subscribers WHERE user_id = ?');
      const info = stmt.run(senderId.toString());

      if (info.changes > 0) {
        log(`[БД] Пользователь отписался: ${senderId}`);
        return ctx.reply('❌ Вы отписались от уведомлений мониторинга.');
      } else {
        return ctx.reply('ℹ️ Вы не были подписаны на уведомления.');
      }
    }

  } catch (handlerError) {
    log(`Ошибка внутри обработчика команд MAX: ${handlerError.message}`, true);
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
      return { width: rawImageData.width, height: rawImageData.height, data: rawImageData.data };
    }
  } catch (e) {
    log(`Ошибка декодирования изображения: ${e.message}`, true);
    return null;
  }
}

async function checkPhotoChanges() {
  const photoPath = config.trackPhotoPath;
  if (!photoPath) return;

  try {
    log(`[МОНИТОРИНГ ФОТО] Проверяю файл: ${photoPath}`);
    const currentBuffer = await downloadFileToBuffer(photoPath);
    if (!currentBuffer) {
      log(`[МОНИТОРИНГ ФОТО] Файл не найден или не удалось скачать.`);
      return;
    }

    const isPng = photoPath.toLowerCase().endsWith('.png');
    const currentImg = decodeImage(currentBuffer, isPng);
    if (!currentImg) return;

    if (!previousPhotoBuffer) {
      previousPhotoBuffer = currentImg.data;
      previousPhotoDimensions = { width: currentImg.width, height: currentImg.height };
      log(`[МОНИТОРИНГ ФОТО] Базовое изображение успешно сохранено в память.`);
      return;
    }

    if (currentImg.width !== previousPhotoDimensions.width || currentImg.height !== previousPhotoDimensions.height) {
      log(`[МОНИТОРИНГ ФОТО] Изменилось разрешение картинки (${previousPhotoDimensions.width}x${previousPhotoDimensions.height} -> ${currentImg.width}x${currentImg.height}). Фиксируем 100% изменение.`);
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
    
    // ЛОГ: На сколько процентов изменилось фото на текущей итерации
    log(`[МОНИТОРИНГ ФОТО] Результат сравнения: файл изменился на ${diffPercent.toFixed(2)}%`);

    const targetThreshold = parseFloat(config.changeThresholdPercent || 10);
    previousPhotoBuffer = currentImg.data;

    if (diffPercent >= targetThreshold) {
      log(`[МОНИТОРИНГ ФОТО] Порог в ${targetThreshold}% превышен! Подготовка к отправке...`);
      await sendPhotoAlert(currentBuffer, photoPath, diffPercent);
    } else {
      log(`[МОНИТОРИНГ ФОТО] Изменения ниже порога (${diffPercent.toFixed(2)}% < ${targetThreshold}%). Уведомление не отправляется.`);
    }
  } catch (error) {
    log(`Ошибка в модуле проверки фото: ${error.message}`, true);
  }
}

async function sendPhotoAlert(imageBuffer, diskPath, diffPercent) {
  try {
    log(`[MAX API Фото] Шаг 1: Регистрируем загрузку изображения...`);
    const uploadRegResponse = await fetch(`${MAX_API_BASE}/uploads?type=image`, {
      method: 'POST',
      headers: { 'Authorization': botToken, 'Accept': 'application/json' }
    });

    if (!uploadRegResponse.ok) return;
    const regData = await uploadRegResponse.json();
    const uploadUrl = regData.url;
    if (!uploadUrl) return;

    log(`[MAX API Фото] Шаг 2: Отправляем файл...`);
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
    
    log(`[МОНИТОРИНГ ФОТО] Инициирую рассылку измененного фото (${diffPercent.toFixed(1)}%) для подписчиков.`);
    await broadcastMessage(text, {
      attachments: [{ type: 'image', payload: { token: imageToken } }]
    });
  } catch (e) {
    log(`Критическая ошибка во время отправки фото: ${e.message}`, true);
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
    log(`Ошибка при сканировании пути ${currentPath}: ${error.message}`, true);
  }
  return foundItems;
}

async function checkUpdates() {
  try {
    log('Запуск сканирования директорий...');
    
    let currentItems = [];
    for (const path of WATCH_PATHS) {
      log(` -> Проверка изменений в ветке: ${path || '/'}`);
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
          // ЛОГ: Создана папка
          log(`[ДИСК] Создана новая папка: ${cleanPath}`);
          const text = `📁 *Создана новая папка!*\n📌 Путь: ${cleanPath}\n📅 Обнаружено: ${new Date().toLocaleString('ru-RU')}`;
          await broadcastMessage(text);
        } 
        else if (isMp4Video) {
          // ЛОГ: Найдено новое видео
          log(`[ДИСК] Добавлено новое видео: ${cleanPath}. Начинаю обработку и отправку.`);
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
          // ЛОГ: Добавлен новый файл
          log(`[ДИСК] Загружен новый файл: ${cleanPath}`);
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
          // ЛОГ: Изменено видео
          log(`[ДИСК] Обновлено существующее видео: ${cleanPath}. Перезагружаю новую версию.`);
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
          // ЛОГ: Изменен обычный файл
          log(`[ДИСК] Изменено содержимое файла: ${cleanPath}`);
          const text = `📝 *Изменено содержимое файла!*\n🗂️ Имя: ${item.name}\n📌 Путь: ${cleanPath}\n📅 Изменение зафиксировано: ${new Date().toLocaleString('ru-RU')}`;
          await broadcastMessage(text);
        }
      }
    }

    if (isFirstRun) {
      isFirstRun = false;
      log(`✅ База данных инициализирована. Запомнили объектов: ${knownItems.size}. Мониторинг запущен.`);
    }

  } catch (error) {
    log(`Ошибка в цикле мониторинга: ${error.message}`, true);
  }
}

// ============================================================================
// ЗАПУСК БОТА И ДИНАМИЧЕСКИХ ТАЙМЕРОВ
// ============================================================================
bot.start();

const updatesIntervalMs = parseInt(config.checkUpdatesIntervalSec || 60, 10) * 1000;
const photoIntervalMs = parseInt(config.checkPhotoIntervalSec || 30, 10) * 1000;

log(`Бот фонового мониторинга Яндекс Диска (MAX API 2026) запущен.`);
log(`Интервал проверки директорий: ${updatesIntervalMs / 1000} сек.`);
log(`Интервал проверки фото: ${photoIntervalMs / 1000} сек.`);

checkUpdates();
checkPhotoChanges();

setInterval(checkUpdates, updatesIntervalMs);
setInterval(checkPhotoChanges, photoIntervalMs);