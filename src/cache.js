// Кеш ответов Riot в памяти: LRU с ограничением по размеру и сроком жизни записи.
// Храним готовые JSON-строки, а не объекты: они в разы компактнее и не требуют
// повторной сериализации. На Render (512 МБ) держим кеш заметно меньше лимита.
// Кеш живёт только в процессе и пропадает, когда бесплатный инстанс засыпает.
const MAX_BYTES = 64 * 1024 * 1024;
// Одна запись не должна вытеснять почти весь кеш
const MAX_ENTRY_BYTES = MAX_BYTES / 16;

// Map хранит порядок вставки: в начале самые давно использованные записи
const entries = new Map(); // key -> { body, expires, size }
let totalBytes = 0;

function remove(key) {
  const entry = entries.get(key);
  if (!entry) return;
  entries.delete(key);
  totalBytes -= entry.size;
}

export function cacheGet(key) {
  const entry = entries.get(key);
  if (!entry) return undefined;
  if (entry.expires <= Date.now()) {
    remove(key);
    return undefined;
  }
  // Переносим в конец как самую свежую
  entries.delete(key);
  entries.set(key, entry);
  return entry.body;
}

// ttlMs = Infinity для данных, которые не меняются (завершённые матчи)
export function cacheSet(key, body, ttlMs) {
  // Оценка сверху: строка в V8 занимает не больше 2 байт на символ
  const size = (body.length + key.length) * 2;
  if (size > MAX_ENTRY_BYTES) return;

  remove(key);
  entries.set(key, { body, expires: Date.now() + ttlMs, size });
  totalBytes += size;

  for (const oldest of entries.keys()) {
    if (totalBytes <= MAX_BYTES) break;
    remove(oldest);
  }
}
