# Deployment guide

Deploy Telegram ↔ Dot in your own Google Cloud project and verify the first Telegram reply. See the [README](README.md) for bridge features and usage.

## GCP setup

Start with a GitHub fork or copy you can administer and push tags to, a Google Cloud project with billing, a Telegram account, and a ChatGPT workspace that allows custom OAuth MCP servers and MCP Events for your Dot. The project must permit public HTTPS invocation for Telegram and ChatGPT. Use [Cloud Shell](https://shell.cloud.google.com/) or a Bash terminal with the Google Cloud CLI, Git, Python 3, and curl. Run Git commands from your clone with `origin` pointing to your fork or copy. Keep the same shell for the exported variables below.

Follow the sections in order: create the build and runtime resources, deploy a private revision to obtain its HTTPS origin, configure Identity Platform and Telegram, then connect ChatGPT and verify a reply. Optional topics and groups can be configured later.

### 1. Project, billing, and APIs

Create a project in Google Cloud Console or select an existing one and link its billing account. Initial setup requires permission to enable APIs, create resources, and manage IAM. Give runtime identities only the roles needed below.

```bash
export BRIDGE_PROJECT='<your-project-id>'
export BRIDGE_REGION='<your-region>'
export BRIDGE_FUNCTION='telegram-dot-bridge'
export BRIDGE_STAGE_BUCKET='<globally-unique-bucket-name>'
export BRIDGE_ARTIFACT_REPO='telegram-dot-bridge'

gcloud auth login

gcloud services enable \
  serviceusage.googleapis.com cloudresourcemanager.googleapis.com \
  cloudfunctions.googleapis.com run.googleapis.com cloudbuild.googleapis.com \
  artifactregistry.googleapis.com storage.googleapis.com logging.googleapis.com \
  iam.googleapis.com secretmanager.googleapis.com \
  --project="$BRIDGE_PROJECT"

gcloud projects describe "$BRIDGE_PROJECT"
gcloud billing projects describe "$BRIDGE_PROJECT"
```

Check that billing is enabled and that your region supports Node.js 24 on Cloud Run functions, second-generation Cloud Build repositories, Firestore, and Cloud Tasks. The examples use one region for all regional resources. Secret Manager is for the Cloud Build GitHub connection. The bridge's runtime configuration is separate. Build and storage charges can still accrue when the function scales to zero.

`gcloud functions deploy` uses `cloudresourcemanager.googleapis.com` to validate the project. If the error reports `reason: SERVICE_DISABLED`, have a project administrator enable the API named in the `service` field, wait for the change to take effect, and retry the same build. The build service account can deploy without the Service Usage Admin role once the required APIs are enabled.

### 2. Source and image storage

```bash
gcloud storage buckets create "gs://$BRIDGE_STAGE_BUCKET" \
  --project="$BRIDGE_PROJECT" --location="$BRIDGE_REGION" \
  --uniform-bucket-level-access --public-access-prevention

gcloud artifacts repositories create "$BRIDGE_ARTIFACT_REPO" \
  --project="$BRIDGE_PROJECT" --location="$BRIDGE_REGION" \
  --repository-format=docker
```

For existing resources, verify the owner and region before reusing them. Artifacts and source files remain after deployment. Set retention and cleanup policies with rollback requirements in mind. GCP also creates a managed function source bucket. [Function build process](https://docs.cloud.google.com/functions/docs/building)

### 3. Service accounts and IAM

Create three service accounts. Use IAM service account bindings and keep JSON key downloads disabled for this setup.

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

`bridge-release` runs the outer Cloud Build job and deploy command. `bridge-build` builds the function image. `bridge-runtime` runs the application and receives its roles in [Runtime resources](#runtime-resources). Keep the standard Google service agents in place and grant the listed roles to each custom identity. Trigger operators need the appropriate Cloud Build permissions and `iam.serviceAccounts.actAs` on `bridge-release`. [Cloud Functions IAM roles](https://docs.cloud.google.com/functions/docs/reference/iam/roles)

### 4. GitHub connection

In Cloud Build → Repositories, create a **second-generation** GitHub connection in your chosen region. Install the Google Cloud Build GitHub App for the repository, complete authorization, and connect it. Initial setup requires GitHub repository admin access. Keep GitHub PATs out of Git and build substitutions.

Copy the full resource name of the connected repository.

```text
projects/PROJECT_ID/locations/REGION/connections/CONNECTION/repositories/REPOSITORY
```

### 5. Release trigger

In Cloud Build → Triggers, configure the trigger as follows.

| Setting | Value |
| --- | --- |
| Event | Push new tag |
| Repository | The connected repository |
| Region | The repository connection's region |
| Tag pattern (RE2) | The expression below |
| Configuration | Cloud Build configuration file from the repository |
| Path | `cloudbuild.yaml` (from the repository root) |
| Service account | `bridge-release@PROJECT_ID.iam.gserviceaccount.com` |

```regex
^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$
```

The pattern matches releases such as `v0.1.0` and `v1.2.3`. Leading zeroes, missing segments, prerelease suffixes, and build metadata are excluded. Protect creation and updates of `v*` tags with GitHub rulesets so only authorized accounts can trigger production releases. [Manage Cloud Build triggers](https://docs.cloud.google.com/build/docs/automating-builds/create-manage-triggers)

For a standard deployment, use the repository's [`cloudbuild.yaml`](cloudbuild.yaml) as-is. Enter the required substitutions and any overrides in the Cloud Build trigger.

#### Required substitutions

| Substitution | Value to enter in the trigger |
| --- | --- |
| `_REGION` | Value of `BRIDGE_REGION` |
| `_RUNTIME_SERVICE_ACCOUNT` | Value of `BRIDGE_RUNTIME_SA` |
| `_FUNCTION_BUILD_SERVICE_ACCOUNT` | Value of `BRIDGE_BUILD_SA` |
| `_STAGE_BUCKET` | Value of `BRIDGE_STAGE_BUCKET`, without `gs://` |

#### Optional substitutions with defaults

Leave these out of the trigger to use the defaults from `cloudbuild.yaml`.

| Substitution | Default | When to override |
| --- | --- | --- |
| `_FUNCTION_NAME` | `telegram-dot-bridge` | Set it to `BRIDGE_FUNCTION` if you chose a different function name. |
| `_RUNTIME` | `nodejs24` | If the application has been adapted to another supported runtime. |
| `_ENTRY_POINT` | `bridge` | If the function export changes. |
| `_SOURCE_DIR` | `app` | If the application source moves to another directory with its own `.gcloudignore`. |
| `_VERIFY_IMAGE` | `node:24-bookworm-slim` | If the build needs a different image to run the application checks. |
| `_ARTIFACT_REPOSITORY` | `telegram-dot-bridge` | Set it to `BRIDGE_ARTIFACT_REPO` if you created a Docker repository with a different name. |
| `_MAX_INSTANCES` | `2` | If you want a different limit, such as `1`. |
| `_RUNTIME_ENV_FILE` | Empty | To merge non-secret settings from a JSON file in `deploy/`. Leave it unset for the first deployment and to preserve runtime variables on subsequent deployments. |

Enter actual values in the trigger form. Cloud Build cannot read the variables exported in your shell. Cloud Build supplies `PROJECT_ID`, `TAG_NAME`, and `COMMIT_SHA` and deploys into the trigger's project. Keep secrets out of substitutions. [Cloud Build substitutions](https://docs.cloud.google.com/build/docs/configuring-builds/substitute-variable-values)

## Runtime resources

Create the database, queue, and IAM bindings separately from the release pipeline.

```bash
gcloud services enable firestore.googleapis.com cloudtasks.googleapis.com \
  --project="$BRIDGE_PROJECT"

gcloud firestore databases create --database='(default)' \
  --project="$BRIDGE_PROJECT" --location="$BRIDGE_REGION" --type=firestore-native
gcloud firestore fields ttls update deleteAfter --enable-ttl \
  --project="$BRIDGE_PROJECT" --database='(default)' --collection-group=telegram_dot_bridge

gcloud tasks queues create bridge-delivery --project="$BRIDGE_PROJECT" \
  --location="$BRIDGE_REGION" --max-attempts=16 --min-backoff=30s --max-backoff=300s \
  --max-concurrent-dispatches=1 --max-dispatches-per-second=1

gcloud projects add-iam-policy-binding "$BRIDGE_PROJECT" \
  --member="serviceAccount:$BRIDGE_RUNTIME_SA" --role=roles/datastore.user
gcloud tasks queues add-iam-policy-binding bridge-delivery --project="$BRIDGE_PROJECT" \
  --location="$BRIDGE_REGION" --member="serviceAccount:$BRIDGE_RUNTIME_SA" \
  --role=roles/cloudtasks.enqueuer
gcloud iam service-accounts create bridge-task-caller --project="$BRIDGE_PROJECT"
export BRIDGE_TASK_SA="bridge-task-caller@$BRIDGE_PROJECT.iam.gserviceaccount.com"
gcloud iam service-accounts add-iam-policy-binding "$BRIDGE_TASK_SA" \
  --project="$BRIDGE_PROJECT" --member="serviceAccount:$BRIDGE_RUNTIME_SA" \
  --role=roles/iam.serviceAccountUser
```

Reuse an existing database with its configured ID and location. Cloud Tasks OIDC uses Google's Cloud Tasks service agent with `roles/cloudtasks.serviceAgent`, which Google normally provisions for new projects. Reserve this role for that service agent. The bridge verifies the task ID token signature, issuer, audience, email, and `email_verified`. The queue may retry startup failures, and the application caps delivery at eight attempts per MCP event. [Cloud Tasks HTTP targets](https://docs.cloud.google.com/tasks/docs/creating-http-target-tasks)

## Deploy the first revision

Push a new tag from your clone after the trigger is enabled. Choose a free `vX.Y.Z` tag in your repository. Forks can already contain upstream tags, so check before choosing. Tag a commit that contains the Cloud Build configuration described here.

```bash
git fetch origin --tags
git tag --list 'v*' --sort=-version:refname
read -r -p 'New release tag: ' BRIDGE_RELEASE_TAG
git tag -a "$BRIDGE_RELEASE_TAG" -m "Release $BRIDGE_RELEASE_TAG" HEAD &&
  git push origin "refs/tags/$BRIDGE_RELEASE_TAG"
```

In **Cloud Build → History**, wait for the build to succeed. Its steps validate the release, test the application, and deploy the function. On the first deployment, the function can start with no runtime variables. On subsequent deployments the pipeline checks that `TELEGRAM_ADMIN_USER_ID` is set.

A new HTTP function starts private under Google Cloud IAM. Find the underlying Cloud Run service and use its HTTPS URL as the OAuth origin, Telegram webhook base, and Cloud Tasks target. Set `PUBLIC_URL` explicitly to this value in the runtime settings below. Keep the same origin throughout setup.

```bash
BRIDGE_RUN_RESOURCE=$(gcloud functions describe "$BRIDGE_FUNCTION" --gen2 \
  --project="$BRIDGE_PROJECT" --region="$BRIDGE_REGION" \
  --format='value(serviceConfig.service)')
export BRIDGE_RUN_SERVICE="${BRIDGE_RUN_RESOURCE##*/}"
export BRIDGE_PUBLIC_URL=$(gcloud run services describe "$BRIDGE_RUN_SERVICE" \
  --project="$BRIDGE_PROJECT" --region="$BRIDGE_REGION" --format='value(status.url)')
printf '%s\n' "$BRIDGE_PUBLIC_URL"
```

If the hostname or service name is empty, check the project, region, function name, and build result before continuing. A custom domain is optional. If you already mapped one with working HTTPS, use that origin consistently instead.

## Identity Platform and OAuth

Use the function's project for Identity Platform on a fresh install. The bridge runs its own MCP OAuth authorization server and accepts access tokens issued by the bridge at `/mcp`.

1. Enable the APIs and grant the runtime service account permission to read the Identity Platform user using the commands below. Then open **Identity Platform** in the Google Cloud console and select **Enable Identity Platform** to initialize the project if prompted.
2. In **Google Auth Platform**, complete Branding and Audience. In Testing mode, add your Google account as a test user. Under **Clients**, create a **Web application** OAuth client. Add the exact redirect URI `<BRIDGE_PUBLIC_URL>/oauth/google/callback`, using the actual origin from the preceding section. Also keep the Identity Platform handler URI shown in the Google provider setup if you will use browser sign-in to create the owner account.
3. In **Identity Platform → Providers**, enable **Google**, set the support email, and configure that OAuth client ID and secret. In **Settings → Security → Authorized domains**, add the hostname from `BRIDGE_PUBLIC_URL` without `https://` or a path.
4. In **APIs & Services → Credentials**, get or create a key in the identity project. Use it as `IDENTITY_PLATFORM_API_KEY`. For a restricted key, allow the Identity Toolkit API. The bridge makes server-side requests, so the key must work without HTTP referrer restrictions.
5. Create the owner record by signing in once with Google through the official Identity Platform JavaScript example. Use the SDK configuration from **Identity Platform → Providers → Application setup details**, serve the example over HTTP (for example with `python3 -m http.server 8000 --bind 127.0.0.1` for `http://localhost:8000`), and add `localhost` to Identity Platform's authorized domains for that test if necessary. The Google browser flow uses the provider's `https://<auth-domain>/__/auth/handler` redirect URI. Use the actual handler shown by Identity Platform. After signing in, find the account under **Identity Platform → Users**, confirm the Google provider, and copy its **UID** into `ALLOWED_IDENTITY_UID`. You can reuse an existing Google-linked account in this project. The bridge requires a verified Google email and an existing account, since it sets `autoCreate: false`. Remove any temporary authorized domain when it is no longer needed.

```bash
export BRIDGE_IDENTITY_PROJECT="$BRIDGE_PROJECT"
gcloud services enable identitytoolkit.googleapis.com --project="$BRIDGE_IDENTITY_PROJECT"
gcloud projects add-iam-policy-binding "$BRIDGE_IDENTITY_PROJECT" \
  --member="serviceAccount:$BRIDGE_RUNTIME_SA" --role=roles/firebaseauth.viewer
```

If you deliberately use a separate Identity Platform project, change `BRIDGE_IDENTITY_PROJECT` before running the commands and set `IDENTITY_PLATFORM_PROJECT_ID` on the function. Google returns the user to `/oauth/google/callback`. The MCP client receives a separate authorization code at its own registered redirect URI. [Google provider and browser sign-in example](https://docs.cloud.google.com/identity-platform/docs/web/google) · [CODE_FLOW](https://docs.cloud.google.com/identity-platform/docs/reference/rest/v1/accounts/createAuthUri)

## Create the Telegram bot and find the owner ID

Open [@BotFather](https://t.me/BotFather), send `/newbot`, choose a display name and a unique username ending in `bot`, and save the token privately. For the first unthreaded private-chat test, leave **Threaded Mode** off. Open the link to your new bot from your owner account and press **Start**, then send `ping setup` in its private chat. A newly created bot has no webhook, so the Bot API can return the private message via `getUpdates`.

Define the following helper in your local Bash session. It prompts for credentials and prints only the verified private IDs or the webhook check result. It uses Python's standard library.

```bash
bridge_telegram_setup() {
  python3 - "$@" <<'PY'
from getpass import getpass
import json
import re
import sys
from urllib.error import URLError
from urllib.request import Request, urlopen

action = sys.argv[1]
token = getpass('BotFather token: ')
if not re.fullmatch(r'\d+:[A-Za-z0-9_-]+', token):
    sys.exit('Invalid token format.')

def call(method, **params):
    request = Request(f'https://api.telegram.org/bot{token}/{method}',
                      data=json.dumps(params).encode(),
                      headers={'Content-Type': 'application/json'})
    try:
        with urlopen(request, timeout=15) as result:
            data = json.load(result)
        if data['ok']:
            return data['result']
    except (URLError, TimeoutError, ValueError):
        pass
    sys.exit(f'{method} failed. Check the credentials and settings.')

if action == 'owner-id':
    if call('getWebhookInfo')['url']:
        sys.exit('Use a new bot without a webhook for this discovery step.')
    ids = set()
    for update in call('getUpdates', allowed_updates=['message']):
        message = update.get('message', {})
        chat, sender = message.get('chat', {}), message.get('from', {})
        if (chat.get('type') == 'private' and not sender.get('is_bot')
                and chat.get('id') and chat['id'] == sender.get('id')):
            ids.add(chat['id'])
    if len(ids) != 1:
        sys.exit('Expected one private sender. Use only your own account and send a fresh message.')
    print(ids.pop())
elif action == 'set-webhook':
    url = sys.argv[2].rstrip('/') + '/telegram/webhook'
    secret = getpass('Configured TELEGRAM_WEBHOOK_SECRET: ')
    if not re.fullmatch(r'[A-Za-z0-9_-]{32,256}', secret):
        sys.exit('Invalid webhook secret format.')
    updates = ['message', 'guest_message', 'callback_query']
    call('setWebhook', url=url, secret_token=secret, allowed_updates=updates)
    info = call('getWebhookInfo')
    if info['url'] != url or set(info.get('allowed_updates', ())) != set(updates):
        sys.exit('Webhook configuration did not match.')
    print('Webhook configured. Pending updates:', info['pending_update_count'])
else:
    sys.exit('Use owner-id or set-webhook.')
PY
}

bridge_telegram_setup owner-id
```

Use the printed value as `TELEGRAM_ADMIN_USER_ID`. Generate the webhook secret locally with the command below and save it alongside the token for the next steps. It is a value you choose, separate from the BotFather token.

```bash
python3 -c 'import secrets; print(secrets.token_urlsafe(32))'
```

## Function environment variables

In **Cloud Run**, open the service named by `BRIDGE_RUN_SERVICE`. Choose **Edit & deploy new revision → Variables & secrets → Variables**, enter these six runtime variables, and deploy the revision. Use the values collected above.

| Runtime variable | Value |
| --- | --- |
| `PUBLIC_URL` | Exact root HTTPS origin from `BRIDGE_PUBLIC_URL`, without a path |
| `TELEGRAM_ADMIN_USER_ID` | Private Telegram owner ID printed by `bridge_telegram_setup owner-id` |
| `TELEGRAM_BOT_TOKEN` | Full bot token from BotFather |
| `TELEGRAM_WEBHOOK_SECRET` | Random string of 32–256 characters from `A–Z a–z 0–9 _ -` |
| `ALLOWED_IDENTITY_UID` | UID of the Google-linked owner under Identity Platform → Users |
| `IDENTITY_PLATFORM_API_KEY` | Identity Toolkit project API key |

The bridge reads `process.env` directly. `app/.env.example` lists the variable names as a reference. These variables are separate from Cloud Build environment variables and substitutions. This setup can run without Secret Manager or `secretmanager.secretAccessor`. Keep credentials out of Git, shell commands, and logs, and disable HTTP debug logging for requests with credentials.

Cloud Build preserves manually configured values on subsequent releases. For an optional Git-managed configuration, copy [`deploy/runtime.env.example.json`](deploy/runtime.env.example.json) to a file in `deploy/` in your own repository, keep only the non-secret settings you want the build to manage, replace every placeholder, and set `_RUNTIME_ENV_FILE` in the trigger to that file's path. A missing or invalid file fails validation. If an existing trigger explicitly points to the former `deploy/runtime.env.json`, remove that override before deploying this version, or point it to a valid file in your own repository. An already configured `PUBLIC_URL` stays on the function when the file is omitted.

Explicit values take precedence over defaults.

| Runtime variable | Default |
| --- | --- |
| `GCP_PROJECT_ID` | Service project ID from Cloud Run metadata |
| `TASKS_LOCATION` | Service region from Cloud Run metadata |
| `IDENTITY_PLATFORM_PROJECT_ID` | `GCP_PROJECT_ID` |
| `TASKS_QUEUE` | `bridge-delivery` |
| `TASK_CALLER_SERVICE_ACCOUNT` | `bridge-task-caller@<GCP_PROJECT_ID>.iam.gserviceaccount.com` |
| `PUBLIC_URL` | Deterministic Cloud Run URL based on service name, project number, and region |
| `FIRESTORE_DATABASE` | `(default)` |
| `STATE_COLLECTION` | `telegram_dot_bridge` |
| `MCP_ALLOWED_ORIGINS` | `https://chatgpt.com` |
| `MCP_OAUTH_CLIENTS` | `[]` |
| `CALLBACK_ALLOWED_HOSTS` | Empty list, which rejects all callback destinations |

The bridge checks both the chat ID and the sender's ID against `TELEGRAM_ADMIN_USER_ID` in private chat. Group access grants permission to use the bridge in that group. Admin actions still require the owner's private chat. OAuth is separately bound to `ALLOWED_IDENTITY_UID`. The default queue and service account names match the resources created above. [Cloud Run metadata](https://docs.cloud.google.com/run/docs/container-contract#metadata-server)

When `PUBLIC_URL` is unset, the fallback deterministic URL assumes `<service>-<project-number>` fits a 63-character DNS label and that the default Cloud Run endpoint is enabled. Using the URL returned by Cloud Run avoids that assumption. [Cloud Run URL format](https://docs.cloud.google.com/run/docs/triggering/https-request)

`ci/release.sh` updates only the keys in the selected JSON file via `--update-env-vars` in a structured flags file. Manually configured credentials and other runtime variables stay in place. JSON values with commas and quotes pass through without shell evaluation. To remove an existing variable, edit the runtime configuration directly. [Environment flags](https://docs.cloud.google.com/sdk/gcloud/reference/functions/deploy) · [Structured flags file](https://docs.cloud.google.com/sdk/gcloud/reference/topic/flags-file)

Rotate a token or API key by updating its runtime value and deploying a new revision. When you rotate `TELEGRAM_WEBHOOK_SECRET`, update Telegram's `setWebhook` secret in coordination.

## Enable HTTP access and register the webhook

Before opening access, configure a Log Router exclusion on every sink that stores Cloud Run request logs for this service (including `_Default`). Standard request logs can include Google code and state values in OAuth URLs. Replace `YOUR_RUN_SERVICE` with the actual service name and keep application logging enabled.

```text
resource.type="cloud_run_revision"
resource.labels.service_name="YOUR_RUN_SERVICE"
log_id("run.googleapis.com/requests")
httpRequest.requestUrl =~ "/(authorize|oauth/[^?]*|token)([?]|$)"
```

Telegram and ChatGPT need unauthenticated invocation at the Google Cloud IAM layer. The application still checks the Telegram secret, OAuth access token, and Cloud Tasks OIDC token on their respective routes. The following binding requires permission to change the service IAM policy. If your organization disallows public invocation, resolve that constraint before registering external callers. Subsequent tagged deployments preserve the invocation policy. [HTTP IAM](https://docs.cloud.google.com/functions/docs/securing/managing-access-iam)

```bash
gcloud run services add-iam-policy-binding "$BRIDGE_RUN_SERVICE" \
  --project="$BRIDGE_PROJECT" --region="$BRIDGE_REGION" \
  --member=allUsers --role=roles/run.invoker

curl -fsS "$BRIDGE_PUBLIC_URL/health"
curl -fsS "$BRIDGE_PUBLIC_URL/.well-known/oauth-authorization-server"
```

Expect `{"ok":true}` from `/health` and an `issuer` equal to `BRIDGE_PUBLIC_URL` in the OAuth metadata. `/health` checks liveness only. If discovery returns 503, check the missing or invalid setting in the `BRIDGE_CONFIGURATION_UNAVAILABLE` application log. After both checks succeed, register the webhook and enter the same secret used by the function. The helper includes all three supported update types and verifies the result with `getWebhookInfo`. [Telegram setWebhook](https://core.telegram.org/bots/api#setwebhook)

```bash
bridge_telegram_setup set-webhook "$BRIDGE_PUBLIC_URL"
```

## Connect ChatGPT and Dot

Connect `<BRIDGE_PUBLIC_URL>/mcp` through **Add custom MCP server** with OAuth in the account or space that contains your Dot. Sign in as the Google user configured above. Check discovery of `get_message`, `send_reply`, and `telegram.message.received`. Confirm that the plugin policy allows background calls to `send_reply`. The bridge supports Streamable HTTP via `initialize`. MCP 2.0 discovery is unsupported.

Choose **CIMD** when the form offers it and leave **Client ID** and **Client Secret** blank. The bridge loads the public document at `https://chatgpt.com/oauth/client.json`, validates it, and uses the exact redirect URI it contains. The client document is allowlisted, redirects are disabled, and the cache lasts five minutes. OAuth discovery advertises `none`, PKCE S256, `iss`, and the `telegram:reply` scope. [OpenAI OAuth requirements](https://developers.openai.com/plugins/build/auth)

To register a public client manually, set the optional `MCP_OAUTH_CLIENTS` environment variable to a JSON string.

```json
[{"id":"bridge-chatgpt","name":"ChatGPT","redirectUris":["https://chatgpt.com/connector_platform_oauth_redirect"]}]
```

Copy the exact redirect URI from the connection form. Set this JSON as a runtime variable or use your own optional Cloud Build runtime file. Confidential clients, DCR, `private_key_jwt`, and Codex loopback callbacks are unsupported. After Google sign-in, choose **Allow** on the bridge's consent screen to issue the authorization code.

For the first test, set `chat_id` to the same numeric ID as `TELEGRAM_ADMIN_USER_ID` (as a decimal string) and omit `route_key`. Explicitly ask your Dot to subscribe. For example:

> Subscribe to `telegram.message.received` for my authorized private chat. For each event, answer `data.text` through `send_reply` using `data.event_id`. Reply to `ping <label>` with `pong <label>`. You may send these replies in the background. If the tool returns `sending` or `unknown`, avoid sending a second copy.

You can leave `CALLBACK_ALLOWED_HOSTS` unset for OAuth setup. An empty list rejects all MCP Events callback destinations. Add the confirmed callback hostname from your OpenAI setup to the runtime variable. If the setup does not show it, try the subscription once with the list empty and check `callbackHost` using the filter below. Confirm the hostname belongs to the intended OpenAI integration before adding it. Use exact hostnames separated by commas. Deploy the runtime-variable update as a new Cloud Run revision and retry the subscription. Keep signing secrets and full callback URLs out of Git and logs. DNS is checked on each connection. Private, loopback, link-local, and other non-public addresses are rejected, and redirects are disabled.

If ChatGPT reports a generic subscription error, filter by service and MCP result in Logs Explorer.

```text
resource.type="cloud_run_revision"
resource.labels.service_name="YOUR_RUN_SERVICE"
jsonPayload.code="BRIDGE_MCP_RESULT"
```

Replace `YOUR_RUN_SERVICE` with the actual service name. `events/list` with result `ok` confirms event discovery. `events/subscribe` with `callback_destination_rejected` indicates a rejected destination, and `callbackHost` contains only the hostname when present. `callback_verification_failed` means the address passed the initial check, but the challenge request or validation failed. `rpcCode` contains the JSON-RPC code even when the HTTP log shows 200.

Once the subscription is confirmed, send `ping first-deploy` in the owner's private chat. Expect one `pong first-deploy` from the bot. Then run the [additional acceptance checks](#acceptance-testing-diagnostics-and-rollback) or configure [private topics](README.md#private-chat-topics) and [family groups](README.md#family-groups).

## Acceptance testing, diagnostics, and rollback

Verify that the intended Dot can subscribe to a custom plugin event and call `send_reply` in the background. Close ChatGPT and send `ping <label>` from the authorized private chat. Expect one `pong <label>` in the same chat. Replaying the update and the reply call should produce no additional reply. Restart the function and confirm that the subscription remains. A wrong webhook secret, mismatched sender or chat ID, or unauthorized group must produce no event or reply. [MCP Events](https://developers.openai.com/plugins/build/mcp-events) · [Telegram setWebhook](https://core.telegram.org/bots/api#setwebhook)

Check the Cloud Build trigger history and nested function build, then verify the state and release labels with `gcloud functions describe`. Correlate logs by IDs and keep tokens, secrets, callback URLs, and private message text out of logs. A callback `2xx` acknowledges receipt of the event. The Dot's reply is a separate operation.

After fixing external configuration such as a disabled API, retry the failed build for the original tag from Cloud Build. Publish code fixes under a new version. Run one release at a time to prevent an older build from finishing after a newer one. To roll back, create a fresh version tag on a known-good commit and wait for Cloud Build. This restores code and JSON-managed non-secret settings. Manually entered credentials, data, and IAM are kept.

## Test the release configuration locally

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

Python tests read the actual `cloudbuild.yaml` and run its entry points with a stubbed `gcloud`. Node tests exercise the real HTTP entry point with mocked cloud adapters from webhook to signed event, mock Dot, and `send_reply`. Coverage includes the OAuth flow, concurrent replies, callback denial, retries, expiry and revocation, queue failures, and ambiguous Telegram responses. Test application instances share storage across restarts.

`npm start` starts Functions Framework on port 3000. Without cloud configuration, `/health` responds with 200 and application routes return 503. Production uses OAuth, Firestore, and Cloud Tasks; tests inject their adapters directly. Verify live Google token validation and revocation, IAM, Cloud Build, OAuth login and refresh, and the ping-to-reply flow separately with your configured Dot.

The package override `cloudevents → uuid@11.1.1` preserves the CloudEvents `v4` API used here and replaces the older vulnerable uuid version. The Functions Framework smoke test checks that the package loads.

To verify Firestore transactions, run a local Firestore Emulator (Java 21+) at `127.0.0.1:8686` with the project ID `demo-telegram-dot-bridge`, then run this in `app/`.

```bash
FIRESTORE_EMULATOR_HOST=127.0.0.1:8686 npm test
```

Integration tests use a randomly named collection and remove test data on completion. They exercise concurrent code redemption and refresh rotation with independent clients, grant revocation, and TTL timestamps. The tests skip emulator-only cases when the variable is unset and only accept a local emulator address. Tested with the official `cloud-firestore-emulator` v1.22.0 (SHA-256 `9b6498b7f62714d67f48f59b3818883cd682dbcd46b9f59511de81c97bb5166c`).

## Migrate to a single Telegram owner ID

When upgrading from v0.6.0, first set `TELEGRAM_ADMIN_USER_ID` on the function to the owner's verified numeric Telegram ID. Reuse the ID from `ALLOWED_TELEGRAM_USER_ID` and `ALLOWED_TELEGRAM_CHAT_ID`. If they differed, verify both the author's ID and the bot's private chat ID. The current bridge requires both to match the new setting. During an upgrade Cloud Build checks this variable before switching traffic. If the check fails, set the value and retry the same build.

After the upgrade, verify ordinary private chat, a private topic, and `/access`, then remove both previous runtime variables. Replace the old keys in your Cloud Build JSON file if you use it for those values. An unchanged owner ID preserves route and subscription keys. Before rolling traffic back to an older version that needs both variables, restore them with the same ID.

## Upgrade from v0.4.1 and roll back

1. Before upgrading, record the serving Cloud Run revision, `TELEGRAM_FAMILY_GROUP`, and task settings including Activity bindings. Keep the state collection, TTL, and webhook. If guest diagnostics are enabled, explicitly set `TELEGRAM_GUEST_DIAGNOSTICS_BOT_USERNAME`.
2. Deploy the new release. The bridge now loads the group allowlist from Firestore. Register the previous closed group with `/access add-group`, check it with `/access users CHAT_ID`, and restore allowed users with the native picker. The owner is protected from removal and admin commands use `TELEGRAM_ADMIN_USER_ID`. Remove the obsolete group settings `TELEGRAM_FAMILY_GROUP` and `TELEGRAM_FAMILY_GROUPS` after verification.
3. Refresh ChatGPT once for the current route description. Check unthreaded private chat and the previous group subscription with the same `chat_id` and `route_key`. The same callback can renew the existing key. Before changing the callback, unsubscribe the old task or wait for expiry, then subscribe again and check the Activity binding.
4. When ready, enable Threaded Mode in BotFather and run the two-topic test. Add a second group and verify that access stays isolated. Adding groups or topics later uses the same schema.
5. For rollback, pause the new tasks. If using Threaded Mode, disable it in BotFather and verify `getMe.has_topics_enabled=false` and `getWebhookInfo.pending_update_count=0`. Compare the previous `TELEGRAM_FAMILY_GROUP` to current permissions in `/access`. If they match, route 100% of traffic to the saved v0.4.1 revision under **Manage traffic**. Otherwise, set `TELEGRAM_FAMILY_GROUP` to one currently authorized closed group and its current user IDs, or remove it if the group is disabled. Retry the build for tag `v0.4.1` from Cloud Build history to deploy the old code with that configuration. Refresh ChatGPT and verify the previous private and group tasks.

Upgrade and rollback preserve existing history. The same route and subscription epoch can read authorized history within its one-day window. Recreating a subscription starts new history. Firestore continues applying the TTL policy to expired documents, including private topic documents created before a rollback.
