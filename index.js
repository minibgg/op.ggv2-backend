import "dotenv/config";
import express from "express";
import cors from "cors";
import { rateLimit } from "express-rate-limit";
import { riotApi, regionToCluster, cleanRiotId } from "./src/riotApi.js";

if (!process.env.RIOT_API_KEY) {
  console.warn("RIOT_API_KEY не задан: запросы к Riot будут падать с BAD_KEY");
}

const app = express();

// Render стоит за прокси: без этого все клиенты будут с одним IP для лимитов
app.set("trust proxy", 1);

// CORS только для фронтенда на Vercel и локальной разработки
const allowedOrigins = [
  process.env.FRONTEND_URL?.replace(/\/+$/, ""),
  "http://localhost:5173",
].filter(Boolean);

app.use(
  cors({
    origin: allowedOrigins,
    methods: ["GET"],
    exposedHeaders: ["Retry-After"],
  }),
);

app.get("/health", (req, res) => {
  res.json({ status: "ok" });
});

function sendRateLimit(req, res) {
  const resetTime = req.rateLimit?.resetTime;
  const retryAfter = resetTime
    ? Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / 1000))
    : 60;
  res.set("Retry-After", String(retryAfter));
  res.status(429).json({
    error: {
      kind: "RATE_LIMIT",
      message: "Слишком много запросов. Подожди и повтори.",
    },
  });
}

// Лимит на один IP: защищает ключ от злоупотреблений
const ipLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  handler: sendRateLimit,
});

// Общий лимит на весь сервер под dev-ключ Riot (100 запросов / 2 минуты)
const riotLimiter = rateLimit({
  windowMs: 2 * 60 * 1000,
  limit: 100,
  keyGenerator: () => "riot",
  standardHeaders: false,
  legacyHeaders: false,
  handler: sendRateLimit,
});

// Проверка параметров по белому списку до обращения к Riot
const PUUID_RE = /^[A-Za-z0-9_-]{78}$/;
const MATCH_ID_RE = /^[A-Z0-9]{2,5}_\d{1,15}$/;
const GAME_NAME_RE = /^[^\p{C}]{3,16}$/u;
const TAG_LINE_RE = /^[\p{L}\p{N}]{3,5}$/u;

const validators = {
  region: (v) => Object.hasOwn(regionToCluster, v),
  puuid: (v) => PUUID_RE.test(v),
  matchId: (v) => MATCH_ID_RE.test(v),
  gameName: (v) => GAME_NAME_RE.test(cleanRiotId(v)),
  tagLine: (v) => TAG_LINE_RE.test(cleanRiotId(v).split(":")[0]),
};

function validateParams(req, res, next) {
  for (const [name, value] of Object.entries(req.params)) {
    if (!validators[name]?.(value)) {
      return res.status(400).json({
        error: { kind: "BAD_REQUEST", message: `Некорректный параметр: ${name}` },
      });
    }
  }
  next();
}

// По одному эндпоинту на каждый запрос Riot, который нужен фронтенду
const routes = {
  "/account/:region/:gameName/:tagLine": (p) =>
    riotApi.getAccount(p.region, p.gameName, p.tagLine),
  "/summoner/:region/:puuid": (p) => riotApi.getSummoner(p.region, p.puuid),
  "/rank/:region/:puuid": (p) => riotApi.getRank(p.region, p.puuid),
  "/masteries/:region/:puuid": (p) => riotApi.getMasteries(p.region, p.puuid),
  "/matches/:region/:puuid": (p) => riotApi.getMatchIds(p.region, p.puuid),
  "/match/:region/:matchId": (p) => riotApi.getMatch(p.region, p.matchId),
  "/live/:region/:puuid": (p) => riotApi.getLiveGame(p.region, p.puuid),
};

const riot = express.Router();
riot.use(ipLimiter, riotLimiter);

for (const [path, handler] of Object.entries(routes)) {
  riot.get(path, validateParams, async (req, res) => {
    res.json(await handler(req.params));
  });
}

app.use("/api/riot", riot);

app.use((req, res) => {
  res.status(404).json({ error: { kind: "NOT_FOUND", message: "Нет такого маршрута" } });
});

// Ошибки Riot уже без ключа и URL; всё остальное скрываем за общим 500
app.use((err, req, res, next) => {
  if (err.kind) {
    if (err.retryAfter) res.set("Retry-After", err.retryAfter);
    return res.status(err.status).json({
      error: { kind: err.kind, message: err.message },
    });
  }
  console.error(err);
  res.status(500).json({
    error: { kind: "SERVER", message: "Внутренняя ошибка сервера" },
  });
});

const port = process.env.PORT || 3000;
app.listen(port, () => {
  console.log(`Server running on port ${port}`);
});
