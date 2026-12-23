# Связь job-autopilot ↔ Job-Tracker: где что стоит и как общается

Карта двух приложений: на каких серверах они работают, кто к кому ходит, чем авторизуется и где искать
причину, если связь сломалась. Логика внутри autopilot описана в [trackers.md](trackers.md) (профиль, отправка,
оценки) и [applications.md](applications.md) (подача и отметки), полный контракт — в `docs/AI_API.md`
репозитория Job-Tracker. Сверено с кодом и серверами 2026-12-22.

## Где что стоит

| | job-autopilot | Job-Tracker (JT) |
| --- | --- | --- |
| Сервер | `home-server` (домашний), только здесь | прод на VPS `racknerd` (`ssh racknerd`) |
| Код | `~/projects/job-autopilot` | прод `/var/www/Job-Tracker`; копия для разработки на home-server — `~/projects/Job-Tracker` |
| Процесс | `job-autopilot-bot` (`systemctl --user`), плюс ручные `npm run …` | `job-tracker` (системный systemd, `node dist/server.js`, пользователь `www-data`) |
| Адрес | для связи с JT не нужен | `https://job-tracker.elijah.kiev.ua` → nginx → `127.0.0.1:3020` |
| База | SQLite `server/data/job-autopilot.db` | Postgres в Docker, контейнер `job_tracker_postgres` |
| Настройки | `.env` в корне | `back/.env` (приложение), `.env` (Docker Compose) |

```text
home-server                                              racknerd
┌────────────────────────────┐   HTTPS, Bearer jt_…   ┌──────────────────────────────────┐
│ job-autopilot              │ ─────────────────────▶ │ nginx :443                       │
│  бот / npm run score,      │   /api/ai/*            │  ├─ /api/ → Fastify :3020        │
│  cycle, hunt, apply        │ ◀───────────────────── │  │           └─ Postgres         │
│  └─ SQLite                 │   ответы               │  └─ /     → front/dist (страницы) │
└────────────────────────────┘                        └──────────────────────────────────┘
```

- Запросы всегда начинает autopilot. JT к домашнему серверу не подключается, открывать порты дома не нужно.
- Общей базы, общих файлов и SSH между приложениями нет: только HTTP API. SSH на racknerd нужен человеку и деплою.
- Локальная копия `~/projects/Job-Tracker` в обмене не участвует: `JOB_TRACKER_URL` указывает на прод.
  Команды autopilot без `--dry-run` / `--no-push` меняют **рабочие данные** JT.

## Кто чем владеет

| Данные | Главный | У второго |
| --- | --- | --- |
| Профиль кандидата | JT | копия в `tracker_profiles`, обновляется по ETag |
| Найденные вакансии, отсев, поиски, банк ответов, попытки подачи, вопросы агента, расписания | autopilot | в JT попадают `queued`, итог подачи и снимки для страницы Autopilot (поиски `hunt`, открытые вопросы, расписания) |
| Списки To Apply и Manual Apply, отклики (Applications) | JT | `jobs.trackerId` — id записи To Apply в JT |

## Авторизация

- `JOB_TRACKER_URL` и `JOB_TRACKER_TOKEN` в `.env` autopilot. Нет хотя бы одной — интеграция выключена.
- Токен `jt_…` принимается только на `/api/ai/*`. JT хранит лишь его хеш: сам токен показывается один раз, при создании.
- Токен принадлежит одному пользователю JT. С ним работает только пользователь autopilot с **тем же email**
  (проверка через `whoami`), остальные получают `TRACKER_NOT_LINKED`.
- Scopes существующего токена не меняются: нужен новый scope — создай новый токен и отзови старый.

Создать токен (на racknerd, в `/var/www/Job-Tracker`):

```bash
npm run cli -- auth tokens create --name "job-autopilot" \
  --scopes ai:profile:read,ai:jobs:read,ai:jobs:write,ai:jobs:evaluate,ai:applications:write,ai:autopilot --json
```

Затем на home-server замени `JOB_TRACKER_TOKEN` в `.env` и перезапусти бота:
`systemctl --user restart job-autopilot-bot`.

## Что передаётся

Все вызовы — в [server/plugins/job-tracker.ts](../server/plugins/job-tracker.ts), правила — в
[TrackerService.ts](../server/src/trackers/TrackerService.ts).

| Когда | Запрос | Scope | Что происходит в JT |
| --- | --- | --- | --- |
| перед работой с JT, один раз на процесс | `GET /api/ai/whoami` | любой | — (чей токен) |
| оценка, подача | `GET /api/ai/profile-context` | `ai:profile:read` | — (профиль; 304, если не менялся) |
| после оценки (`score`, `cycle`, `hunt`) | `GET /api/ai/jobs?evaluation=none` | `ai:jobs:read` | — (кому дослать оценку) |
| там же | `POST /api/ai/jobs/batch` | `ai:jobs:write` | до 50 `queued` вакансий появляются в To Apply |
| там же | `PATCH /api/ai/jobs/:id/evaluation` | `ai:jobs:evaluate` | у вакансии появляется оценка |
| начало подачи (`apply`) | `GET /api/ai/jobs?evaluation=any&handoff=exclude` | `ai:jobs:read` | — (список To Apply) |
| отклик отправлен | `POST /api/ai/jobs/:id/application` | `ai:applications:write` | To Apply → отклик со статусом `APPLIED` |
| агент не смог подать или вакансия не подходит | `POST /api/ai/jobs/:id/handoff` | `ai:applications:write` | To Apply → страница Manual Apply с причиной |
| вакансия ушла туда из-за пропавшего входа в LinkedIn (`--requeue-login`, кнопка в боте) | `DELETE /api/ai/jobs/:id/handoff` | `ai:applications:write` | Manual Apply → снова To Apply |
| вакансия закрыта | `DELETE /api/ai/jobs/:id` | `ai:applications:write` | запись удаляется из To Apply |

Путь вакансии через оба приложения:

```text
autopilot: found → оценка → queued ──▶ JT: To Apply ──▶ autopilot: apply ─┬─ отправлено ──▶ JT: APPLIED
                                                                         ├─ не смог ─────▶ JT: Manual Apply
                                                                         └─ закрыта ─────▶ JT: удалена
```

## Если JT недоступен

Таймаут запроса — 15 с, автоматических повторов внутри запроса нет. Лимит JT — 60 запросов в минуту на токен.

| Что не прошло | Последствие |
| --- | --- |
| профиль | оценка идёт по сохранённой копии; если копии нет — ошибка |
| отправка `queued` | вакансии остаются неотправленными и уйдут в следующий прогон |
| оценка посреди пачки | дошлётся в следующий прогон (`evaluation=none`) |
| список To Apply | подача не начинается |
| отметка об отклике | попытка остаётся `submitted`, отметка повторится при следующем `apply` |
| handoff, удаление | **не повторяются**: запись остаётся в To Apply JT, её нужно разобрать вручную |

## Страница Autopilot в JT

Обратное управление идёт по той же связи: бот раз в 5 с опрашивает очередь команд JT (`POST /api/ai/autopilot/poll`) и
отчитывается `PATCH /api/ai/autopilot/commands/:id`; нужен scope `ai:autopilot`. Со страницы можно:

- запустить и остановить задачу бота, видеть её ход;
- управлять поисками `hunt`;
- ответить на вопросы агента — когда закрыт последний вопрос вакансии, бот сам заполняет форму заново;
- создать, заменить, включить, выключить и удалить расписания.

Главный по вопросам, ответам, поискам и расписаниям — SQLite бота: JT хранит только последний снимок и очередь команд. Поэтому,
пока бот выключен, страница показывает старый снимок, а команды ждут. Подробно — [job-tracker-remote.md](job-tracker-remote.md).

Включено на проде с 2026-12-22. Нужны: JT с контрактом v1.2 на проде, токен со scope `ai:autopilot` (команда выше),
перезапуск бота. Порядок важен: старый JT отклоняет heartbeat с новыми полями (400).

## Проверка и диагностика

```bash
# home-server
systemctl --user status job-autopilot-bot
journalctl --user -u job-autopilot-bot -n 50
curl -s https://job-tracker.elijah.kiev.ua/api/meta/health      # JT жив (без токена)
npm run score -- --user <email> --limit 1 --dry-run             # «профиль rev N» — токен и привязка в порядке

# racknerd
ssh racknerd 'systemctl status job-tracker --no-pager; journalctl -u job-tracker -n 50 --no-pager'
ssh racknerd 'grep "job-autopilot/" /var/log/nginx/job-tracker.elijah.kiev.ua.access.log | tail'   # запросы autopilot
ssh racknerd 'cd /var/www/Job-Tracker && npm run cli -- auth tokens list'                         # scopes, отзыв, последнее использование
```

| Симптом | Где смотреть |
| --- | --- |
| 401 | токен неверный, истёк или отозван |
| 403 | у токена нет нужного scope (таблица выше) |
| `TRACKER_NOT_LINKED` | email пользователя autopilot не совпадает с владельцем токена |
| 429 | лимит 60 запросов в минуту; остаток уйдёт следующим прогоном |
| 502 от nginx | на racknerd не работает `job-tracker` |
| 400 после обновления autopilot | на проде JT старая версия API: сначала деплой JT, потом autopilot |

## Обновление

- **JT:** GitHub Actions → Deploy, вручную с подтверждением. На сервере выполняется `deploy/remote-deploy.sh`:
  дамп базы, `origin/main`, сборка, миграции, перезапуск, проверка. Merge в `main` сам ничего не выкатывает.
- **autopilot:** бот работает прямо из рабочей копии `~/projects/job-autopilot`; после смены кода или `.env` —
  `systemctl --user restart job-autopilot-bot`.
- Если меняется контракт, сначала выкатывается JT, затем autopilot.
