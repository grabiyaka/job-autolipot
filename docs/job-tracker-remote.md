# Команды со страницы Job-Tracker

Бот `npm run bot` принимает задачи не только из Telegram, но и со страницы автопилота в Job-Tracker (JT).
Модель pull: JT хранит очередь команд, бот раз в 5 с опрашивает её по AI API (Bearer `jt_…`). Входящих
соединений к домашнему серверу нет. Страница, очередь команд и AI API `/api/ai/autopilot/*` живут в Job-Tracker;
здесь описана сторона бота.

Обозначения: ✅ работает в коде, 📝 план.

## Что умеет ✅

- `run`: задачи `collect`, `score`, `cycle`, `hunt`, `apply` с флагами `limit`, `threshold`, `maxMinutes`,
  `easyApply`, `skipCollect` (те же, что у `/run`, проверяются `taskOptions()` в `ScheduleRules.ts`).
- `stop`: останавливает текущую задачу, как `/stop`.
- Статус бота: каждый опрос — heartbeat с текущей задачей, временем старта и ходом (`/status`),
  JT показывает «онлайн», пока heartbeat свежее 30 с.

Расписаний, поисков и ответов на вопросы со страницы пока нет 📝: они остаются в Telegram.

## Настройка ✅

1. `JOB_TRACKER_URL` и `JOB_TRACKER_TOKEN` в `.env` — те же, что для оценки и подачи.
2. Токену нужен scope `ai:autopilot`. Токены в JT не меняются: создай новый со всеми scopes и замени
   `JOB_TRACKER_TOKEN` (команда репозитория Job-Tracker):

   ```bash
   npm run cli -- auth tokens create --name "job-autopilot" \
     --scopes ai:profile:read,ai:jobs:read,ai:jobs:write,ai:jobs:evaluate,ai:applications:write,ai:autopilot --json
   ```

   Старый токен затем отзови в JT.
3. Перезапусти бота: `systemctl --user restart job-autopilot-bot`.

Если JT не настроен, бот при старте один раз пишет «команды со страницы Job-Tracker выключены» и работает
как раньше. Если у токена нет scope (JT отвечает 403, или 401 — токен отозван), бот один раз пишет
предупреждение и перестаёт опрашивать до перезапуска; Telegram и расписание работают дальше.

## Как бот выполняет команду ✅

- Первый опрос после старта идёт с `startup: true`: JT переводит оставшиеся `running`-команды в `failed`
  («Бот перезапущен, задача прервана.»).
- Опрос — `POST /api/ai/autopilot/poll` с heartbeat `{ startup, runningTask, runningSince, detail }`;
  `detail` — текст хода из `/status`, не длиннее 2000 символов. В ответе — следующая команда или `null`.
- Интервал 5 с. При сетевой ошибке, таймауте или 5xx пауза удваивается до 60 с; в журнал пишется одна строка
  на серию ошибок и строка «связь восстановлена».
- `run`: бот проверяет задачу и флаги ещё раз. Ошибка — сразу `failed` с её текстом. Иначе — `PATCH`
  с `appendOutput: "Запущено: cycle limit=20"` и запуск на **том же `TaskRunner`, что и Telegram**: одна
  задача за раз, «занято» общее, `/stop` в Telegram и `stop` со страницы останавливают одну и ту же задачу.
  Цикл опроса запуск не ждёт, поэтому `stop` принимается и во время задачи.
- Итог: `PATCH` со статусом `done` и текстом отчёта без HTML (та же шапка «✅ cycle вручную, 4 мин», строки
  итога, «Новых в queued: N.»). `failed` — если задача закончилась ошибкой или не началась («занято»);
  остановленная задача — `done`. При сбое сети итог повторяется до 3 раз; отказ JT (404/409) не повторяется.
- `stop`: `TaskRunner.stop()`, затем `done` с «Остановлено: cycle» или «Ничего не запущено».
- Telegram: итог задачи со страницы приходит и в Telegram в том же виде, что после `/run` (с 5 лучшими
  `queued`); у `apply` — те же сообщения с ✅ / ❌ и вопросы агента.
- SIGTERM: опрос прекращается вместе с long polling Telegram, текущая задача дописывает шаг, её итог ещё
  уходит в JT и Telegram, затем бот выходит.

## Код и тесты

| Файл | Что делает |
|---|---|
| `server/src/trackers/TrackerTypes.ts` | `AutopilotCommand`, `AutopilotHeartbeat`, порт `AutopilotCommandClient` |
| `server/plugins/job-tracker.ts` | `createAutopilotCommandClient`: poll и PATCH через общий запрос JT (токен, таймаут, ошибки без токена) |
| `server/scripts/bot-remote.ts` | `TrackerCommandPoller`: цикл опроса, backoff, выполнение `run` / `stop`, итог в JT |
| `server/scripts/bot-runtime.ts` | `TelegramBot.runReported` (запуск с отчётом в Telegram), `TaskRunner.active`, `reportPlainText` |
| `server/scripts/bot.ts` | сборка поллера на `bot.runner`, общий SIGTERM |

`server/tests/bot-remote.test.ts` работает на фейках, к JT не обращается: запуск без ожидания → «Запущено…» →
`done` с итогом; `error` / `busy` / исключение → `failed`; неверные флаги и задача → `failed` без запуска;
`stop` во время задачи и без неё; `startup` только в первом успешном опросе; 403 выключает опрос с одним
предупреждением; backoff 10 → 60 с и возврат к 5 с; повтор итога при сбое сети. Клиент проверяется на
фейковом HTTP-сервере (Bearer, тело heartbeat, PATCH, 403 → `unauthorized`, 409 → `rejected`).
