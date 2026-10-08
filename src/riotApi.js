import "dotenv/config";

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

// Единая точка запросов к Riot: ключ, таймаут и проверка статуса
async function riotFetch(host, path, { timeout = 8000 } = {}) {
  let res;
  try {
    res = await fetch(`https://${host}${path}`, {
      headers: { "X-Riot-Token": API_KEY ?? "" },
      signal: AbortSignal.timeout(timeout),
    });
  } catch {
    throw createRiotError(504, "NETWORK", "Riot API не отвечает");
  }

  if (!res.ok) throw toRiotError(res);
  return res.json();
}

export const cleanRiotId = (value) =>
  value.replace(/[\u200B-\u200D\uFEFF\u200E\u200F\u2026\u2029\u202A-\u202E\u2066-\u2069]/g, "").trim();

const hosts = (regionKey) => regionToCluster[regionKey];

export const riotApi = {
  getAccount(regionKey, gameName, tagLine) {
    const cleanName = cleanRiotId(gameName);
    // Очистка от мусорных символов в конце (например ":1")
    const cleanTag = cleanRiotId(tagLine).split(":")[0];

    return riotFetch(
      hosts(regionKey).cluster,
      `/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(cleanName)}/${encodeURIComponent(cleanTag)}`,
    );
  },

  getSummoner(regionKey, puuid) {
    return riotFetch(
      hosts(regionKey).region,
      `/lol/summoner/v4/summoners/by-puuid/${puuid}`,
    );
  },

  // Для матчей нужен cluster, а не region
  getMatchIds(regionKey, puuid) {
    return riotFetch(
      hosts(regionKey).cluster,
      `/lol/match/v5/matches/by-puuid/${puuid}/ids`,
    );
  },

  getMatch(regionKey, matchId) {
    return riotFetch(
      hosts(regionKey).cluster,
      `/lol/match/v5/matches/${matchId}`,
    );
  },

  getRank(regionKey, puuid) {
    return riotFetch(
      hosts(regionKey).region,
      `/lol/league/v4/entries/by-puuid/${puuid}`,
    );
  },

  getMasteries(regionKey, puuid) {
    return riotFetch(
      hosts(regionKey).region,
      `/lol/champion-mastery/v4/champion-masteries/by-puuid/${puuid}/top?count=5`,
    );
  },

  async getLiveGame(regionKey, puuid) {
    try {
      return await riotFetch(
        hosts(regionKey).region,
        `/lol/spectator/v5/active-games/by-summoner/${puuid}`,
      );
    } catch (err) {
      // 404 здесь не ошибка: игрок просто не в матче
      if (err.kind === "NOT_FOUND") return null;
      throw err;
    }
  },
};
