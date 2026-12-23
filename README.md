# job-autopilot

Автоматический поиск вакансий и подача откликов. Один-два раза в день система сама
находит подходящие вакансии, отбирает их по CV, подаёт простые и присылает в Telegram
отчёт и вопросы по сложным.

Стек: Fastify 5, Prisma 7, SQLite, Vue 3 (Options API) и строгий TypeScript.
Каркас взят из jwx-framework, его демо-домены удалены.

**Состояние на 2026-11-05.** Работают этапы «Сбор» и «Отбор». `npm run collect` собирает вакансии
LinkedIn через залогиненный agent Chromium (брокер, только чтение) — домен `searches`
([сборщик](docs/collector-plan.md)). `npm run score` оценивает их локальной qwen (Ollama) по профилю
кандидата из [Job-Tracker](docs/trackers.md) и отправляет отобранные в его список To Apply — домены
`scoring` и `trackers`. `npm run cycle` делает всё это одной командой. Домен [`jobs`](docs/jobs.md) хранит вакансии и их статусы.
Telegram-бот `npm run bot` запускает задачи, ведёт расписание и сохранённые поиски — [docs/telegram.md](docs/telegram.md).
Тот же бот берёт задачи со страницы автопилота в Job-Tracker (опрос AI API, scope `ai:autopilot`) — [docs/job-tracker-remote.md](docs/job-tracker-remote.md).
Подача (`npm run apply`, `/run apply`, [docs/applications.md](docs/applications.md)): агент заполняет LinkedIn Easy Apply
или форму на сайте компании / ATS (Greenhouse, Lever…) и ждёт ✅; Workday и сайты с аккаунтом — вручную по ссылке.
Easy Apply проверен вживую в режиме заполнения, внешние формы — ⏳ пилот, реальных отправок ещё не было.
Страница «Вакансии» пока пустая.

**С чего начать чтение** — [docs/overview.md](docs/overview.md): как устроен весь проект, путь
вакансии по статусам, карта кода, связь с Job-Tracker, настройка, дорожная карта и глоссарий.

**Как пользоваться** — [docs/guide.md](docs/guide.md): схема работы, первый запуск, ежедневный
сбор и оценка, где смотреть результат, частые ошибки и дорожная карта с чек-листами.
Первый раз — по шагам: [первый полный цикл](docs/guide.md#первый-полный-цикл--по-шагам).
Запуск для разработки, структура и проверки — [docs/development.md](docs/development.md).

## Идея

```
расписание в Telegram-боте (cron) или /run в боте
   │
   ▼
1. Сбор        npm run collect: выдача LinkedIn через agent Chromium (брокер, только чтение)
               → фильтр по названию → страница вакансии: компания, описание. Без ИИ.
               npm run hunt: другие биржи (Indeed, Djinni, Remote OK, Wellfound, любой https-сайт)
               читает агент Claude только на чтение; дедуп, фильтр и запись — код. Затем отбор и JT.
   │
   ▼
2. Отбор       npm run score: локальная модель (Ollama, qwen3.5:4b):
               профиль из Job-Tracker + описание → {score, why, redFlags}
               score ≥ 50 → queued, повтор (компания + название) → skipped.
               queued с оценкой → To Apply в Job-Tracker.
   │
   ▼
3. Подача      вакансии из To Apply Job-Tracker, по одной за раз:
               claude -p на DeepSeek + Playwright MCP, хук-защита от отправки
               контекст: профиль из JT, банк ответов, CV, URL вакансии
                 • Easy Apply или форма без аккаунта → заполняет, стоп перед отправкой
                 • неизвестный обязательный вопрос → вопросы, без отправки
                 • аккаунт / капча / Workday → «подать вручную» со ссылкой
               Выход: строгий JSON (outcome, поля формы, вопросы, стоимость)
   │
   ▼
4. Telegram    • отчёт: заполнено, пропущено и почему, затраты
               • форма ждёт ✅ → отправка → в JT Application APPLIED
               • вопрос → ответ реплаем → банк ответов → форма заполняется заново
```

### Почему поиск не делает локальная модель

Железо: GTX 1060 6GB и 16GB RAM, то есть реально модели на 3–4B. Снимок одной страницы
LinkedIn весит 10–50k токенов, и на таком железе модель обрабатывает его минуты. Модели
на 4B в многошаговой работе с браузером теряют цель и зацикливаются. Поэтому вакансии
собирает детерминированный скрипт, а локальная модель решает узкую задачу: оценить
текст вакансии против CV. С этим она справляется.

Если позже появится GPU мощнее, этап «Сбор» можно отдать агенту, интерфейс между
этапами от этого не меняется.

## Пользователи и данные

Система рассчитана на нескольких пользователей. Каждый регистрируется сам, и всё, что
относится к поиску работы, принадлежит ему:

- `jobs.userId` — у каждого своя выдача. Дедупликация идёт по `(userId, url)` и
  `(userId, source, externalId)`, поэтому одну и ту же вакансию два пользователя видят независимо.
- `answers.userId` — свой банк ответов. Ключ вопроса уникален в пределах пользователя.
- `applications` и `questions` принадлежат пользователю через свою вакансию.

Сервисы всегда получают пользователя явно и фильтруют по нему. Сгенерированный CRUD
этого не умеет, поэтому домены вакансий пишутся вручную.

## Компоненты

| Компонент | Где | Что делает | Состояние |
|---|---|---|---|
| Домен `users` | `server/src/users` | регистрация, вход, сессии в HttpOnly cookie | готов |
| Схема БД | `server/prisma/schema.prisma` | `jobs`, `applications`, `questions`, `answers` | готова |
| Домен `jobs` | `server/src/jobs` | вакансии пользователя: выдача, ручное добавление, статусы, API для сборщика и scorer — [docs/jobs.md](docs/jobs.md) | готов |
| Домен `searches` | `server/src/searches` | сохранённые поиски, прогон сборщика, история прогонов, модули источников (remote-доски, LinkedIn, …) | ядро и LinkedIn готовы — [план](docs/collector-plan.md) |
| Домен `scoring` | `server/src/scoring`, `server/plugins/ollama.ts` | оценка `found` локальной моделью, решения `queued`/`rejected`/`skipped`, `npm run score` — [overview](docs/overview.md#42-отбор-) | готов; сравнение моделей на живых данных впереди |
| Домен `trackers` | `server/src/trackers`, `server/plugins/job-tracker.ts` | профиль из Job-Tracker (кеш по ETag), отправка `queued` с оценкой в To Apply — [docs/trackers.md](docs/trackers.md) | готов |
| `cycle` | `server/scripts/cycle.ts` | `npm run cycle`: сбор → отбор → Job-Tracker одной командой — [guide](docs/guide.md#сбор-оценка-и-отправка-одной-командой--npm-run-cycle) | готов |
| Сбор через агента (`hunt`) | `server/src/searches/Hunt*.ts`, `AgentSites.ts`, `server/scripts/hunt.ts` | `npm run hunt`, `/hunt`: агент Claude читает Indeed, Djinni, Remote OK, Wellfound или любой https-сайт (хук `browse`, только чтение), код канонизирует, дедупит и пишет; затем отбор и JT — [docs/hunt.md](docs/hunt.md) | готов; живая проба на Djinni |
| Домены `applications`, `answers` | `server/src/…` | попытки подачи (Easy Apply и внешние формы), вопросы агента, банк ответов — [docs/applications.md](docs/applications.md) | код готов; ⏳ приёмка с реальной отправкой |
| Запуск агента | `server/plugins/claude-agent.ts`, `server/scripts/agent-guard.ts` | DeepSeek с MCP, хук «не отправлять», разбор JSON, таймауты — [docs/agent-runner.md](docs/agent-runner.md) | готов |
| Telegram-бот | `server/scripts/bot*.ts`, `server/plugins/telegram.ts` | `/run` и меню «/», `/status`, поиски, отчёты, вопросы, кнопки ✅/❌, удалённый браузер для сайтов с аккаунтом — [docs/telegram.md](docs/telegram.md) | готов; работает как `systemctl --user` юнит (linger) |
| Расписание | домен `schedules`, бот | cron в базе вместо systemd timer | готов |
| Клиент | `client/` | вход, регистрация, профиль; дальше вакансии, вопросы, подачи | частично |

Поисковые запросы хранятся в `searches`. Профиль кандидата (CV, стек, предпочтения) ведётся в
Job-Tracker; здесь хранится только его копия (`tracker_profiles`) для оценки, когда JT недоступен.
Порог оценки — 50 в коде, флаг `--threshold` меняет его на прогон.

### Статусы

- **Вакансия:** `found → scored → rejected | queued → applying → applied | needs_input | manual | failed | skipped`
  (`manual` — подать может только владелец; полная таблица — [docs/jobs.md](docs/jobs.md))
- **Вопрос:** `open → answered → used`

## Защиты (с первого дня)

- **Режим «стоп перед Submit»**: DeepSeek заполняет форму и присылает в Telegram заполненные поля,
  решение принимаешь ты (✅/❌). Хук запрещает агенту клик отправки без ✅. Автоподачу простых
  вакансий включаем, когда появится доверие.
- Лимиты: не больше N запусков агента за прогон (`APPLY_MAX_PER_RUN`), не больше $ на DeepSeek в день
  (`APPLY_MAX_USD_PER_DAY`), тайм-аут на вакансию и на всю задачу бота.
- Агенту запрещено создавать аккаунты, платить, вводить пароли и проходить капчу; чужие домены
  закрыты. Такие вакансии уходят тебе как «подать вручную» со ссылкой.
- Браузер с постоянным профилем, в котором ты уже залогинен. Пароли агенту не передаются.
- Playwright MCP (`:8931`) — один общий браузер, поэтому подачи идут строго по одной.
- Каждая попытка пишется в `applications`: итоговый JSON агента (с полями формы), причина, токены и стоимость
  (скриншотов пока нет: папка Playwright MCP закрыта для пользователя).

## Порядок сборки

Сначала результат, потом инфраструктура. Следующий этап начинается только после того,
как предыдущий реально работает. Подробные чек-листы — в [docs/guide.md](docs/guide.md#6-дорожная-карта).

1. **Сбор** ✅ LinkedIn через agent Chromium, фильтр по названию, дедупликация, отчёты прогонов —
   [docs/collector-plan.md](docs/collector-plan.md).
2. **Отбор** ✅ код готов. Qwen на Ollama по профилю из Job-Tracker: `found → scored → queued | rejected`,
   склейка повторов, отправка `queued` в To Apply — [docs/overview.md](docs/overview.md#42-отбор-).
   Осталось: сравнить модели на живых данных. Критерий: из 50 живых вакансий в очередь попадают те,
   на которые ты бы подался сам.
3. **Фаза 3** 🔧 код готов: банк ответов `npm run answers`, бот `npm run bot` ([docs/telegram.md](docs/telegram.md)), подача `npm run apply` ([docs/applications.md](docs/applications.md)), агент с защитой ([docs/agent-runner.md](docs/agent-runner.md)), внешние формы (пакет Е). Осталось: пилот внешних форм и приёмка подач с ✅ — [docs/phase3/README.md](docs/phase3/README.md). Порядок: банк ответов →
   Telegram-бот (запуск сбора и оценки, расписание cron, вкл/выкл, отчёты) → подача через DeepSeek +
   Playwright MCP (LinkedIn Easy Apply и внешние формы, «стоп перед Submit», ✅ в Telegram, отметка в Job-Tracker) →
   автоподача. Проба DeepSeek 2026-11-03: форма заполнена за 84 с, около 2 центов.

## Открытые вопросы

- Нужен ли второй источник сбора кроме LinkedIn (remote-доски с API)?
- Связка пользователей Job-Tracker ↔ autopilot: сейчас один токен в `.env` и совпадение email.

Решено: профиль кандидата живёт в Job-Tracker (`GET /api/ai/profile-context`), отобранные вакансии
записываются в его To Apply через AI API, а не через CLI — см. [docs/trackers.md](docs/trackers.md).
Подача берёт вакансии из To Apply в Job-Tracker и отмечает поданные через
`POST /api/ai/jobs/:id/application` (scope `ai:applications:write`) — см. [docs/applications.md](docs/applications.md).
