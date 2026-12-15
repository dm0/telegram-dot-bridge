# Telegram ↔ Dot

Мост между личкой Telegram-бота и существующим Dot:

```text
Telegram setWebhook → HTTPS-функция GCP → подписанное MCP Event → Dot
Telegram sendMessage ← MCP-инструмент send_reply ← фоновая задача Dot
```

Сейчас подготовлен каркас релиза, сам мост ещё не реализован. Язык и runtime
не выбраны. Каталога `app/` нет, `ci/verify-app.sh` намеренно завершает сборку
ошибкой. Этот коммит нельзя использовать для рабочего деплоя.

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
| `_RUNTIME` | Поддерживаемый GCP runtime выбранного языка; пока не выбран |
| `_ENTRY_POINT` | Имя обработчика приложения; пока не реализован |
| `_SOURCE_DIR` | `app` — каталог исходников с `.gcloudignore` |
| `_VERIFY_IMAGE` | Образ с инструментами выбранного языка для тестов/сборки |
| `_RUNTIME_SERVICE_ACCOUNT` | Email `bridge-runtime` |
| `_FUNCTION_BUILD_SERVICE_ACCOUNT` | Email `bridge-build` |
| `_STAGE_BUCKET` | Имя созданного bucket, без `gs://` |
| `_ARTIFACT_REPOSITORY` | ID созданного Docker repository |
| `_MAX_INSTANCES` | `2` по умолчанию |

`PROJECT_ID`, `TAG_NAME` и `COMMIT_SHA` передаёт Cloud Build. Деплой явно использует
проект самой сборки. Обязательные пустые значения останавливают релиз. Секреты
через substitutions не передаются. [Подстановки Cloud Build](https://docs.cloud.google.com/build/docs/configuring-builds/substitute-variable-values).

## Ресурсы самого моста — после реализации приложения

Этот раздел описывает следующую фазу настройки; релизный каркас её не выполняет.
Перед включением первого релиза необходимо:

1. Реализовать `app/` и HTTP entry point, выбрать runtime и `_VERIFY_IMAGE`.
   Заменить блокировку `ci/verify-app.sh` реальной установкой зависимостей по lockfile,
   тестами и сборкой. Создать `app/.gcloudignore`, исключив секреты, `.env`, ключи,
   локальные зависимости и прочие файлы, не нужные runtime.
2. Включить `firestore.googleapis.com`, `cloudtasks.googleapis.com` и
   `cloudkms.googleapis.com`. Создать Firestore Native в согласованной локации,
   очередь Cloud Tasks и симметричный KMS-ключ. Выдать runtime доступ к Firestore
   (`roles/datastore.user`), enqueue на конкретную очередь
   (`roles/cloudtasks.enqueuer`) и encrypt/decrypt на конкретный ключ
   (`roles/cloudkms.cryptoKeyEncrypterDecrypter`). Для задач с OIDC использовать
   отдельный task-caller аккаунт; ограничить `actAs` этим аккаунтом, проверять его
   token, issuer и audience в обработчике внутренней доставки.
3. Создать секреты `telegram-bot-token`, `telegram-webhook-secret` и секрет/настройки
   выбранной аутентификации MCP. Добавить значения через Secret Manager UI или stdin
   с выключенным shell tracing. Не использовать значения в аргументах, Git и логах.
   Runtime получает `roles/secretmanager.secretAccessor` только на эти секреты;
   build-аккаунтам содержимое секретов не требуется. До первого рабочего релиза
   добавить в конфиг привязку **конкретных версий** секретов к runtime и несекретные
   настройки: один разрешённый Telegram user ID, chat ID, очередь, БД и имя KMS-ключа.
   Текущий конфиг секреты и environment variables не задаёт.
4. Хранить подписки и дедупликацию в Firestore, не в памяти функции. Сохранять
   principal, callback URL, фильтры, expiration и зашифрованный секрет подписки.
   Не удалять живые подписки TTL-правилом для обработанных сообщений. Проверять
   callback, подписывать MCP Events, сохранять event ID при повторной доставке.
5. Проверить аутентификацию MCP, Telegram webhook secret, `chat.type=private`,
   оба разрешённых ID и атомарную защиту `send_reply` от повторной отправки.
   При неоднозначном результате Telegram sendMessage фиксировать `unknown`,
   не повторять отправку автоматически.

## Первый релиз и HTTP-доступ

После реализации и проверок объедините изменения в основную ветку, затем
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
```

Тесты читают настоящий `cloudbuild.yaml` и исполняют его entry points с подменённым
`gcloud`, без доступа к GCP. Они проверяют теги, обязательные параметры, отказ при
ошибке проверок и аргументы деплоя. Реальные IAM, Cloud Build и «пинг → ответ»
требуют отдельной проверки после выбора проекта и реализации моста.
