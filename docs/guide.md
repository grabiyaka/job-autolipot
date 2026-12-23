# Как это работает и как этим пользоваться

Практическое руководство: что делает система, как её один раз настроить, как запускать сбор
и оценку и где смотреть результат. Как всё устроено целиком — в [overview.md](overview.md);
внутреннее устройство сборщика — в [collector-plan.md](collector-plan.md), связь с Job-Tracker —
в [trackers.md](trackers.md), запуск и проверки для разработки — в [development.md](development.md).

Состояние на 2026-11-03: **работают «Сбор» (LinkedIn) и «Отбор»** (оценка локальной qwen по профилю
из Job-Tracker и отправка отобранных в его To Apply). С 2026-11-04 есть Telegram-бот job-autopilot:
сбор и оценка вручную и по расписанию ([ниже](#telegram-бот-и-расписание--npm-run-bot)). Есть код подачи
(`npm run apply`, [ниже](#подача--npm-run-apply)): агент заполняет форму Easy Apply и ждёт твоего ✅;
живой проверки на реальных вакансиях ещё не было.

## 1. Общая схема

```
             ┌──────────────────────────── job-autopilot ────────────────────────────┐
 LinkedIn ──▶│ 1. Сбор          →  2. Отбор           →  3. Подача      →  4. Telegram │
 (agent      │ npm run collect     npm run score         DeepSeek + MCP    отчёт и     │
  Chromium)  │ ✅ работает          ✅ qwen по профилю JT   ⏳                вопросы ⏳   │
             └──────────────┬───────────────────┬────────────────────────────────────┘
                            ▼                   ▼  queued + оценка
             SQLite: server/data/job-autopilot.db       Job-Tracker: To Apply
             jobs · searches · search_runs ·            (профиль кандидата берётся оттуда)
             tracker_profiles · applications · …
```

Каждый этап двигает вакансию по статусам:

```
found ──▶ scored ──▶ queued ──▶ applying ──▶ applied
  │          │                     ├──▶ needs_input  (агенту нужны ответы от тебя)
  │          └──▶ rejected         └──▶ failed
  └──▶ rejected  (отсеяна фильтром по названию ещё при сборе)
```

Сейчас вакансии доходят до `queued`, `rejected` или `skipped` (повтор или уже есть в Job-Tracker).
`applying` и дальше появятся вместе с этапом 3.

## 2. Как устроен сбор

Браузер свой не запускается. Сборщик ходит через **agent Chromium** на этом сервере — тот же,
что использует Telegram-бот local-agent. Это обычный Chromium с постоянным профилем, в котором ты вошёл
в LinkedIn. Доступ к нему — через **брокер** (Unix-сокет `/run/agent-browser/broker.sock`),
который умеет только читать страницы: открыть URL, прочитать текст и ссылки, прокрутить.
Кликать, вводить и отправлять формы он не может.

Один прогон `npm run collect -- … --source linkedin --query "node.js" --location Remote`:

1. Открывает классическую выдачу `linkedin.com/jobs/search/?keywords=node.js&f_WT=2&sortBy=DD&skipRedirect=true`
   (свежие сначала; `Remote` — фильтр удалённой работы; `skipRedirect=true` не даёт LinkedIn
   увести на новый AI-поиск `/jobs/search-results/`, где нет ссылок на вакансии).
2. Ждёт, пока появятся карточки, и прокручивает список по одному экрану: после каждого шага
   читает ссылки `/jobs/view/<id>/` с названиями и добавляет новые (список виртуализирован —
   карточка появляется, только когда побывала на экране). Стоп: 25 карточек, 2 чтения подряд без
   новых или 8 шагов. Обычно набирается все 25 карточек страницы.
3. Отбрасывает вакансии, которые у тебя уже есть в базе.
4. **Фильтр по названию** (`--include`, `--exclude`): неподходящие сохраняются как `rejected`
   с причиной, их страница не открывается. Это экономит ~8 с на вакансию.
5. Каждую прошедшую открывает (пауза 4 с между вакансиями) и берёт со страницы компанию,
   локацию, описание и признак Easy Apply. Сохраняет как `found`.
6. Через 6–12 с переходит на следующую страницу выдачи (`start=25, 50, …`), всего до 4 страниц.
7. Останавливается, когда: выдача кончилась (`end`); на странице нет новых — дальше уже
   известные (`known`); дошёл до 4 страниц (`limit`); Ctrl+C или `--max-minutes` (`aborted`);
   ошибка (`error`).

Сборщик **не оценивает** вакансии и **не смотрит** на Easy Apply — он только собирает.
Easy Apply записывается как признак (`raw.easyApply`) для этапа подачи. Подаваться будем на все.

Время (оценка по паузам в коде, на живом прогоне не замерено): прокрутка страницы выдачи — до ~20 с,
каждая открытая вакансия — пауза 4 с плюс ~4–5 с на загрузку, между страницами 6–12 с. Без фильтра
это ~3,5–4 минуты на страницу из 25 вакансий и до ~15 минут на запрос (4 страницы, до 100 вакансий).
Фильтр по названию сокращает время пропорционально отсеянным: их страницы не открываются.
Второй прогон того же поиска в тот же день обычно заканчивается на первой странице (`known`).

## 3. Первый запуск (один раз)

Все команды — из корня проекта `~/projects/job-autopilot`.

```bash
npm run setup          # создаёт .env из .env.example (случайный JWT_SECRET); существующий не трогает
npm run install:all    # зависимости server и client
npm run db:generate    # Prisma Client
npm run db:migrate     # создаёт/обновляет базу; повторяй после каждого git pull с новыми миграциями
npm --prefix server run build
npm run user:create -- --email illia.herasymets@gmail.com --name Illia   # пароль спросит в терминале
```

Проверь браузер и вход в LinkedIn:

```bash
npm run browser:check                                            # брокер жив? (только чтение)
npm run browser:check -- --open https://www.linkedin.com/jobs/   # видна страница вакансий от твоего имени?
```

Во втором выводе должны быть ссылки вроде `/in/<твой-профиль>/`. Если вместо этого страница
логина — войди в LinkedIn в agent Chromium через noVNC (`http://127.0.0.1:6080` на сервере;
снаружи — через SSH-туннель или Tailscale).

### Что в `.env`

`npm run setup` заполняет почти всё сам. Для сбора и оценки важны:

| Переменная | Значение | Зачем |
|---|---|---|
| `DATABASE_URL` | `file:./data/job-autopilot.db` | база (путь относительно `server/`) |
| `AGENT_BROWSER_SOCKET` | `/run/agent-browser/broker.sock` | брокер agent Chromium |
| `OLLAMA_URL` | `http://127.0.0.1:11434` | сервер Ollama |
| `OLLAMA_MODEL` | `qwen3.5:4b` | модель для оценки |
| `OLLAMA_NUM_CTX`, `OLLAMA_TIMEOUT_MS` | `8192`, `120000` | контекст и таймаут одного запроса |
| `JOB_TRACKER_URL`, `JOB_TRACKER_TOKEN` | **заполнить вручную** | профиль кандидата и To Apply; без них `npm run score` не запускается |

Остальное (`JWT_SECRET`, `PORT`, `APP_ORIGIN`, …) нужно веб-серверу и Swagger. Полный список —
в [overview.md](overview.md#7-настройка).

### Оценка: Ollama и Job-Tracker

1. Ollama запущена (системный сервис: `systemctl status ollama` → active) и модель скачана:
   `ollama pull qwen3.5:4b` (или та, что в `OLLAMA_MODEL`).
2. В Job-Tracker заполнен профиль и создан токен:
   `npm run cli -- auth tokens create … --scopes ai:profile:read,ai:jobs:read,ai:jobs:write,ai:jobs:evaluate`
   (команда репозитория Job-Tracker). Подаче нужен ещё `ai:applications:write`, командам со страницы JT —
   `ai:autopilot` ([job-tracker-remote.md](job-tracker-remote.md)). URL и токен — в `JOB_TRACKER_URL` и `JOB_TRACKER_TOKEN`.
3. Email пользователя autopilot должен совпадать с email владельца токена в JT: так пользователь
   «привязан». Проверка: `GET /api/tracker/status` → `linked: true` ([trackers.md](trackers.md)).

## 4. Ежедневное использование

### Первый полный цикл — по шагам

Как сбор переходит в оценку qwen: **никакого переключения нет, связка — статус в базе.**
Сбор пишет вакансии как `found`. Оценка (`npm run score`) берёт из базы *все* `found` этого
пользователя, включая оставшиеся с прошлых прогонов, и по одной отправляет их в Ollama
(модель из `OLLAMA_MODEL`, сейчас `qwen3.5:4b`). `npm run cycle` просто делает оба шага подряд
в одном процессе. Ollama — системный сервис, отдельно её запускать не нужно; первая вакансия идёт
~45 с (модель загружается в GPU), дальше ~14 с на каждую.

В первый раз лучше пройти по шагам и смотреть результат на каждом. Все команды — из корня проекта.

**0. Всё ли живо** (секунды):

```bash
npm run browser:check -- --open https://www.linkedin.com/jobs/   # LinkedIn залогинен
ollama list | grep qwen3.5                                       # модель скачана
npm run score -- --user illia.herasymets@gmail.com --limit 1 --dry-run   # JT отвечает, пользователь привязан
```

Последняя команда ничего не пишет. Успех — строка `профиль rev N`: профиль из JT получен. Если в базе
уже есть `found`, она заодно оценит одну вакансию, то есть проверит и Ollama; если нет — `queued 0, rejected 0…`,
и Ollama проверится на шаге 2. Ошибки — в [разделе 5](#5-если-что-то-не-так).

**1. Сбор** (~2–4 минуты): сначала с `--dry-run`, посмотреть, что отсеет фильтр по названию,
потом та же команда без него:

```bash
npm run collect -- --user illia.herasymets@gmail.com --source linkedin \
  --query "node.js" --location Remote \
  --include "node,typescript,javascript,full stack,fullstack,backend,frontend,software engineer" \
  --exclude "java,android,ios,c++,qa,data engineer,machine learning,devops,sap,abap"
```

**2. Пробная оценка** на нескольких вакансиях, без записи:

```bash
npm run score -- --user illia.herasymets@gmail.com --limit 5 --dry-run
```

Смотри на строки `+`/`−`: согласен ли ты с оценками и причинами.

**3. Оценка всех найденных**, пока без отправки в Job-Tracker (~14 с на вакансию: 50 вакансий ≈ 12 минут):

```bash
npm run score -- --user illia.herasymets@gmail.com --no-push
```

**4. Посмотреть результат** — в терминале или Swagger ([ниже](#где-смотреть-результат)). Если модель
отклонила то, на что ты подался бы, верни вакансию в `queued` (`PATCH /api/jobs/{id}`).

**5. Отправить отобранное в Job-Tracker:**

```bash
npm run score -- --user illia.herasymets@gmail.com
```

Новых `found` уже нет, поэтому оценка ничего не делает, а `queued` уходят в JT:
`Job-Tracker: отправлено N, …`. Проверь их в JT в списке **To Apply** — с оценкой, verdict и причиной.

**Дальше — одной командой.** Когда шаги выше проверены, ежедневный прогон — это `npm run cycle`
с тем же поиском (сбор → оценка → отправка), см. [ниже](#сбор-оценка-и-отправка-одной-командой--npm-run-cycle):

```bash
npm run cycle -- --user illia.herasymets@gmail.com --source linkedin \
  --query "node.js" --location Remote \
  --include "node,typescript,javascript,full stack,fullstack,backend,frontend,software engineer" \
  --exclude "java,android,ios,c++,qa,data engineer,machine learning,devops,sap,abap"
```

Повторный сбор безопасен: вакансии, которые уже есть в базе (по URL), не пишутся второй раз, а
повторы с тем же названием и компанией не оцениваются заново (строки `=`).

### Разовый прогон — основной способ сейчас

Сначала пробный (`--dry-run` ничего не пишет, только печатает):

```bash
npm run collect -- --user illia.herasymets@gmail.com --source linkedin \
  --query "node.js" --location Remote \
  --include "node,typescript,javascript,full stack,fullstack,backend,frontend,software engineer" \
  --exclude "java,android,ios,c++,qa,data engineer,machine learning,devops,sap,abap" \
  --dry-run
```

Вывод:

```
linkedin «node.js» стр. 1: карточек 25, новых 25, отсеяно по названию 14
  − Senior DevOps Engineer (название: исключено «devops») https://www.linkedin.com/jobs/view/…/
  + Lead Fullstack Engineer (Typescript/Node.js) with German — Blexity https://www.linkedin.com/jobs/view/…/
…
linkedin «node.js» (Remote)
  страниц 4, карточек 100, новых 100, из них отсеяно по названию 57; не записано (--dry-run), некорректных 0
  остановка: достигнут предел страниц источника
```

`+` — пойдёт дальше (сохранится как `found`), `−` — отсеяна по названию (сохранится как `rejected`).
Если список устраивает — та же команда **без `--dry-run`** запишет всё в базу.

Параметры:

| Флаг | Что делает |
|---|---|
| `--query` | что искать на LinkedIn (ищет широко: в выдаче будут и нерелевантные) |
| `--location` | `Remote` — только удалённые; иначе город или страна (`"Dublin, Ireland"`) |
| `--include` | через запятую; в названии должно быть хотя бы одно слово. Пусто — любое |
| `--exclude` | через запятую; любое слово отсеивает. Сильнее `--include` |
| `--easy-apply` | только вакансии с кнопкой LinkedIn Easy Apply (`f_AL=true`); с сохранёнными поисками — на этот прогон |
| `--dry-run` | только печать, без записи |
| `--max-minutes` | предел времени (по умолчанию 60). Ctrl+C тоже останавливает, дописав страницу |

Слова фильтра ищутся целиком и без учёта регистра: `java` отсеет «Java Developer», но не
«JavaScript Developer»; `node` найдёт «Node.js»; `c++` и `.net` пишутся как есть.
Фильтр грубый: «Embedded Software Engineer» пройдёт через `software engineer`. Точный отбор — этап 2.

### Сохранённые поиски — для расписания

Поиск можно сохранить в базе, тогда `npm run collect` без аргументов прогонит все включённые
поиски и запишет отчёт каждого в `search_runs`. Проще всего завести поиск в Telegram-боте:
`/search node.js | Remote | +node,backend | -java` (по умолчанию только Easy Apply, `all` — все вакансии),
удалить — кнопкой 🗑 в `/searches` ([подробно](telegram.md#команды-)). Или через API:

1. `npm run dev` — поднимает API на `:3400`.
2. Открой `http://localhost:3400/docs` (Swagger; с другой машины — через SSH-туннель).
3. `POST /api/auth/login` с `{ "email": "…", "password": "…" }` — cookie сессии поставится сам.
4. `POST /api/searches`:
   ```json
   { "source": "linkedin", "keywords": "node.js", "location": "Remote",
     "includeTitle": ["node", "typescript", "backend"], "excludeTitle": ["java", "qa"] }
   ```
5. Дальше: `npm run collect` (все поиски) или `npm run collect -- --user <email>` (только твои).

Там же: `GET /api/searches` — список, `PATCH /api/searches/{id}` — изменить или выключить
(`{"enabled": false}`), `GET /api/searches/{id}/runs` — история прогонов.

### Оценка найденных — `npm run score`

После сбора у тебя вакансии в `found`. Оценка проходит по ним всем (старые первыми), ставит
`queued` / `rejected` / `skipped` и в конце отправляет `queued` в Job-Tracker. Сначала пробно:

```bash
npm run score -- --user illia.herasymets@gmail.com --limit 10 --dry-run
```

Вывод (фрагмент живого прогона 2026-11-03 с `--no-push`: 10 вакансий, причины сокращены; строки `=`, `~` и `!`
в нём не встретились, их формат — ниже):

```
illia.herasymets@gmail.com
  − 45 Senior Full Stack Product Engineer (TypeScript) — Maze: Эта вакансия требует уровня Senior с опытом более 8 лет…
  + 75 Backend Software Engineer - AI Finance Agent — BJAK: Кандидат имеет необходимый опыт и навыки для роли бэкенд-инженера в финтехе…
  − 25 Staff Backend Engineer (all genders) – Remote within the EU — F11: Эта вакансия требует уровня Staff Engineer…
  …
  модель qwen3.5:4b, профиль rev 1, порог 50
  queued 1, rejected 9, skipped 0, ошибок 0; ~16.6 с на вакансию, токены 43453/2540
  Job-Tracker: не отправлялось (--no-push)
```

Остальные виды строк:

```
  = повтор <название> — <компания> ← <название> — <компания> (<id двойника>)
  ~ статус сменился <название> — <компания>: оставлена как есть
  ! ошибка <название> — <компания>: Ollama: ответ не разобран после повтора (…)
```

С `--dry-run` последняя строка — `не записано (--dry-run), в Job-Tracker не отправлено`.

`+` в очередь (оценка ≥ порога), `−` отклонена (причина — текст после двоеточия, он же `why`),
`=` повтор уже оценённой вакансии (модель не спрашивается), `~` статус сменился во время оценки,
`!` ошибка ответа модели — вакансия остаётся `found` и будет оценена в следующий раз.

Без `--dry-run` всё пишется в базу, и последняя строка становится отчётом Job-Tracker:

```
  Job-Tracker: отправлено 1, повторы 0, уже подавался 0, дослано оценок 0, осталось 0
```

| Флаг | Что делает |
|---|---|
| `--user` | только этот пользователь; без него — все активные (не привязанные к JT пропускаются) |
| `--limit N` | не больше N вакансий на пользователя |
| `--dry-run` | только печать: ничего не пишет и не отправляет в JT |
| `--model NAME` | другая модель Ollama на этот прогон (удобно сравнивать модели с `--dry-run`) |
| `--threshold N` | порог для `queued`, по умолчанию 50 |
| `--no-push` | оценить, но не отправлять в JT (отправить потом: `POST /api/tracker/push` или следующий `npm run score`) |

Ctrl+C дописывает текущую вакансию и останавливает прогон; отправка в JT после Ctrl+C не делается.
Пользователь, не привязанный к JT, печатается как «пропущен» (с `--user` — код выхода 1).
За один прогон в JT уходит не больше 50 вакансий (лимит JT — 60 запросов в минуту), остаток —
`осталось N` — уйдёт следующим прогоном. Как устроена оценка и почему так — [overview.md](overview.md#42-отбор-).

### Какую модель брать — сравнение на живых данных

Модели сравниваются на одних и тех же вакансиях: `npm run score -- --user … --dry-run --model <модель>`
(ничего не пишется). Прогон 2026-11-03 на копии базы: 17 вакансий LinkedIn, профиль JT rev 1, GTX 1060.

| Модель | Скорость | Итог |
|---|---|---|
| `qwen3.5:4b` | ~14 с на вакансию (первая, с загрузкой модели, — ~45 с) | JSON валиден в 100% ответов. При пороге 50 в `queued` 4 из 17: BJAK ×3 (85, 85, 75) и Tether AgenticOps (75). Остальные — Senior 5+ и Staff — получили 15–45 и ушли в `rejected` с понятными причинами («требует 5+ лет…», «нужна степень…», «работа из Германии без права работы в ЕС») |
| `qwen3:4b-instruct-2507-q4_K_M` | ~18 с на вакансию | оценивает ниже: 0 из 17 набрали ≥ 70 |

Поэтому по умолчанию стоит `qwen3.5:4b`. Порог снижен с 70 до 50 по твоему решению: на этих 17 вакансиях
ты подался бы на всё, кроме совсем неподходящих, а модель строга к Senior-вакансиям. Если отбор окажется
слишком строгим или мягким, порог можно подобрать флагом `--threshold` в `--dry-run`, не меняя код.
Учти: `queued` с оценкой 50–69 приходят в Job-Tracker как `WEAK_FIT` ([trackers.md](trackers.md#отправка-вакансий)).

### Сбор, оценка и отправка одной командой — `npm run cycle`

Один прогон конвейера: сохранённые поиски (или разовый поиск) → оценка всех `found`, включая
оставшиеся с прошлых прогонов → отправка `queued` в Job-Tracker. Это то, что потом будет запускать
таймер. Пробно:

```bash
npm run cycle -- --user illia.herasymets@gmail.com --dry-run
npm run cycle -- --user illia.herasymets@gmail.com --source linkedin --query "node.js" --location Remote \
  --exclude "java,android,qa" --dry-run      # разовый поиск вместо сохранённых
npm run cycle -- --user illia.herasymets@gmail.com --skip-collect   # только оценка и отправка
```

| Флаг | Что делает |
|---|---|
| `--user` | только этот пользователь (сбор и отбор); без него — все активные |
| `--source`, `--query`, `--location`, `--include`, `--exclude` | разовый поиск, как в `npm run collect`; нужны `--user`, `--source` и `--query`; с `--skip-collect` не сочетаются |
| `--skip-collect` | без сбора: только оценка уже найденных и отправка |
| `--dry-run` | сбор и оценка без записи; в JT ничего не уходит |
| `--no-push` | оценить, но не отправлять в JT |
| `--max-minutes N` | общий предел на весь прогон (по умолчанию 60): что не потратил сбор, достаётся отбору; если время кончилось во время сбора, отбор не запускается |
| `--model`, `--threshold` (0–100, по умолчанию 50), `--limit` (1–10000, самые старые `found`) | как в `npm run score` |

Вывод идёт секциями `== Сбор ==` и `== Отбор ==` (строки те же, что у `collect` и `score`),
в конце — итог тремя строками (формат из `scripts/pipeline-cli.ts`, числа условные):

```
Итог цикла:
  сбор: поисков 1, новых 51, отсеяно по названию 29, записано 51; остановка: достигнут предел страниц источника ×1
  отбор: queued 6, rejected 14, skipped 2, ошибок 0
  Job-Tracker: отправлено 6, повторы 0, уже подавался 0, дослано оценок 0, отклонено JT 0, осталось 0
```

Что бывает при сбоях:

| Ситуация | Что делает `cycle` |
|---|---|
| брокер браузера не отвечает | сбор пропущен, отбор идёт по уже найденным |
| ошибка источника (например, вход в LinkedIn) | код выхода 1, но отбор всё равно идёт |
| Ollama недоступна или модель не скачана | отбор останавливается, код выхода 1 |
| JT не настроен (`JOB_TRACKER_*` пусты) | отбор пропущен, код выхода 1 |
| пользователь не привязан к JT | он пропущен (с `--user` — код выхода 1) |
| Ctrl+C или истёк `--max-minutes` во время отбора | текущая вакансия дописывается, в JT не отправляется |

### Другие биржи через агента — `npm run hunt`

Пока у Indeed, Djinni, Remote OK, Wellfound (и любой другой биржи по https-адресу) нет своего сборщика,
их читает агент Claude на подписке через тот же браузер ([hunt.md](hunt.md)). Поиск заводится в боте:
`/search @indeed node.js | Ireland | +node | -java` (или `POST /api/searches` с `source: "agent"` и `site`).
Задача отдельная от `cycle`: агент собирает выдачу и описания новых вакансий, затем идут обычные
отбор и отправка в JT.

```bash
npm run hunt -- --user illia.herasymets@gmail.com --site djinni --query "node.js" --limit 3 --dry-run --skip-score   # проба
npm run hunt -- --user illia.herasymets@gmail.com            # сохранённые поиски @сайт → оценка → JT
```

| Флаг | Что делает |
|---|---|
| `--site`, `--query`, `--location`, `--include`, `--exclude` | разовый поиск вместо сохранённых (нужны `--user`, `--site`, `--query`); `--site` — `indeed`, `djinni`, `remoteok`, `wellfound` или https-адрес |
| `--limit N` | описаний новых вакансий на поиск (1–50, по умолчанию 10); остальные новые — в следующий прогон |
| `--dry-run` | агент работает и тратит, но ничего не записывается; в JT ничего не уходит |
| `--skip-score` | только сбор через агента |
| `--no-push`, `--threshold`, `--model`, `--max-minutes` | как в `npm run cycle` |

Строка отчёта на поиск: `djinni «node.js»: карточек 20, новых 20, с описанием 3, отсеяно по названию 0, 1 мин, $0.30`.
Капча или вход: `indeed: нужна капча/вход — пропущено`. Браузер занят другой задачей — прогон не начинается.
Дневной предел — `HUNT_MAX_USD_PER_DAY` (по умолчанию $5 по ценам Claude; на подписке условно).

### Банк ответов — `npm run answers`

Типовые ответы на вопросы форм откликов: агент подачи (фаза 3) берёт их отсюда, а не угадывает.
Ответ может быть и **правилом** (как считать зарплату, что нельзя подтверждать): агент получает
весь банк списком «вопрос → ответ» и выполняет его как инструкции. Веб-страницы для банка нет,
CLI, HTTP API и Telegram-бот (`/answers`, `/answer <вопрос> = <ответ>`, `origin: telegram`).

```bash
npm run answers -- --user illia.herasymets@gmail.com list
npm run answers -- --user illia.herasymets@gmail.com set "<вопрос>" "<ответ>"
npm run answers -- --user illia.herasymets@gmail.com delete <id>    # id из list
```

Вопрос сравнивается по ключу, а не по тексту: регистр, `*`, пунктуация, служебные слова
(`please`, `how many`, `working with`, `do you have`, `of`, `the`…) и порядок слов не важны.
«Years of experience working with TypeScript*» и «How many years of TypeScript experience?» — один
вопрос, второй `set` заменит ответ первого. Отрицания (`not`, `no`, `never`, `without`) и числа
значимы: «Are you authorized…» и «Are you not authorized…» — разные вопросы.

Начальные ответы (заводятся один раз, этими командами):

```bash
U="--user illia.herasymets@gmail.com"
npm run answers -- $U set "Years of experience with TypeScript" "1"
npm run answers -- $U set "Email address" "illia.herasymets@gmail.com"
npm run answers -- $U set "Resume / CV" "upload the resume file at the exact path given in the instructions (a copy of /srv/agent-files)"
npm run answers -- $U set "Consent to data processing / privacy policy for this application" "Yes"
npm run answers -- $U set "Other legal declarations, account creation, passwords, payment, captcha" "never — stop with blocked"
npm run answers -- $U set "Cover letter / message to recruiter (optional)" "leave empty"
npm run answers -- $U set "Expected salary / rate" "Expected salary: base the number on the posting. \
If the posting gives a range, answer inside it, never below the profile minimum (40 000 EUR/year). \
If it gives no range, answer the profile target (48 000 EUR/year). Convert units when the field asks \
for them: month = year / 12, hour = year / 2080. If the field allows text, give a range and say it is \
open to discussion. If the posting's range is entirely below the minimum, do not answer: stop with needs_input."
npm run answers -- $U list
```

Годы по остальным технологиям не заведены: агент спросит их при первой встрече, ответ попадёт в банк.
Зарплатное правило — из [phase3/a-answers.md](phase3/a-answers.md#правило-по-зарплате); минимум и цель
там для наглядности, агент сверяет их с профилем JT.

HTTP API (нужен вход, видны только свои ответы): `GET /api/answers`, `PUT /api/answers`
с `{question, answer}` (запись по ключу, `origin: manual`), `DELETE /api/answers/:id` (чужой или
несуществующий — 404). Схемы — в Swagger `/docs`.

### Telegram-бот и расписание — `npm run bot`

Бот — пульт конвейера: запустить сбор или оценку сейчас, завести расписание, включить его и
выключить, получить отчёт. Отвечает только чату `TELEGRAM_CHAT_ID`, другим молчит. Работает от имени
`BOT_USER` (email), а если тот не задан — единственного активного пользователя. Подробно —
[telegram.md](telegram.md).

```bash
npm run bot          # в терминале; Ctrl+C останавливает текущую задачу и бота
```

Под systemd — пример юнита [deploy/job-autopilot-bot.service](../deploy/job-autopilot-bot.service)
(ставится вручную, команды в комментарии файла). На home-server бот работает пользовательским юнитом без
sudo: `systemctl --user restart|status job-autopilot-bot`, логи — `journalctl --user -u job-autopilot-bot -f`
([telegram.md](telegram.md)).

Все команды есть в меню «/» слева от поля ввода (бот регистрирует его при старте), печатать их не нужно.
`/start` показывает «С чего начать»: `/search …` → `/cycle` → `/search @indeed …` и `/hunt` → `/queued` → `/apply` → `/pending`.

| Команда | Что делает |
|---|---|
| `/status` | вакансии по статусам, что идёт сейчас, последние 5 запусков, ближайшие по расписанию |
| `/cycle` · `/collect` · `/score` (или `/run cycle` …) | запустить сейчас; в конце — отчёт и лучшие `queued` со ссылками |
| `/hunt` (`/run hunt limit=5`) | другие биржи через агента: поиски `@сайт` → описания новых (до `limit` на поиск) → оценка → JT ([hunt.md](hunt.md)) |
| `/stop` | остановить задачу: текущая страница или вакансия дописывается |
| `/schedule` | расписания с кнопками вкл/выкл и «удалить» |
| `/schedule cycle 0 9,18 * * *` | создать (выключенным) или заменить расписание задачи |
| `/on cycle` · `/off cycle` | включить или выключить расписание |
| `/searches` | сохранённые поиски с кнопками вкл/выкл и 🗑 |
| `/search node.js \| Remote \| +node \| -java` | добавить поиск LinkedIn (только Easy Apply; `all` — все) |
| `/search @indeed node.js \| Ireland \| +node \| -java` | поиск через агента: `@indeed`, `@djinni`, `@remoteok`, `@wellfound`, `@https://…`; собирает `/hunt` |
| `/queued` | 10 лучших отобранных: оценка, название, компания, ссылка |
| `/answers` · `/answer <вопрос> = <ответ>` | банк ответов: посмотреть, добавить |
| `/login` | проверить вход в LinkedIn в браузере агента; нет входа — войти с телефона ([подробно](telegram.md#вход-в-linkedin-)) |
| `/apply` (`/run apply`) · `/pending` | заполнить формы из To Apply (стоп перед Submit), формы с ✅ / ❌ и вопросы агента ([подача](#подача--npm-run-apply)) |

Флаги к `/run` и `/schedule` пишутся после команды как `ключ=значение`: `limit=N` и `threshold=N`
(score, cycle, hunt; у hunt `limit` — описаний на поиск), `max=минуты` (предел прогона, по умолчанию 60),
`easy` (только Easy Apply; collect, cycle), `skip-collect` (cycle). `dry-run` и `no-push` в боте нет.
Пример: `/schedule cycle 0 9,18 * * * limit=40`, `/schedule hunt 0 8 * * * limit=5` и `/on hunt`.

- Cron читается в `Europe/Dublin` (`SCHEDULE_TIMEZONE`), переход на зимнее и летнее время учитывается.
  Запуск, пропущенный не больше 6 часов назад (бот был выключен, машина спала), догоняется один раз, более старый — нет.
- Одна задача за раз. Пока она идёт, ручные запуски отвечают «занято: cycle, запущено N мин назад» и пишутся в
  историю как `busy`, а плановые и заполнение форм после ответов ждут в [очереди](telegram.md#очередь-); `/stop` её очищает. Занятый браузер (`npm run collect` в терминале)
  бот тоже видит: `/run collect` и `/run hunt` отвечают «занято: браузер — …», `cycle` пропускает сбор и делает отбор.
- После `/run` отчёт приходит всегда. После планового запуска — только при новых `queued` или ошибках,
  а «занято» и ошибки — всегда (`BOT_SCHEDULED_REPORT=always` — после каждого).

### Подача — `npm run apply`

Агент заполняет форму LinkedIn Easy Apply или форму на сайте компании / ATS (Greenhouse, Lever, Ashby…)
и **останавливается перед отправкой**; отправляешь ты, после проверки. Вакансии берутся из **Job-Tracker
To Apply** (что лишнее — убери там вручную), по одной, старые первыми. Сайты с аккаунтом или капчей (Workday,
iCIMS, Taleo) агент не трогает: вакансия становится «подать вручную» со ссылкой. Подробно — [applications.md](applications.md).

Перед первым запуском:

1. В `.env`: `JOB_TRACKER_URL`/`JOB_TRACKER_TOKEN` (токену нужен scope `ai:applications:write`), цены
   `DEEPSEEK_PRICE_*`, `APPLY_CV_FILE` — имя файла резюме в `/srv/agent-files` (пусто — единственный PDF там).
   Лимиты: `APPLY_MAX_PER_RUN=5`, `APPLY_MAX_USD_PER_DAY=0.5`.
2. Миграция базы: `npm run db:migrate`.
3. В LinkedIn должен быть вход в agent Chromium, а нужный email — среди адресов аккаунта
   (иначе агент оставит предзаполненный и скажет об этом). Без входа вакансии LinkedIn не заполняются и ждут в To Apply;
   бот предупредит, войти можно с телефона ([вход в LinkedIn](telegram.md#вход-в-linkedin-)).
4. Банк ответов заполнен ([выше](#банк-ответов--npm-run-answers)).

```bash
npm run apply -- --user <email> --limit 1          # заполнить одну, смотреть в noVNC http://127.0.0.1:6080
npm run apply -- --user <email> --job <id>         # конкретную вакансию (id здесь или в Job-Tracker)
npm run apply -- --user <email> --list             # что ждёт ✅ (с заполненными полями) и открытые вопросы
npm run apply -- --user <email> --submit <applicationId>   # отправить; в JT вакансия станет APPLIED
npm run apply -- --user <email> --reject <applicationId>   # отказаться
npm run apply -- --user <email> --manual-applied <applicationId>   # «подал сам» по ссылке; в JT станет APPLIED
npm run apply -- --user <email> --answer <questionId> "<ответ>"   # ответ → банк, вакансия снова в очереди
npm run apply -- --user <email> --requeue-login --dry-run  # что ушло в «подать вручную» без входа в LinkedIn; без --dry-run — вернуть
```

Что бывает с вакансией после заполнения:

- **ждёт ✅** — проверь поля (в `--list` или в noVNC) и отправь `--submit` или кнопкой ✅ в боте;
  внешнюю форму агент после ✅ заполняет заново и отправляет (пара минут);
- **подать вручную** (`manual`) — аккаунт, капча, Workday: открой ссылку, подай сам и нажми «✅ подал сам»
  (или `--manual-applied`). Или с телефона: «🖥 Открыть браузер» → зарегистрируйся или войди в браузере агента
  (Mini App в Telegram, только через Tailscale) → «✅ Аккаунт готов», и агент заполнит форму сам
  ([удалённый браузер](telegram.md#удалённый-браузер-));
- **нужен ответ** — агент не нашёл ответа на обязательный вопрос: ответь `--answer` или реплаем в боте,
  следующий прогон заполнит форму заново уже с этим ответом;
- **skipped** — вакансия закрыта, не проходит вопрос-фильтр или ты отказался ❌ (причина в `why`);
- **failed** — агент не справился; повторить: `--job <id>`.

Если Job-Tracker не ответил при отправке, вакансия всё равно `applied`, а отметка в JT уйдёт при
следующем `npm run apply`. В боте то же: `/run apply limit=3`, затем ✅ / ❌ на каждую форму; расписание
только заполняет (`/schedule apply 0 10 * * 1-5`), отправка — всегда твоим ✅.

### Где смотреть результат

Веб-страницы вакансий пока нет. Варианты:

- **Вывод самих команд.** `collect`, `score` и `cycle` печатают каждую вакансию строкой
  `+`/`−` с оценкой и причиной — это первый и самый быстрый взгляд.
- **Терминал, прямо из базы** (только чтение, сервер запускать не нужно). Из корня проекта;
  последний аргумент — статус (`queued`, `rejected`, `found`, …):

  ```bash
  cd server && node -e '
  const db = require("better-sqlite3")("data/job-autopilot.db", { readonly: true });
  console.table(db.prepare("select status, count(*) n from jobs group by status").all());
  for (const j of db.prepare("select score, title, company, why, url from jobs where status = ? order by score desc").all(process.argv[1]))
    console.log(`${j.score}  ${j.title} — ${j.company}\n     ${j.why}\n     ${j.url}`);
  ' queued; cd ..
  ```

  Сначала таблица «сколько в каком статусе», потом вакансии этого статуса от лучшей оценки к худшей.
  У отсеянных фильтром по названию оценки нет (`null`), причина — `название: исключено «…»`
  или `название: нет ни одного из …`.
- **Swagger** (`npm run dev`, `http://localhost:3400/docs`, после входа):
  `GET /api/jobs?status=queued&sort=score` — отобранные от лучшей оценки, `GET /api/jobs?status=found` — найденные, `GET /api/jobs?status=rejected` — отсеянные с причиной
  в `why`, `GET /api/jobs/{id}` — с описанием, `GET /api/jobs/summary` — счётчики по статусам.
- Вернуть отсеянную в работу: `PATCH /api/jobs/{id}` с `{"status": "queued"}`. Она уйдёт в JT
  при следующем `npm run score` (или `POST /api/tracker/push`), но без оценки, если модель её не оценивала.
- **Job-Tracker**, список To Apply: отобранные вакансии с оценкой, verdict и причиной.
  Состояние связи — `GET /api/tracker/status`, профиль, по которому оценивали, — `GET /api/tracker/profile`.

## 5. Если что-то не так

| Симптом | Причина и что делать |
|---|---|
| `DATABASE_URL не задан` | нет `.env`: `npm run setup` в корне |
| `Активный пользователь … не найден` | `npm run user:create -- --email … --name …`; проверь email (одна `@`) |
| `BrowserUnavailableError: browser broker is not running` | не запущен agent Chromium/брокер: `systemctl status agent-browser-broker agent-chromium` |
| `LinkedIn требует вход или проверку (/login …)`, `в браузере агента нет входа в LinkedIn` | сессия LinkedIn истекла или капча: `/login` в боте → «🖥 Открыть браузер» (или noVNC), войди, «✅ Я вошёл» |
| `вход в LinkedIn проверить не удалось` | брокер недоступен или страница непонятная: `npm run browser:check`, затем `/login` |
| `BrowserBlockedError: blocked by browser policy` | URL не в allow-list брокера (сейчас разрешены только `linkedin.com` и `example.com`) |
| `page changed while reading …` | вкладку увёл кто-то другой (Telegram-бот local-agent) — не давай ему задач с браузером во время сбора |
| `карточек 7` вместо 25 на странице | LinkedIn не догрузил выдачу за 8 шагов прокрутки; недобранное попадёт в следующий прогон |
| `LinkedIn открыл AI-поиск (/jobs/search-results) вместо обычной выдачи` | LinkedIn проигнорировал `skipRedirect=true` и увёл аккаунт на новый AI-поиск, где нет ссылок на вакансии. Поиски LinkedIn в этом прогоне остановлены. Открой выдачу в agent Chromium через noVNC и проверь, что это `/jobs/search/`; если LinkedIn поменял поведение, нужна правка `LinkedinParser.ts` (`searchUrl`) |
| в описании мусор или пустая компания | LinkedIn поменял вёрстку или интерфейс не английский — сохрани страницу как фикстуру и поправь `LinkedinParser.ts` |
| `Job-Tracker не настроен: задайте JOB_TRACKER_URL и JOB_TRACKER_TOKEN` | `npm run score` без JT не работает: профиль берётся оттуда. Заполни обе переменные в `.env` |
| `пропущен: не привязан к Job-Tracker` | email пользователя autopilot не совпадает с владельцем токена JT. Проверь email или создай токен под нужным пользователем JT |
| `пропущен: Job-Tracker отклонил токен (HTTP 401/403)` | токен неверный, отозван или без нужного scope — создай новый со всеми четырьмя scopes |
| `остановлен: модель недоступна — Ollama … недоступна: …ECONNREFUSED` | Ollama не запущена: `systemctl status ollama` или `ollama serve`; проверь `OLLAMA_URL` |
| `остановлен: модель недоступна — Ollama HTTP 404: model "…" not found` | модель не скачана: `ollama pull <модель>` или поправь `OLLAMA_MODEL` / `--model` |
| `…нет ответа за 120000 мс` | модель не успевает (холодный старт, слабая GPU): повтори или увеличь `OLLAMA_TIMEOUT_MS` |
| `! ошибка …: промпт занял N токенов при пределе …` | профиль + описание не влезли в контекст: увеличь `OLLAMA_NUM_CTX` или сократи профиль в JT |
| `профиль rev N (из кеша: Job-Tracker недоступен)` | JT не ответил или вернул 429 — оценка идёт по сохранённой копии профиля; это не ошибка |
| `Job-Tracker: ошибка — Job-Tracker: превышен лимит запросов…` (429) | лимит JT 60 запросов в минуту; созданное не потеряется, остаток и оценки дошлются следующим прогоном через минуту |
| `Job-Tracker: … осталось N` | в одну пачку уходит до 50 вакансий; запусти `npm run score` ещё раз |

Важно: вкладка agent Chromium **одна** и общая с Telegram-ботом local-agent. Пока идёт сбор
(вручную или по расписанию бота job-autopilot), не давай ему задания с браузером: lock job-autopilot
защищает только от своих же задач.

## 6. Дорожная карта

Правило: следующий этап начинается, когда предыдущий реально работает на живых данных.

### Этап 1. Сбор — ✅ готов (LinkedIn)

- [x] Ядро прогона: дедуп, лимиты, паузы, изоляция ошибок, отчёты (`search_runs`)
- [x] Подключение к agent Chromium через брокер, `npm run browser:check`
- [x] Модуль LinkedIn, проверен на живом сайте (51 вакансия за прогон, компания и описание у всех)
- [x] Фильтр по названию (`--include` / `--exclude`), отсеянные — `rejected` с причиной
- [ ] Удобное заведение сохранённых поисков из терминала (сейчас только API)
- [x] Другие биржи через агента Claude (`npm run hunt`, `/hunt`, `/search @indeed …`): Indeed, Djinni, Remote OK, Wellfound, любой https-адрес; только чтение (хук `browse`), капча/вход — сайт пропускается; живая проба на Djinni
- [ ] Свои модули-источники для бирж с большим потоком вместо агента ([hunt.md](hunt.md#как-заменить-сайт-настоящим-сборщиком))

### Этап 2. Отбор — ✅ код готов, ⏳ проверка на ~50 живых вакансиях

Локальная qwen (Ollama, GTX 1060) оценивает каждую `found` вакансию по профилю из Job-Tracker.

- [x] Профиль кандидата: хранится в Job-Tracker, сюда приходит копия по ETag (`tracker_profiles`)
- [x] Плагин Ollama и промпт: описание + профиль → `{score 0–100, why, redFlags, …}` по JSON-схеме,
      защита от prompt-injection, повтор при битом JSON, проверка обрезки промпта
- [x] `npm run score`: `found → scored`, затем `queued` (≥ 50) или `rejected` (с причиной)
- [x] Склейка повторов по компании + названию (Vonage ×4 → одна оценка, остальные `skipped`);
      отсеянная фильтром по названию повтором не считается
- [x] Отправка `queued` с оценкой в To Apply Job-Tracker, досылка оценок после сбоев
- [x] Модель по умолчанию `qwen3.5:4b`
- [x] `npm run cycle`: сбор → оценка → JT одной командой
- [x] Сравнение моделей на живых данных: `qwen3.5:4b` против `qwen3:4b-instruct-2507`, выбрана `qwen3.5:4b`, порог снижен до 50
- [ ] Проверка на ~50 живых вакансиях: оценки совпадают с твоими «да/нет» — частично: 17 вакансий,
      ты подался бы на всё, кроме совсем неподходящих; модель взяла 4 (см. «Какую модель брать»)
- Готово, когда: из 50 вакансий в `queued` попадают те, на которые ты бы подался сам

Этапы 3–5 перепланированы в **фазу 3** с новым порядком (банк ответов → Telegram-бот с расписанием → подача):
[phase3/README.md](phase3/README.md). Чек-листы ниже — исходный вариант.

### Этап 3. Подача по одной вакансии — ✅ код, ⏳ живая проверка

- [x] `npm run apply -- --user <email> [--job <id>]`: DeepSeek (`claude -p`) + Playwright MCP, вакансии из JT To Apply
- [x] Контекст: профиль JT, банк ответов, копия CV из `/srv/agent-files` (`APPLY_CV_FILE`)
- [x] **Стоп перед Submit**; отправка `--submit` после проверки, отметка APPLIED в Job-Tracker
- [x] Сложное (неизвестные поля) → вопросы, статус `needs_input`; ответ → банк → новая попытка
- [x] Никогда сам: юридические заявления (кроме разрешённого банком согласия), аккаунты, пароли, оплата, капча
- [x] Таблица `applications`: попытка, итог, токены и стоимость (скриншоты — нет)
- [x] Внешние формы (Greenhouse, Lever, сайты компаний) до ✅; Workday, аккаунт, капча → «подать вручную» —
      код ([phase3/f-external-apply.md](phase3/f-external-apply.md)), ⏳ живой пилот
- [ ] Готово, когда: 5 реальных вакансий заполнены правильно

### Этап 4. Telegram и банк ответов — ✅ бот и вопросы агента, ⏳ живая проверка

- [x] Бот `npm run bot`: `/run collect|score|cycle`, `/stop`, `/status`, `/searches`, `/queued`, отчёт после запуска
- [x] Банк ответов: CLI, HTTP, `/answers` и `/answer` в боте
- [x] Отчёт после подачи: заполнено, пропущено и почему, затраты
- [x] Вопросы агента в чат, ответ реплаем → банк ответов → вакансия снова в очереди (форма заполняется заново)
- [x] Кнопки ✅/❌ для подтверждения отправки
- [x] Меню команд «/» (`setMyCommands`), короткие `/cycle`, `/collect`, `/score`, `/apply`, «С чего начать» в `/start`
- [x] Удалённый браузер для `manual` с аккаунтом: Mini App через Tailscale, «✅ Аккаунт готов» → агент заново; ⏳ живая проверка на Workday/iCIMS
- [x] Бот запущен на home-server: `systemctl --user` + linger

### Этап 5. Расписание и автоподача — ✅ расписание сбора, отбора и заполнения, ⏳ автоподача

- [x] Расписание в боте (cron, `Europe/Dublin`, вкл/выкл; вместо systemd timer): `collect`, `score`, `cycle`, `hunt`
- [x] История запусков `task_runs`, отчёт только при новых `queued` или ошибках
- [x] Блокировка браузера, общая для CLI и бота job-autopilot
- [x] Расписание для `apply` (только заполнение; отправка — ✅)
- [ ] Блокировка общей вкладки браузера от Telegram-бота local-agent на время прогона (правка в local-agent)
- [x] Лимиты: подач за запуск, $ DeepSeek в день, тайм-аут на вакансию; для `hunt` — описаний на поиск, $ в день (`HUNT_MAX_USD_PER_DAY`), тайм-аут запуска агента
- [ ] Автоподача «простых» вакансий без подтверждения — когда появится доверие

### Этап 6. Веб-интерфейс — по желанию

- [ ] Страницы: вакансии, поиски, подачи, вопросы, банк ответов
