process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

import 'dotenv/config';
import fs from 'fs';
import { Bot } from '@maxhub/max-bot-api';

import { PNG } from 'pngjs';
import jpeg from 'jpeg-js';
import pixelmatch from 'pixelmatch';

// Хранилище для предыдущего состояния пикселей картинки в оперативной памяти
let previousPhotoBuffer = null;
let previousPhotoDimensions = null;

/**
 * Декодирует буфер изображения в сырые RGBA пиксели
 */
function decodeImage(buffer, isPng) {
  try {
    if (isPng) {
      return PNG.sync.read(buffer);
    } else {
      // Для JPG/JPEG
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

/**
 * Функция проверки конкретного фото на сильные изменения
 */
async function checkPhotoChanges() {
  const photoPath = config.trackPhotoPath;
  if (!photoPath) return;

  try {
    console.log(`[МОНИТОРИНГ ФОТО] Проверяю файл: ${photoPath}`);
    
    // 1. Скачиваем актуальный буфер с Яндекс Диска
    const currentBuffer = await downloadFileToBuffer(photoPath);
    if (!currentBuffer) {
      console.log(`[МОНИТОРИНГ ФОТО] Файл не найден или не удалось скачать.`);
      return;
    }

    const isPng = photoPath.toLowerCase().endsWith('.png');
    const currentImg = decodeImage(currentBuffer, isPng);
    
    if (!currentImg) return;

    // Если это самый первый запуск — просто запоминаем картинку и выходим
    if (!previousPhotoBuffer) {
      previousPhotoBuffer = currentImg.data;
      previousPhotoDimensions = { width: currentImg.width, height: currentImg.height };
      console.log(`[МОНИТОРИНГ ФОТО] Базовое изображение успешно сохранено в память.`);
      return;
    }

    // Проверяем, совпадает ли разрешение. Если разрешение изменилось — картинка точно другая
    if (currentImg.width !== previousPhotoDimensions.width || currentImg.height !== previousPhotoDimensions.height) {
      console.log(`[МОНИТОРИНГ ФОТО] Изменилось разрешение картинки. Считаем за 100% изменение.`);
      
      // Обновляем данные в памяти
      previousPhotoBuffer = currentImg.data;
      previousPhotoDimensions = { width: currentImg.width, height: currentImg.height };
      
      await sendPhotoAlert(currentBuffer, photoPath, 100);
      return;
    }

    // 2. Попиксельное сравнение через pixelmatch
    const totalPixels = currentImg.width * currentImg.height;
    const diffBuffer = new Uint8Array(totalPixels * 4); // Буфер для дельты (необязателен, но нужен для библиотеки)

    // Считаем количество изменившихся пикселей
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

  
    // В ЛЮБОМ СЛУЧАЕ запоминаем текущий кадр как новую базу для следующей проверки.
    // Теперь отсчёт дельты всегда сбрасывается на 0 относительно последнего увиденного кадра.
    previousPhotoBuffer = currentImg.data;

    // И только после обновления базы проверяем, нужно ли слать уведомление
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


/**
 * Отправка уведомления об изменении фото для type=image
 */
async function sendPhotoAlert(imageBuffer, diskPath, diffPercent) {
  try {
    console.log(`[MAX API Фото] Шаг 1: Регистрируем загрузку изображения...`);
    
    // 1. Делаем запрос на /uploads?type=image. Здесь возвращается ТОЛЬКО { url }
    const uploadRegResponse = await fetch(`${MAX_API_BASE}/uploads?type=image`, {
      method: 'POST',
      headers: { 
        'Authorization': botToken, 
        'Accept': 'application/json' 
      }
    });

    if (!uploadRegResponse.ok) {
      console.error(`[MAX API Фото] Ошибка регистрации:`, await uploadRegResponse.text());
      return;
    }
    
    const regData = await uploadRegResponse.json();
    const uploadUrl = regData.url;

    if (!uploadUrl) {
      console.error(`[MAX API Фото] Ссылка на загрузку не получена`);
      return;
    }

    console.log(`[MAX API Фото] Шаг 2: Отправляем файл на хост изображений (iu.oneme.ru)...`);

    // 2. Формируем Multipart запрос
    const formData = new FormData();
    const fileName = diskPath.split('/').pop() || 'photo.jpg';
    
    // Определяем mime-тип в зависимости от расширения
    const isPng = fileName.toLowerCase().endsWith('.png');
    const mimeType = isPng ? 'image/png' : 'image/jpeg';
    
    const file = new File([imageBuffer], fileName, { type: mimeType });
    formData.append('data', file);

    const uploadFileResponse = await fetch(uploadUrl, { 
      method: 'POST', 
      body: formData 
    });

    if (!uploadFileResponse.ok) {
      console.error(`[MAX API Фото] Ошибка отправки бинарника на CDN:`, await uploadFileResponse.text());
      return;
    }

    // Получаем JSON ответ от iu.oneme.ru
    const uploadResult = await uploadFileResponse.json();
    
    let imageToken = null;
    
    // Безопасно достаем токен из динамического хэш-ключа объекта photos
    if (uploadResult && uploadResult.photos) {
      const keys = Object.keys(uploadResult.photos);
      if (keys.length > 0) {
        imageToken = uploadResult.photos[keys[0]].token;
      }
    }

    if (!imageToken) {
      console.error(`[MAX API Фото] Не удалось извлечь token из структуры ответа:`, uploadResult);
      return;
    }

    console.log(`[MAX API Фото] Шаг 3: Токен успешно извлечен. Отправляем сообщение...`);

    // Небольшая пауза, чтобы сервер MAX успел проиндексировать картинку
    await delay(2000);

    const text = `📸 *Внимание! Изображение изменилось!*\n📌 Файл: \`${diskPath}\`\n📊 Процент изменений: *${diffPercent.toFixed(1)}%*`;
    
    // Отправляем финальное сообщение с картинкой через токен
    await bot.api.sendMessageToUser(config.notifyUserId, text, {
      attachments: [
        {
          type: 'image',
          payload: { 
            token: imageToken 
          }
        }
      ]
    });
    console.log(`[МОНИТОРИНГ ФОТО] Уведомление с картинкой успешно доставлено.`);

  } catch (e) {
    console.error('🔴 Критическая ошибка во время отправки фото:', e.message);
  }
}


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
 * Загрузка видео согласно официальной документации MAX API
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
              // Даем серверам MAX пару секунд на обработку и индексацию видеоконтента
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

// Запуск мониторинга конкретного фото
checkPhotoChanges();
setInterval(checkPhotoChanges, 30000); // Проверяем фото каждые 30 секунд