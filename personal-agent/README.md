# LLM-шлюз

Шлюз — отдельный сервис, через который приложение обращается к моделям. Он проверяет ключ, выбирает модель, отправляет запрос GigaChat и учитывает результат. Диалог, сжатие истории и эмбеддинги используют единый HTTP-клиент `src/llm.ts`.

Пошаговая проверка и объяснение для защиты: [инструкция](notes/llm-gateway-guide.md).
Одна метрика для дашборда — [токены за час по маршрутам](gateway/tokens-per-hour.sql).
Готовый дашборд Grafana и объяснение MCP, ВМ, Bun и pgAdmin: [инструкция](notes/architecture-and-dashboard.md).
Личный Google Calendar: чтение, создание, изменение и удаление событий с подтверждением, уведомления Google и напоминания в CLI — [подключение, проверки и объяснение](notes/google-calendar-guide.md).

```text
Приложение → LiteLLM на localhost:4000 → GigaChat API
                        ↓
              PostgreSQL — ключи и учёт
```

Агент знает адрес LiteLLM и виртуальный ключ. Ключ GigaChat хранится в окружении LiteLLM. В исходном коде все вызовы моделей находятся в `src/llm.ts`. Shell и локальные MCP-серверы работают без сети в контейнерах отдельной ВМ Lima. Внешние интеграции имеют отдельную границу приложения: LiteLLM не используется как прокси календарей или GitHub. См. [песочницу, MCP и проверку брокера](sandbox/README.md).

## Что реализовано

- Учёт входных, выходных и суммарных токенов каждого запроса.
- Общий денежный бюджет на период и возможность выдать ключу отдельный бюджет.
- Маршруты `main`, `cheap`, резервный `backup` и `embeddings` для векторов.
- JSON-логи сервиса и сохранение истории расхода в PostgreSQL.
- Ошибки таймаута, недоступного сервиса, неверного ключа, исчерпанной квоты и некорректного JSON.

Маршрут — имя модели для приложения. Например, приложение отправляет `model: "main"`, а LiteLLM подставляет `gigachat/GigaChat-3-Ultra`. В YAML также задан переход `main → backup` при подходящей ошибке основной модели.

## Зачем Docker и PostgreSQL

Docker запускает два готовых сервиса. Это позволяет обойтись без установки Python, LiteLLM и PostgreSQL на компьютер. Docker Compose читает один YAML-файл и запускает оба сервиса. Такой способ запуска предусмотрен документацией LiteLLM. [Запуск LiteLLM](https://docs.litellm.ai/docs/proxy/docker_quick_start)

PostgreSQL нужен LiteLLM для хранения виртуальных ключей, расходов, бюджетов и журналов запросов между перезапусками. LiteLLM сам создаёт необходимые таблицы при старте. Ручное создание схемы и установка PostgreSQL на компьютер не требуются. [Настройка ключей и базы](https://docs.litellm.ai/docs/proxy/virtual_keys)

В Compose указаны следующие настройки базы.

| Настройка | Значение и смысл |
|---|---|
| Образ | `postgres:16-alpine` |
| База | `litellm` |
| Пользователь | `litellm` |
| Пароль | `POSTGRES_PASSWORD` из `gateway.env` |
| Адрес для шлюза | `db:5432`, где `db` — имя сервиса внутри сети Compose |
| Строка подключения | Compose собирает `postgresql://litellm:ПАРОЛЬ@db:5432/litellm` в `DATABASE_URL` |
| Хранение | Именованный том `llm-gateway_spend-data` |
| Порт базы на компьютере | `127.0.0.1:15432`, переопределяется через `POSTGRES_PORT` в `gateway.env` |

Пароль задаётся при первом создании тома базы. Последующая правка `POSTGRES_PASSWORD` в файле не меняет пароль уже созданного пользователя. Для существующей базы пароль меняют командой PostgreSQL `\password litellm` в `psql`, затем обновляют `gateway.env` и пересоздают контейнер шлюза.

## Файлы

| Файл | Назначение |
|---|---|
| `compose.gateway.yaml` | Два сервиса, сеть, порт, том базы, передача переменных |
| `gigachat-ca.crt` | Корневой сертификат для HTTPS к GigaChat, подключён только в контейнер шлюза |
| `litellm_config.yaml` | Модели, резервный маршрут, бюджеты и логирование |
| `gateway.env.example` → `gateway.env` | Окружение Docker Compose и шлюза |
| `.env.example` → `.env` | Окружение приложения |
| `src/llm.ts` | HTTP-клиент LiteLLM с обработкой ошибок |
| `src/config.ts` | Чтение настроек приложения |
| `test/gateway.test.ts` | Проверка клиента через локальный HTTP-имитатор |

Оба файла с секретами игнорируются Git. Файлы `*.example` содержат только образцы.

## Настройка и запуск

Все команды выполняются из каталога `personal-agent`. Команды с `curl` ниже приведены для Bash/zsh. Docker Compose одинаково запускается в PowerShell 7.

### 1. Подготовить программы

Установите Docker Desktop для macOS/Windows либо Docker Engine с Compose v2 для Linux. Запустите Docker. Проверьте доступность.

```sh
docker version
docker compose version
```

Bun нужен для запуска существующего приложения и тестов. Сам шлюз работает в Docker.

### 2. Создать gateway.env

Скопируйте `gateway.env.example` в `gateway.env` через редактор или командой `cp gateway.env.example gateway.env` (`Copy-Item` в PowerShell).

Заполните три секрета.

```dotenv
GIGACHAT_CREDENTIALS=ключ_авторизации_из_личного_кабинета_GigaChat
LITELLM_MASTER_KEY=sk-случайное_значение
POSTGRES_PASSWORD=другое_случайное_значение

GATEWAY_BUDGET_USD=1
GATEWAY_BUDGET_PERIOD=30d
```

`GIGACHAT_CREDENTIALS` — ключ авторизации API из проекта GigaChat для физлица. Используйте аккаунт с активным Freemium. Его доступность и остаток токенов проверяются в личном кабинете. Денежный бюджет LiteLLM задаёт предел внутреннего учёта и не управляет тарифом аккаунта GigaChat.

`LITELLM_MASTER_KEY` — придуманный вами административный ключ LiteLLM, начинающийся с `sk-`. Он позволяет создавать клиентские ключи. `POSTGRES_PASSWORD` — отдельный пароль базы. На macOS/Linux выполните `openssl rand -hex 32` два раза и используйте полученные разные значения. Для мастер-ключа добавьте префикс `sk-`. Hex-пароль не требует экранирования в строке подключения.

Сертификат GigaChat уже находится в `gigachat-ca.crt` и подключается в контейнер через Compose. Это требуется для проверки TLS-соединения с API. При обновлении сертификата скачайте актуальный корневой сертификат по ссылке из документации. Путь к файлу на компьютере можно переопределить переменной `GIGACHAT_CA_FILE` в `gateway.env`. [Сертификаты GigaChat](https://developers.sber.ru/docs/ru/gigachat/certificates)

### 3. Запустить шлюз

```sh
docker compose --parallel 1 --env-file gateway.env -f compose.gateway.yaml up -d
docker compose --env-file gateway.env -f compose.gateway.yaml ps
docker compose --env-file gateway.env -f compose.gateway.yaml logs --tail 50 gateway
```

Compose скачает образы, создаст базу и запустит LiteLLM после проверки готовности PostgreSQL. В `ps` ожидаются `gateway` со статусом `Up` и `db` со статусом `healthy`. Создание таблиц LiteLLM может занять дополнительное время.

Проверка HTTP.

```sh
curl -i http://127.0.0.1:4000/health/liveliness
```

Ожидается HTTP 200. Если шлюз ещё запускается, посмотрите логи и повторите проверку.

Вместо команды `up` можно использовать `./gateway_mac.sh` на macOS/Linux или `gateway.cmd` на Windows. Эти обёртки вызывают тот же Compose и показывают логи в текущем терминале.

### 4. Создать ключ приложения

Откройте [локальный интерфейс LiteLLM](http://127.0.0.1:4000/ui). Имя пользователя `admin`, пароль — значение `LITELLM_MASTER_KEY`.

Если действующий ключ уже есть, используйте его; повторно создавать ключ при перезапуске не нужно. Разрешите ключу `main`, `cheap`, `backup` и `embeddings`. Для нового ключа в конфигурации заданы бюджет 1 USD на 30 дней, 60 000 токенов в минуту и один одновременный запрос. Изменение defaults не меняет ранее выданные ключи.

### 5. Настроить .env приложения

Создайте `.env` из `.env.example` или обновите существующий файл.

```dotenv
GATEWAY_URL=http://127.0.0.1:4000
GATEWAY_KEY=виртуальный_ключ_из_шага_4
GATEWAY_TIMEOUT_MS=65000
MODEL=main
COMPACT_MODEL=cheap
EMBEDDING_MODEL=embeddings
```

Ключ GigaChat, мастер-ключ LiteLLM и пароль базы перенесите из старого клиентского `.env` в `gateway.env`, если они там были. Существующие настройки ядра, например `CONTEXT_LIMIT`, можно сохранить. `WORKSPACE` на хосте заменён папкой `/workspace` внутри отдельной ВМ. Bun автоматически читает `.env`. Compose получает настройки из `gateway.env` благодаря аргументу `--env-file`.

На явном этапе установки выполните `npm ci --ignore-scripts` (используется `package-lock.json`), подготовьте [обязательную песочницу и MCP-образы](sandbox/README.md), затем `bun start`. Без ВМ или нужного образа агент останавливается до первого запроса модели. Shell и файловые операции на хосте запрещены. MCP подключается только из локального списка `mcp.sandbox.json`; при обычном запуске ничего не скачивается и не устанавливается.

## Как проверить работу шлюза

### Запрос, маршрут и токены

В Bash/zsh задайте адрес и выданный клиентский ключ в текущем терминале.

```sh
export GATEWAY_URL=http://127.0.0.1:4000
read -rs GATEWAY_KEY
export GATEWAY_KEY
```

Команда `read` ожидает ввод ключа и Enter, скрывая символы. Отправьте короткий запрос. Он расходует доступные токены аккаунта.

```sh
curl -sS -i "$GATEWAY_URL/v1/chat/completions" \
  -H "Authorization: Bearer $GATEWAY_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"cheap","messages":[{"role":"user","content":"Ответь одним словом: привет"}]}'
```

Ожидается HTTP 200, ответ в `choices` и объект `usage` с `prompt_tokens`, `completion_tokens`, `total_tokens`. Повторите с `"model":"main"`. В журнале LiteLLM будет видно, какая модель обработала каждый маршрут. Резерв `backup` применяется при подходящем сбое `main`. Успешный вызов `main` сам по себе не проверяет резервирование.

### Бюджеты и лимиты

Денежный бюджет LiteLLM рассчитывается по стоимости токенов. В этой учебной конфигурации цены маршрутов явно заданы равными нулю: учёт токенов сохраняется, денежный расход равен нулю. Это настройка учёта, а не проверка тарифа аккаунта. Для платного тарифа нужно указать его реальные цены за токен. Денежный отказ проверяется командой `bun run test:gateway:integration` с искусственной ненулевой ценой и локальным провайдером.

Минутные ограничения токенов и запросов действуют отдельно от денежного бюджета. Для наглядной проверки создайте в UI отдельный тестовый ключ с `rpm_limit=1`. Подставьте его в `GATEWAY_KEY` и дважды выполните запрос выше в пределах одной минуты. Первый должен получить HTTP 200, второй — HTTP 429. После проверки верните обычный ключ. Лимит 60 000 токенов в минуту является ограничением скорости расхода, годовую квоту Freemium определяет GigaChat.

### Подключение через pgAdmin

Для pgAdmin, установленного на этом компьютере, создайте подключение через Servers → Register → Server. В General задайте имя `LLM Gateway`. В Connection укажите хост `127.0.0.1`, порт `15432`, Maintenance database `litellm`, Username `litellm` и пароль из `POSTGRES_PASSWORD` в `gateway.env`. Сохраните подключение. [Поля подключения pgAdmin](https://www.pgadmin.org/docs/pgadmin4/latest/server_dialog.html)

Откройте Databases → litellm → Schemas → public → Tables → LiteLLM_SpendLogs или выполните SQL ниже через Query Tool базы `litellm`.

### Сохранение в PostgreSQL и метрика дашборда

Откройте SQL-консоль.

```sh
docker compose --env-file gateway.env -f compose.gateway.yaml exec db psql -U litellm -d litellm
```

Выполните запрос последних записей.

```sql
SELECT "startTime", model_group, model,
       prompt_tokens, completion_tokens, total_tokens, spend
FROM "LiteLLM_SpendLogs"
ORDER BY "startTime" DESC
LIMIT 10;
```

Ожидаются время запроса, маршрут, модель, токены и стоимость 0. Запись выполняется LiteLLM в фоне, поэтому при необходимости повторите запрос через некоторое время. Для выхода из `psql` введите `\q`.

Метрика для дашборда — сумма токенов за час по маршруту.

```sql
SELECT date_trunc('hour', "startTime") AS time,
       coalesce(nullif(model_group, ''), nullif(model, ''), 'unknown') AS route,
       sum(total_tokens) AS tokens
FROM "LiteLLM_SpendLogs"
WHERE "startTime" >= now() - interval '24 hours'
  AND total_tokens > 0
GROUP BY 1, 2
ORDER BY 1, 2;
```

Журнал хранит сведения об использовании. Сохранение текста запросов и ответов отключено через `store_prompts_in_spend_logs: false`. JSON-логи сервиса доступны командой `docker compose ... logs gateway`, а журнал расхода — в PostgreSQL и UI LiteLLM. [Логирование LiteLLM](https://docs.litellm.ai/docs/proxy/ui_logs)

### Проверка единой точки вызовов

Остановите только шлюз.

```sh
docker compose --env-file gateway.env -f compose.gateway.yaml stop gateway
```

Повторный запрос или вопрос приложению должен закончиться ошибкой соединения. Затем включите шлюз.

```sh
docker compose --env-file gateway.env -f compose.gateway.yaml start gateway
```

В исходниках `askModel` вызывается из ядра и сжатия истории, `embedTexts` предназначен для векторной памяти. Оба используют единственный транспорт `src/llm.ts` по локальному `GATEWAY_URL`. При недоступности шлюза прямого обращения к провайдеру нет. Память и векторная база в рамках этой задачи не реализуются. Sampling MCP остаётся отключённым.

### Автоматическая проверка без GigaChat

```sh
bun run typecheck
bun run test:gateway
bun run test:gateway:integration
bun run gateway:check
```

`test:gateway` проверяет клиент с HTTP-имитатором: чат, сжатие, эмбеддинги, токены и ошибки. `test:gateway:integration` запускает настоящий LiteLLM и PostgreSQL в отдельном Compose project с локальным имитатором провайдера. Реальные ключи не читаются, внешняя сеть отключена. В конце удаляются только контейнеры и временная база этого теста. Образы должны быть заранее скачаны через основной Compose. `gateway:check` проверяет авторизацию и маршруты рабочего шлюза из `.env` без вызова модели.

## Изменение настроек и остановка

Модели меняются переменными `MAIN_MODEL`, `BACKUP_MODEL`, `CHEAP_MODEL` в `gateway.env`. Значения по умолчанию перечислены в Compose. Адрес GigaChat задаётся `GIGACHAT_API_BASE`. Порт — `GATEWAY_PORT`, по умолчанию 4000. При изменении порта обновите `GATEWAY_URL` приложения.

После изменения окружения выполните команду `up -d` из шага 3. После изменения `litellm_config.yaml` перезапустите шлюз командой `docker compose --env-file gateway.env -f compose.gateway.yaml restart gateway`.

Для остановки всех сервисов выполните `docker compose --env-file gateway.env -f compose.gateway.yaml down`. Данные остаются в томе PostgreSQL.

## Ошибки запуска

| Симптом | Действие |
|---|---|
| `docker: command not found` | Установить Docker и проверить PATH |
| `Cannot connect to Docker daemon` | Запустить Docker Desktop или службу Docker |
| Не найден `gateway.env` | Создать файл по образцу и выполнять команды из `personal-agent` |
| Не найден YAML | Проверить `-f compose.gateway.yaml` и путь `GATEWAY_CONFIG`, если он переопределён |
| Порт 4000 занят | Задать свободный `GATEWAY_PORT`, обновить `GATEWAY_URL` |
| PostgreSQL отклоняет пароль | Проверить пароль существующего тома и значение `POSTGRES_PASSWORD` |
| HTTP 401/403 | Проверить виртуальный ключ, его срок и доступные модели |
| HTTP 429 | Проверить минутные лимиты и квоту GigaChat |
| Таймаут или HTTP 5xx | Посмотреть логи, доступность GigaChat и резервной модели |
| Некорректный JSON | Проверить адрес шлюза и его ответ. Клиент покажет отдельную ошибку |

Подробности ядра, файловых инструментов и shell-команд находятся в существующих исходниках агента. Шлюз обрабатывает HTTP-запросы моделей.
