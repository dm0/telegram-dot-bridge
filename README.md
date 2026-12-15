# Telegram ↔ Dot

Мост между личкой Telegram-бота и существующим Dot:

```text
Telegram setWebhook → HTTPS-функция GCP → подписанное MCP Event → Dot
Telegram sendMessage ← MCP-инструмент send_reply ← фоновая задача Dot
```

Реализован минимальный сервер на TypeScript / Node.js 24 в `app/`: Telegram webhook,
аутентифицированный MCP Streamable HTTP, подписки MCP Events, доставка через Cloud
Tasks и инструмент `send_reply`. Состояние хранится в Firestore, секреты подписки
зашифрованы Cloud KMS. OpenAI API-ассистент и локальное Codex-реле не используются.
Реальный фоновой запуск конкретного Dot пока не проверен: для этого нужны GCP,
OAuth-подключение, плагин и явный тестовый релиз.

| Endpoint | Назначение |
| --- | --- |
| `GET /healthz` | Liveness; не подтверждает доступ к облачным ресурсам |
| `POST /telegram/webhook` | Telegram, с проверкой webhook secret и двух ID |
| `POST /mcp` | JSON-RPC, только авторизованный OAuth subject |
| `GET /.well-known/oauth-protected-resource` | Discovery OAuth resource server |
| `POST /tasks/deliver` | Доставка события, только OIDC task-caller |

Одна установка сервера обслуживает одного бота, одну личку и один активный callback
Dot. Перед переключением Dot нужно отменить предыдущую подписку. Медиа, редактирование
сообщений, группы и история сообщений до подписки не поддерживаются.

Релиз: push тега `vX.Y.Z` → Cloud Build → проверки → Cloud Functions 2-го поколения
(Cloud Run functions). В простое `min-instances=0`; ограничение масштаба по умолчанию — 2.
Конфигурация сборки — [cloudbuild.yaml](cloudbuild.yaml). Push ветки и создание
GitHub Release сами по себе не запускают деплой. Тег должен быть отправлен в GitHub.

## Настройка GCP

Ниже — инструкция для владельца проекта, а не уже выполненные действия.
Команды выполняются в Cloud Shell или локальном терминале с Google Cloud CLI.
Вначале вручную выберите проект, биллинг и регион. Не используйте чужой проект
из текущей конфигурации `gcloud` по умолчанию. Все команды явно указывают проект.

### 1. Проект, биллинг и API

Создайте отдельный проект в Google Cloud Console либо выберите свой существующий.
Подключите billing account. Для первоначальной настройки нужны права на включение
API, создание ресурсов и управление IAM; эти права не нужно давать runtime.

```bash
export BRIDGE_PROJECT='<ваш-project-id>'
export BRIDGE_REGION='<выбранный-регион>'
export BRIDGE_FUNCTION='telegram-dot-bridge'
export BRIDGE_STAGE_BUCKET='<глобально-уникальное-имя-бакета>'
export BRIDGE_ARTIFACT_REPO='telegram-dot-bridge'

gcloud auth login
gcloud projects describe "$BRIDGE_PROJECT"
gcloud billing projects describe "$BRIDGE_PROJECT"

gcloud services enable \
  cloudfunctions.googleapis.com run.googleapis.com cloudbuild.googleapis.com \
  artifactregistry.googleapis.com storage.googleapis.com logging.googleapis.com \
  iam.googleapis.com secretmanager.googleapis.com \
  --project="$BRIDGE_PROJECT"
```

Убедитесь, что billing включён. Регион должен поддерживать выбранный runtime,
Cloud Run functions и Cloud Build repositories 2-го поколения.
Создайте budget alert в Billing; это уведомление, а не ограничение расходов.
Масштабирование функции до нуля не убирает расходы на сборки и хранилища.

### 2. Хранилище исходников и образов

```bash
gcloud storage buckets create "gs://$BRIDGE_STAGE_BUCKET" \
  --project="$BRIDGE_PROJECT" --location="$BRIDGE_REGION" \
  --uniform-bucket-level-access --public-access-prevention

gcloud artifacts repositories create "$BRIDGE_ARTIFACT_REPO" \
  --project="$BRIDGE_PROJECT" --location="$BRIDGE_REGION" \
  --repository-format=docker
```

При существующих ресурсах проверьте владельца и регион вместо повторного создания.
Артефакты и исходники остаются после деплоя: настройте retention/cleanup с учётом
нужных версий для отката. GCP также создаёт служебный source bucket функции.
[Процесс сборки функции](https://docs.cloud.google.com/functions/docs/building).

### 3. Сервисные аккаунты и IAM

Создайте три отдельных аккаунта, без скачивания JSON-ключей:

```bash
for bridge_account in bridge-release bridge-build bridge-runtime; do
  gcloud iam service-accounts create "$bridge_account" --project="$BRIDGE_PROJECT"
done

export BRIDGE_RELEASE_SA="bridge-release@$BRIDGE_PROJECT.iam.gserviceaccount.com"
export BRIDGE_BUILD_SA="bridge-build@$BRIDGE_PROJECT.iam.gserviceaccount.com"
export BRIDGE_RUNTIME_SA="bridge-runtime@$BRIDGE_PROJECT.iam.gserviceaccount.com"

gcloud projects add-iam-policy-binding "$BRIDGE_PROJECT" \
  --member="serviceAccount:$BRIDGE_RELEASE_SA" --role=roles/cloudfunctions.developer

for bridge_identity in "$BRIDGE_RELEASE_SA" "$BRIDGE_BUILD_SA"; do
  gcloud projects add-iam-policy-binding "$BRIDGE_PROJECT" \
    --member="serviceAccount:$bridge_identity" --role=roles/logging.logWriter
  gcloud projects add-iam-policy-binding "$BRIDGE_PROJECT" \
    --member="serviceAccount:$bridge_identity" --role=roles/serviceusage.serviceUsageConsumer
done

for bridge_target in "$BRIDGE_RUNTIME_SA" "$BRIDGE_BUILD_SA"; do
  gcloud iam service-accounts add-iam-policy-binding "$bridge_target" \
    --project="$BRIDGE_PROJECT" --member="serviceAccount:$BRIDGE_RELEASE_SA" \
    --role=roles/iam.serviceAccountUser
done

gcloud storage buckets add-iam-policy-binding "gs://$BRIDGE_STAGE_BUCKET" \
  --member="serviceAccount:$BRIDGE_RELEASE_SA" --role=roles/storage.objectAdmin
gcloud storage buckets add-iam-policy-binding "gs://$BRIDGE_STAGE_BUCKET" \
  --member="serviceAccount:$BRIDGE_BUILD_SA" --role=roles/storage.objectViewer

gcloud projects add-iam-policy-binding "$BRIDGE_PROJECT" \
  --member="serviceAccount:$BRIDGE_BUILD_SA" --role=roles/storage.objectViewer \
  --condition='title=functions-source,expression=resource.type == "storage.googleapis.com/Object" && resource.name.startsWith("projects/_/buckets/gcf-v2-sources-")'

gcloud artifacts repositories add-iam-policy-binding "$BRIDGE_ARTIFACT_REPO" \
  --project="$BRIDGE_PROJECT" --location="$BRIDGE_REGION" \
  --member="serviceAccount:$BRIDGE_BUILD_SA" --role=roles/artifactregistry.writer
```

`bridge-release` выполняет внешний Cloud Build и команду деплоя. `bridge-build`
собирает образ функции во вложенной сборке. `bridge-runtime` исполняет приложение;
ему пока не выданы права. Не назначайте им Owner/Editor и не заменяйте ими служебные
Google service agents. Для создания/запуска триггера оператору нужны соответствующие
Cloud Build permissions и `iam.serviceAccounts.actAs` на `bridge-release`.
[Роли функций](https://docs.cloud.google.com/functions/docs/reference/iam/roles).

### 4. Подключение GitHub

В Cloud Build → Repositories создайте подключение GitHub **2nd gen** в выбранном
регионе. Установите/разрешите Google Cloud Build GitHub App только для
`dm0/telegram-dot-bridge`, завершите авторизацию и подключите репозиторий.
Для первоначального подключения необходим доступ администратора репозитория.
Не добавляйте GitHub PAT в репозиторий или substitutions.

Скопируйте полное имя подключённого ресурса:

```text
projects/PROJECT_ID/locations/REGION/connections/CONNECTION/repositories/REPOSITORY
```

### 5. Триггер релиза

В Cloud Build → Triggers создайте триггер со следующими параметрами:

| Параметр | Значение |
| --- | --- |
| Event | Push new tag |
| Repository | Подключённый `dm0/telegram-dot-bridge` |
| Region | Тот же регион, что у подключения; не `global` |
| Tag pattern (RE2) | `^v(0\|[1-9][0-9]*)\.(0\|[1-9][0-9]*)\.(0\|[1-9][0-9]*)$` |
| Configuration | Cloud Build configuration file из репозитория |
| Path | `/cloudbuild.yaml` |
| Service account | `bridge-release@PROJECT_ID.iam.gserviceaccount.com` |

Точное выражение для копирования (без Markdown-экранирования таблицы):

```regex
^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$
```

Принимается `v0.1.0`, `v1.2.3`; не принимаются `1.2.3`, `v01.2.3`, `v1.2`,
`v1.2.3-rc1` и `v1.2.3+build`. Обычный push в `main` релиз не запускает.
Регулярное выражение отбирает события, но не определяет, кто имеет право выпускать
релиз: ограничьте создание/перезапись тегов `v*` правилами GitHub Rulesets.
[Настройка триггеров](https://docs.cloud.google.com/build/docs/automating-builds/create-manage-triggers).

Заполните substitutions триггера:

| Переменная | Значение |
| --- | --- |
| `_REGION` | Выбранный регион функции |
| `_FUNCTION_NAME` | `telegram-dot-bridge`, либо согласованное имя |
| `_RUNTIME` | `nodejs24` |
| `_ENTRY_POINT` | `bridge` |
| `_SOURCE_DIR` | `app` — каталог исходников с `.gcloudignore` |
| `_VERIFY_IMAGE` | `node:24-bookworm-slim` |
| `_RUNTIME_SERVICE_ACCOUNT` | Email `bridge-runtime` |
| `_FUNCTION_BUILD_SERVICE_ACCOUNT` | Email `bridge-build` |
| `_STAGE_BUCKET` | Имя созданного bucket, без `gs://` |
| `_ARTIFACT_REPOSITORY` | ID созданного Docker repository |
| `_MAX_INSTANCES` | `2` по умолчанию |
| `_RUNTIME_ENV_FILE` | `deploy/runtime.env.json` — заполненный и закоммиченный конфиг |
| `_BOT_TOKEN_SECRET_VERSION` | Например, `telegram-bot-token:1`; только числовая версия |
| `_WEBHOOK_SECRET_VERSION` | Например, `telegram-webhook-secret:1`; только числовая версия |

`PROJECT_ID`, `TAG_NAME` и `COMMIT_SHA` передаёт Cloud Build. Деплой явно использует
проект самой сборки. Обязательные пустые значения останавливают релиз. Секреты
через substitutions не передаются. [Подстановки Cloud Build](https://docs.cloud.google.com/build/docs/configuring-builds/substitute-variable-values).

## Ресурсы runtime

Следующие команды настраивают проект вручную. Pipeline не создаёт БД, очередь,
ключи и IAM. Выполнять их следует после выбора проекта и проверки предыдущих шагов.

```bash
gcloud services enable firestore.googleapis.com cloudtasks.googleapis.com \
  cloudkms.googleapis.com --project="$BRIDGE_PROJECT"

gcloud firestore databases create --database='(default)' \
  --project="$BRIDGE_PROJECT" --location="$BRIDGE_REGION" --type=firestore-native

gcloud tasks queues create bridge-delivery --project="$BRIDGE_PROJECT" \
  --location="$BRIDGE_REGION" --max-attempts=16 --min-backoff=30s --max-backoff=300s \
  --max-concurrent-dispatches=1 --max-dispatches-per-second=1

gcloud kms keyrings create bridge --project="$BRIDGE_PROJECT" --location="$BRIDGE_REGION"
gcloud kms keys create subscriptions --project="$BRIDGE_PROJECT" \
  --location="$BRIDGE_REGION" --keyring=bridge --purpose=encryption

gcloud projects add-iam-policy-binding "$BRIDGE_PROJECT" \
  --member="serviceAccount:$BRIDGE_RUNTIME_SA" --role=roles/datastore.user
gcloud tasks queues add-iam-policy-binding bridge-delivery --project="$BRIDGE_PROJECT" \
  --location="$BRIDGE_REGION" --member="serviceAccount:$BRIDGE_RUNTIME_SA" \
  --role=roles/cloudtasks.enqueuer
gcloud kms keys add-iam-policy-binding subscriptions --project="$BRIDGE_PROJECT" \
  --location="$BRIDGE_REGION" --keyring=bridge \
  --member="serviceAccount:$BRIDGE_RUNTIME_SA" --role=roles/cloudkms.cryptoKeyEncrypterDecrypter

gcloud iam service-accounts create bridge-task-caller --project="$BRIDGE_PROJECT"
export BRIDGE_TASK_SA="bridge-task-caller@$BRIDGE_PROJECT.iam.gserviceaccount.com"
gcloud iam service-accounts add-iam-policy-binding "$BRIDGE_TASK_SA" \
  --project="$BRIDGE_PROJECT" --member="serviceAccount:$BRIDGE_RUNTIME_SA" \
  --role=roles/iam.serviceAccountUser
```

Если БД уже существует, используйте её согласованный ID и локацию. Не создавайте
повторно и не удаляйте существующую БД. Для OIDC Cloud Tasks нужен стандартный
Google Cloud Tasks service agent с `roles/cloudtasks.serviceAgent`; в новых проектах
он настраивается Google автоматически. Не выдавайте эту роль runtime или человеку.
Обработчик проверяет подпись ID token, issuer, audience, email и `email_verified`.
Очередь допускает дополнительные попытки на сбои запуска, но приложение выполняет
не более восьми попыток отправки одного MCP события.
[HTTP-задачи Cloud Tasks](https://docs.cloud.google.com/tasks/docs/creating-http-target-tasks).

## OAuth и подключение к Dot

Сервер — OAuth resource server, а не authorization server. Нужен внешний провайдер,
совместимый с OAuth authorization code + PKCE S256 и MCP resource parameter.
Выбор провайдера пока открыт; его аккаунт и ресурсы автоматически не создаются.

Настройте issuer discovery, authorization/token endpoints и JWKS. Используйте
предварительно зарегистрированный OAuth client либо поддерживаемые CIMD/DCR.
Redirect URI скопируйте из формы подключения ChatGPT; не угадывайте его.
Токен должен быть JWT с RS256/ES256, правильными `iss`, `sub`, `iat`, `exp`,
`aud=PUBLIC_URL/mcp` и scope `telegram:reply`. Настройте refresh tokens для
продолжительных фоновых запусков. Сервер не принимает ID token вместо access token,
не выдает токены и не хранит клиентский secret провайдера.
[Требования аутентификации ChatGPT](https://developers.openai.com/plugins/build/auth).

В конфиге укажите точный `ALLOWED_OAUTH_SUB`. После первого релиза подключите
`PUBLIC_URL/mcp` через **Add custom MCP server** с OAuth к тому же аккаунту/пространству,
в котором находится нужный Dot. Проверьте обнаружение `get_message`, `send_reply`
и `telegram.message.received`. В политике плагина должны быть разрешены фоновые
ответы через `send_reply`; наличие инструмента в обычном чате этого не доказывает.
Сервер поддерживает Streamable HTTP через `initialize`; MCP 2.0 discovery здесь
не реализован.

После подключения дайте нужному Dot инструкцию, например:

> Подпишись на `telegram.message.received` для моей разрешённой лички. Для каждого
> события сформируй ответ на `data.text` и отправь его через `send_reply` с
> `data.event_id`. На `пинг <метка>` отвечай `понг <метка>`. Разрешаю отправлять
> эти ответы в фоне. Если инструмент вернул `sending` или `unknown`, не пытайся
> отправить ещё один ответ другим способом.

Используйте актуальный chat ID из `events/list`. Эта инструкция — пример для
ручного подключения, сервер сам не создаёт задачу или подписку.

`CALLBACK_ALLOWED_HOSTS` содержит только точные доверенные hostname MCP Events
из настройки/диагностики подключения OpenAI, не полный callback URL и не wildcard.
Первую попытку подписки с неизвестным host сервер отклонит. Добавьте подтверждённый
hostname в runtime config, выпустите новую версию и повторите подписку. Не копируйте
секрет или полный callback URL из диагностических данных в Git и логи.
Даже разрешённый hostname проверяется через DNS при каждом соединении: private,
loopback, link-local и другие non-public IP запрещены; редиректы не выполняются.

## Секреты и runtime config

```bash
for bridge_secret in telegram-bot-token telegram-webhook-secret; do
  gcloud secrets create "$bridge_secret" --project="$BRIDGE_PROJECT" --replication-policy=automatic
  gcloud secrets add-iam-policy-binding "$bridge_secret" --project="$BRIDGE_PROJECT" \
    --member="serviceAccount:$BRIDGE_RUNTIME_SA" --role=roles/secretmanager.secretAccessor
done
```

Добавьте значения через Secret Manager UI. Для webhook secret используйте случайную
строку длиной 32–256 из `A-Z a-z 0-9 _ -`. Сохраните номера версий и задайте их в
substitutions триггера. Build-аккаунтам содержимое секретов не требуется.
Не передавайте секреты аргументами shell, не включайте tracing или HTTP debug logging.

Скопируйте `deploy/runtime.env.example.json` в `deploy/runtime.env.json`, заполните
все поля и **закоммитьте** файл: Cloud Build читает его из тега. Он содержит только
несекретные настройки; значения токенов в нём запрещены проверкой CI.
`PUBLIC_URL` может быть стабильным Cloud Functions URL
`https://REGION-PROJECT_ID.cloudfunctions.net/FUNCTION_NAME`, что позволяет настроить
его до первого деплоя. После деплоя сверьте адрес с описанием функции. При собственном
домене используйте его, согласовав audience с OAuth-провайдером.
Не заменяйте отсутствующие значения примерами: сборка отклоняет placeholders.

Привязки двух Secret Manager versions задаёт `ci/release.sh`. Прочие env variables
при деплое заменяются содержимым JSON. Ротация Telegram секретов требует изменения
версий в триггере и отдельного релиза. При ротации webhook secret согласованно
обновите Telegram `setWebhook`.

## Состояние и гарантии доставки

Firestore collection по умолчанию `telegram_dot_bridge`: документ `subscription`
и документы `event:tg_UPDATE_ID`. Одна Firestore transaction резервирует ответ до
вызова Telegram. После сбоя ответ останется `sending`/`unknown`; повторного
`sendMessage` не будет. Это защита от дублей с возможной потерей ответа при аварии,
а не гарантия exactly-once. Даже явную ошибку Telegram сервер сейчас трактует
консервативно как `unknown`; автоматический повтор не предусмотрен.

Сначала входящее сообщение фиксируется, затем создаётся Cloud Task с устойчивым
именем, затем возвращается ACK Telegram. Сбой enqueue вызывает HTTP 503; повторная
доставка повторяет enqueue с тем же ID. `ALREADY_EXISTS` считается успехом.
Повторы MCP события сохраняют event ID, timestamp сообщения и тело, но получают
свежую подпись. Перед каждым отправлением проверяется активность и срок подписки.
На HTTP 410/413, прочих постоянных ошибках и исчерпании попыток доставка прекращается.

Секрет подписки шифруется KMS с subscription ID как authenticated context. При
ротации старый ключ подписывает вместе с новым ещё пять минут. Подписка ограничена
сутками и сроком OAuth access token; ChatGPT должен обновить её до `refreshBefore`.
Без продления сервер прекращает доставку. Replay/cursor не поддерживается;
входящие сообщения без активной подписки подтверждаются и пропускаются.

Текст сообщения хранится для доставки и `get_message`; он не пишется в application
logs. Автоматическое удаление документов пока не настроено. До production выберите
срок хранения; не удаляйте текущую подписку и свежие записи дедупликации.
Входящие Telegram сообщения старше суток отклоняются без обработки.

## Первый релиз и HTTP-доступ

После заполнения конфигурации и проверок объедините изменения в основную ветку, затем
создайте **новый** тег на проверенном коммите. Например, для первого релиза:

```bash
git tag -a v0.1.0 -m 'Release v0.1.0' <проверенный-commit-sha>
git push origin refs/tags/v0.1.0
```

Не перемещайте уже опубликованный тег. Триггер собирает исходники из тега,
запускает проверки и только после их успеха делает `gcloud functions deploy --gen2`.
Релиз и commit записываются в labels функции; точки в теге заменяются дефисами,
поскольку в label value GCP точки не разрешены.

Новая HTTP-функция по умолчанию закрыта GCP IAM. Pipeline не меняет IAM вызова:
при следующих релизах уже настроенный доступ сохраняется. После проверки защиты
маршрутов приложения администратор отдельно разрешает публичный HTTP для Telegram
и MCP на Cloud Run service функции:

```bash
gcloud functions describe "$BRIDGE_FUNCTION" --gen2 \
  --project="$BRIDGE_PROJECT" --region="$BRIDGE_REGION" \
  --format='value(serviceConfig.service)'
```

Возьмите имя сервиса из результата, не предполагайте его совпадение с именем функции:

```bash
export BRIDGE_RUN_SERVICE='<имя-сервиса-из-результата>'
gcloud run services add-iam-policy-binding "$BRIDGE_RUN_SERVICE" \
  --project="$BRIDGE_PROJECT" --region="$BRIDGE_REGION" \
  --member=allUsers --role=roles/run.invoker
```

При публичном HTTP каждый чувствительный маршрут обязан проверять собственную
авторизацию; внутренняя доставка — OIDC задачи. Публичный доступ может быть запрещён
организационными политиками: решайте это с администратором проекта.
Затем отдельно настройте Telegram `setWebhook` с `secret_token`, подключите плагин
к нужному Dot и создайте подписанную задачу на MCP Events. Эти действия не входят
в Cloud Build. [HTTP IAM](https://docs.cloud.google.com/functions/docs/securing/managing-access-iam).

## Приёмка, диагностика и откат

Главный критерий: нужный Dot может подписаться на событие кастомного плагина
и вызвать `send_reply` в фоне с разрешёнными правами. Это нельзя подтвердить
одним успешным деплоем. [MCP Events](https://developers.openai.com/plugins/build/mcp-events).

Сквозной тест: закрыть ChatGPT, отправить `пинг <метка>` из разрешённой лички,
получить один `понг <метка>` в том же чате. Повторить доставку исходного update и
вызов `send_reply`: второго ответа быть не должно. После перезапуска функции
подписка должна сохраниться. Неверный webhook secret, другой user/chat ID и
групповой чат не должны приводить к событию или ответу.
[Telegram webhook](https://core.telegram.org/bots/api#setwebhook).

Проверять историю триггера в Cloud Build, затем вложенную сборку функции,
её состояние и labels через `gcloud functions describe`. В логах использовать
correlation IDs; не писать токены, signing secrets, callback URL или текст лички.
`2xx` от MCP callback означает приём события, а не готовый ответ Dot.

Не запускайте два релиза одновременно: более старая сборка может закончиться
позже новой. Для отката сделайте новый version tag на известном рабочем коммите
и дождитесь Cloud Build. Это откатывает код, но не данные, IAM и привязки секретов.

## Локальная проверка релизного конфига

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements-dev.txt
.venv/bin/python -m unittest discover -s tests -v
bash -n ci/release.sh ci/verify-app.sh
cd app
npm ci --ignore-scripts
npm test
npm start
```

Python-тесты читают настоящий `cloudbuild.yaml` и исполняют его entry points с
подменённым `gcloud`. Node-тесты проходят HTTP-вход сервера: webhook → подписанное
событие → mock Dot → `send_reply`, с подменёнными облачными адаптерами. Также
проверяются реальные подписанные OAuth JWT, параллельные ответы, отказ callback,
повторы, отзыв/истечение подписки, ошибка очереди и неопределённый ответ Telegram.
В тестовом процессе новый экземпляр приложения использует то же хранилище; это
проверяет независимость от памяти экземпляра, но не заменяет тест Firestore в GCP.

`npm start` запускает Functions Framework на порту 3000. Без облачной конфигурации
`/healthz` отвечает 200, остальные рабочие маршруты — 503. Тестовые адаптеры не
включаются переменной окружения: production всегда использует OAuth, Firestore,
KMS и Cloud Tasks. Реальные IAM, Cloud Build, OAuth login/refresh и «пинг → ответ»
через конкретный Dot требуют отдельной проверки после явного релиза.

В `package.json` закреплён override `cloudevents → uuid@11.1.1`: он сохраняет
используемый CloudEvents API `v4` и устраняет известную уязвимость старого uuid.
Smoke-test Functions Framework проверяет загрузку этой зависимости.
