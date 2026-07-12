process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

import 'dotenv/config';
import fs from 'fs';
import { Bot } from '@maxhub/max-bot-api';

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
const WATCH_PATH = config.watchPath === '/' ? '' : config.watchPath.replace(/\/$/, '');
const MAX_API_BASE = 'https://platform-api2.max.ru';

const bot = new Bot(botToken);

// ИСПРАВЛЕНО: Вместо Set теперь используем Map, чтобы хранить пары "путь: хэш_файла"
const knownItems = new Map(); 
let isFirstRun = true;

let previousPhotoBuffer = null;
let previousPhotoDimensions = null;

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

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
    await bot.api.sendMessageToUser(config.notifyUserId, text, {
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
    console.log(`[${new Date().toLocaleTimeString()}] Проверка изменений в папке: ${WATCH_PATH || '/'}`);
    const currentItems = await scanFolderRecursive(WATCH_PATH);

    for (const item of currentItems) {
      const itemPath = item.path;
      const cleanPath = itemPath.replace('disk:', '');
      const isDir = item.type === 'dir';
      
      //У папок берем дату модификации, у файлов —  MD5 хэш содержимого
      const currentFileMarker = isDir ? item.modified : (item.md5 || item.modified);

      // СЛУЧАЙ 1: Файла вообще не было в кэше (Новый объект)
      if (!knownItems.has(itemPath)) {
        knownItems.set(itemPath, currentFileMarker);

        if (isFirstRun) continue; // Пропускаем отправку уведомлений при первом старте

        const isMp4Video = !isDir && item.name.toLowerCase().endsWith('.mp4');

        if (isDir) {
          const text = `📁 *Создана новая папка!*\n📌 Путь: ${cleanPath}\n📅 Обнаружено: ${new Date().toLocaleString('ru-RU')}`;
          await bot.api.sendMessageToUser(config.notifyUserId, text);
        } 
        else if (isMp4Video) {
          console.log(`Найдено новое видео: ${item.name}. Загрузка...`);
          const infoText = `🎬 *Обнаружено новое видео!*\n🗂️ Имя: ${item.name}\n📌 Путь: ${cleanPath}\n⏳ Загружаю файл в мессенджер, подождите...`;
          await bot.api.sendMessageToUser(config.notifyUserId, infoText);

          const videoBuffer = await downloadFileToBuffer(item.path);
          if (videoBuffer) {
            const videoToken = await uploadVideoToMaxPlatform(videoBuffer, item.name);
            if (videoToken) {
              await delay(4500);
              const baseText = `🎬 *Новое видео успешно загружено!*\n🗂️ Имя: ${item.name}\n📌 Путь: ${cleanPath}`;
              await bot.api.sendMessageToUser(config.notifyUserId, baseText, {
                attachments: [{ type: 'video', payload: { token: videoToken } }]
              });
            }
          }
        } 
        else {
          const text = `📄 *Загружен новый файл!*\n🗂️ Имя: ${item.name}\n📌 Путь: ${cleanPath}\n📅 Обнаружено: ${new Date().toLocaleString('ru-RU')}`;
          await bot.api.sendMessageToUser(config.notifyUserId, text);
        }
      } 
      // СЛУЧАЙ 2: Файл уже был в базе, но его маркер (MD5 или дата) изменился
      else if (knownItems.get(itemPath) !== currentFileMarker) {
        // Обновляем маркер в кэше, чтобы не спамить
        knownItems.set(itemPath, currentFileMarker);

        if (isFirstRun) continue;

        if (isDir) {
          continue; 
        }

        const isMp4Video = item.name.toLowerCase().endsWith('.mp4');

        if (isMp4Video) {
          // Если обновился уже существующий видеофайл
          const infoText = `🔄 *Обновлено существующее видео!*\n🗂️ Имя: ${item.name}\n📌 Путь: ${cleanPath}\n⏳ Перезагружаю обновленную версию...`;
          await bot.api.sendMessageToUser(config.notifyUserId, infoText);

          const videoBuffer = await downloadFileToBuffer(item.path);
          if (videoBuffer) {
            const videoToken = await uploadVideoToMaxPlatform(videoBuffer, item.name);
            if (videoToken) {
              await delay(4500);
              const baseText = `🎬 *Обновленное видео успешно загружено!*\n🗂️ Имя: ${item.name}\n📌 Путь: ${cleanPath}`;
              await bot.api.sendMessageToUser(config.notifyUserId, baseText, {
                attachments: [{ type: 'video', payload: { token: videoToken } }]
              });
            }
          }
        } else {
          // Если обновился любой другой файл
          const text = `📝 *Изменено содержимое файла!*\n🗂️ Имя: ${item.name}\n📌 Путь: ${cleanPath}\n📅 Изменение зафиксировано: ${new Date().toLocaleString('ru-RU')}`;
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

// ============================================================================
// ЗАПУСК БОТА И ТАЙМЕРОВ
// ============================================================================
bot.start();
console.log('Бот фонового мониторинга Яндекс Диска (MAX API 2026) успешно запущен.');

checkUpdates();
setInterval(checkUpdates, 60000);

checkPhotoChanges();
setInterval(checkPhotoChanges, 30000);