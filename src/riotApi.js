import "dotenv/config";
import { cacheGet, cacheSet } from "./cache.js";

// Ключ живёт только на сервере и уходит в Riot заголовком, а не в URL
const API_KEY = process.env.RIOT_API_KEY;

// Белый список регионов: клиент передаёт только ключ (EUW, RU...), хосты знает сервер
export const regionToCluster = {
  EUW: {
    cluster: "europe.api.riotgames.com",
    region: "euw1.api.riotgames.com",
  },
  EUNE: {
    cluster: "europe.api.riotgames.com",
    region: "eun1.api.riotgames.com",
  },
  RU: {
    cluster: "europe.api.riotgames.com",
    region: "ru.api.riotgames.com",
  },
  NA: {
    cluster: "americas.api.riotgames.com",
    region: "na1.api.riotgames.com",
  },
  BR: {
    cluster: "americas.api.riotgames.com",
    region: "br1.api.riotgames.com",
  },
  KR: {
    cluster: "asia.api.riotgames.com",
    region: "kr.api.riotgames.com",
  },
  TR: {
    cluster: "europe.api.riotgames.com",
    region: "tr1.api.riotgames.com",
  },
};

// Ошибка с HTTP-статусом для фронтенда и kind для выбора сообщения в UI
// kind: "NOT_FOUND" | "BAD_KEY" | "RATE_LIMIT" | "SERVER" | "NETWORK"
export function createRiotError(status, kind, message, retryAfter) {
  const error = new Error(message);
  error.status = status;
  error.kind = kind;
  if (retryAfter) error.retryAfter = retryAfter;
  return error;
}

// Переводит ответ Riot в ошибку для клиента, не раскрывая ключ и детали запроса
function toRiotError(res) {
  if (res.status === 404) {
    return createRiotError(404, "NOT_FOUND", "Не найдено");
  }
  if (res.status === 401 || res.status === 403) {
    return createRiotError(502, "BAD_KEY", "Проблема с ключом Riot API");
  }
  if (res.status === 429) {
    return createRiotError(
      429,
      "RATE_LIMIT",
      "Превышен лимит запросов к Riot API",
      res.headers.get("retry-after") || "10",
    );
  }
  return createRiotError(502, "SERVER", "Ошибка на стороне Riot");
}

// Лимит dev-ключа Riot: 100 запросов за 2 минуты на весь сервер.
// Считаем только реальные обращения к Riot: ответы из кеша и отклонённые
// валидацией запросы бюджет не тратят.
const RIOT_LIMIT = 100;
const RIOT_WINDOW_MS = 2 * 60 * 1000;
const riotCalls = []; // время последних обращений, от старых к новым

function takeRiotSlot() {
  const now = Date.now();
  while (riotCalls.length && riotCalls[0] <= now - RIOT_WINDOW_MS) {
    riotCalls.shift();
  }
  if (riotCalls.length >= RIOT_LIMIT) {
    const retryAfter = Math.max(
      1,
      Math.ceil((riotCalls[0] + RIOT_WINDOW_MS - now) / 1000),
    );
    throw createRiotError(
      429,
      "RATE_LIMIT",
      "Слишком много запросов. Подожди и повтори.",
      String(retryAfter),
    );
  }
  riotCalls.push(now);
}

// Запрос к Riot: ключ, таймаут и проверка статуса. Возвращает тело как JSON-строку.
// notFound: что вернуть вместо ошибки на 404 (undefined — бросить NOT_FOUND)
async function requestRiot(host, path, notFound) {
  let res;
  let body;
  try {
    res = await fetch(`https://${host}${path}`, {
      headers: { "X-Riot-Token": API_KEY ?? "" },
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) body = await res.text();
  } catch {
    throw createRiotError(504, "NETWORK", "Riot API не отвечает");
  }

  if (res.status === 404 && notFound !== undefined) return notFound;
  if (!res.ok) throw toRiotError(res);
  return body;
}

// Одинаковые запросы, которые идут одновременно, делят один вызов Riot
const inflight = new Map();

// Единая точка запросов к Riot: кеш, лимит и сам запрос.
// ttl — сколько миллисекунд хранить ответ в кеше. Ошибки не кешируются.
function riotFetch(host, path, { ttl, notFound } = {}) {
  const key = host + path;

  const cached = cacheGet(key);
  if (cached !== undefined) return Promise.resolve(cached);
  if (inflight.has(key)) return inflight.get(key);

  try {
    takeRiotSlot();
  } catch (err) {
    return Promise.reject(err);
  }

  const promise = requestRiot(host, path, notFound)
    .then((body) => {
      cacheSet(key, body, ttl);
      return body;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, promise);
  return promise;
}

// Сроки жизни кеша по типам данных
const MINUTE = 60 * 1000;
const TTL = {
  account: 60 * MINUTE, // Riot ID меняется редко
  summoner: 10 * MINUTE, // уровень и иконка
  rank: 2 * MINUTE,
  masteries: 10 * MINUTE,
  matchIds: 2 * MINUTE,
  match: Infinity, // завершённый матч не меняется
  live: 20 * 1000,
};

export const cleanRiotId = (value) =>
  value.replace(/[\u200B-\u200D\uFEFF\u200E\u200F\u2026\u2029\u202A-\u202E\u2066-\u2069]/g, "").trim();

const hosts = (regionKey) => regionToCluster[regionKey];

// Все методы возвращают тело ответа Riot как JSON-строку
export const riotApi = {
  getAccount(regionKey, gameName, tagLine) {
    const cleanName = cleanRiotId(gameName);
    // Очистка от мусорных символов в конце (например ":1")
    const cleanTag = cleanRiotId(tagLine).split(":")[0];

    return riotFetch(
      hosts(regionKey).cluster,
      `/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(cleanName)}/${encodeURIComponent(cleanTag)}`,
      { ttl: TTL.account },
    );
  },

  getSummoner(regionKey, puuid) {
    return riotFetch(
      hosts(regionKey).region,
      `/lol/summoner/v4/summoners/by-puuid/${puuid}`,
      { ttl: TTL.summoner },
    );
  },

  // Для матчей нужен cluster, а не region
  getMatchIds(regionKey, puuid) {
    return riotFetch(
      hosts(regionKey).cluster,
      `/lol/match/v5/matches/by-puuid/${puuid}/ids`,
      { ttl: TTL.matchIds },
    );
  },

  getMatch(regionKey, matchId) {
    return riotFetch(
      hosts(regionKey).cluster,
      `/lol/match/v5/matches/${matchId}`,
      { ttl: TTL.match },
    );
  },

  getRank(regionKey, puuid) {
    return riotFetch(
      hosts(regionKey).region,
      `/lol/league/v4/entries/by-puuid/${puuid}`,
      { ttl: TTL.rank },
    );
  },

  getMasteries(regionKey, puuid) {
    return riotFetch(
      hosts(regionKey).region,
      `/lol/champion-mastery/v4/champion-masteries/by-puuid/${puuid}/top?count=9`,
      { ttl: TTL.masteries },
    );
  },

  // 404 здесь не ошибка: игрок просто не в матче, отвечаем null (тоже кешируется)
  getLiveGame(regionKey, puuid) {
    return riotFetch(
      hosts(regionKey).region,
      `/lol/spectator/v5/active-games/by-summoner/${puuid}`,
      { ttl: TTL.live, notFound: "null" },
    );
  },
};
