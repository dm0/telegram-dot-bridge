#!/usr/bin/env bash
set -euo pipefail

fail() { printf '%s\n' "$1" >&2; exit 1; }
mode=${1:-validate}
[[ "$mode" == validate || "$mode" == deploy ]] || fail 'Expected validate or deploy.'

# Check even when the trigger has a tag filter: manual builds can bypass it.
[[ ${RELEASE_TAG:-} =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] ||
  fail 'Release requires a tag vX.Y.Z (no prerelease, suffix, or leading zero).'
[[ ${RELEASE_COMMIT:-} =~ ^[0-9a-f]{40}$ ]] || fail 'Missing full release COMMIT_SHA.'

for setting in RELEASE_PROJECT RELEASE_REGION RELEASE_FUNCTION RELEASE_RUNTIME \
  RELEASE_ENTRY_POINT RELEASE_SOURCE RELEASE_RUNTIME_SA RELEASE_FUNCTION_BUILD_SA \
  RELEASE_STAGE_BUCKET RELEASE_ARTIFACT_REPOSITORY RELEASE_MAX_INSTANCES; do
  [[ -n ${!setting:-} ]] || fail "Required build setting is empty: $setting"
done

[[ $RELEASE_PROJECT =~ ^[a-z][a-z0-9-]{4,28}[a-z0-9]$ ]] || fail 'Invalid project ID.'
[[ $RELEASE_REGION =~ ^[a-z]+(-[a-z]+)+[0-9]+$ ]] || fail 'Invalid region.'
[[ $RELEASE_FUNCTION =~ ^[a-z][a-z0-9-]{0,62}$ ]] || fail 'Invalid function name.'
[[ $RELEASE_RUNTIME =~ ^[a-z][a-z0-9]+$ ]] || fail 'Invalid runtime ID.'
[[ $RELEASE_ENTRY_POINT =~ ^[A-Za-z_][A-Za-z0-9_.]*$ ]] || fail 'Invalid entry point.'
[[ $RELEASE_MAX_INSTANCES =~ ^[1-9][0-9]*$ ]] || fail 'MAX_INSTANCES must be positive.'
[[ $RELEASE_STAGE_BUCKET =~ ^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$ ]] || fail 'Invalid stage bucket name (omit gs://).'
[[ $RELEASE_ARTIFACT_REPOSITORY =~ ^[a-z][a-z0-9-]*$ ]] || fail 'Invalid artifact repository ID.'

for identity in "$RELEASE_RUNTIME_SA" "$RELEASE_FUNCTION_BUILD_SA"; do
  [[ $identity == *@"$RELEASE_PROJECT".iam.gserviceaccount.com &&
     $identity =~ ^[a-z][a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com$ ]] ||
    fail 'Service accounts must be explicit emails in the deployment project.'
done
[[ $RELEASE_RUNTIME_SA != "$RELEASE_FUNCTION_BUILD_SA" ]] || fail 'Use separate runtime and function build identities.'

# Upload a committed source subdirectory, not the whole build workspace.
[[ $RELEASE_SOURCE =~ ^[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*$ ]] || fail 'SOURCE_DIR must be a relative subdirectory.'
[[ -d $RELEASE_SOURCE && ! -L $RELEASE_SOURCE ]] || fail 'Application source directory does not exist.'
[[ -f $RELEASE_SOURCE/.gcloudignore ]] || fail 'Application must define its .gcloudignore before release.'
if [[ -n ${RELEASE_ENV_FILE:-} ]]; then
  [[ $RELEASE_ENV_FILE =~ ^deploy/[A-Za-z0-9._-]+\.json$ && -f $RELEASE_ENV_FILE ]] || fail 'Runtime JSON configuration is missing.'
  # The slim Cloud CLI image can bundle Python without adding it to PATH.
  if ! release_python=$(command -v python3); then
    release_python=$(gcloud info --format='value(basic.python_location)') || fail 'Could not locate the Cloud CLI Python interpreter.'
  fi
  [[ -n $release_python && -x $release_python ]] || fail 'Runtime JSON validation requires a Python interpreter.'
else
  printf '%s\n' 'No runtime JSON selected; preserving existing runtime variables. Configure the function before enabling OAuth or Telegram.'
fi

if [[ $mode == validate ]]; then
  if [[ -n ${RELEASE_ENV_FILE:-} ]]; then
    "$release_python" ci/validate-env.py "$RELEASE_ENV_FILE" "$RELEASE_PROJECT" "$RELEASE_REGION"
  fi
  printf 'Validated release %s at %s.\n' "$RELEASE_TAG" "$RELEASE_COMMIT"
  exit 0
fi

# Merge only the committed, non-secret settings. --env-vars-file would replace
# operator-managed credentials as well. A structured flags file preserves commas
# and quotes in JSON-valued settings such as MCP_OAUTH_CLIENTS without shell eval.
release_env_args=()
if [[ -n ${RELEASE_ENV_FILE:-} ]]; then
  release_env_flags=$(mktemp)
  trap 'rm -f -- "$release_env_flags"' EXIT
  "$release_python" ci/validate-env.py "$RELEASE_ENV_FILE" "$RELEASE_PROJECT" "$RELEASE_REGION" "$release_env_flags"
  release_env_args=("--flags-file=$release_env_flags")
fi

# An existing bridge requires the owner ID before switching traffic. Keep
# first-time bootstrap possible and only request the single non-secret field.
release_admin_id=''
if [[ -n ${RELEASE_ENV_FILE:-} ]]; then
  release_admin_id=$("$release_python" -c 'import json, sys; print(json.load(open(sys.argv[1])).get("TELEGRAM_ADMIN_USER_ID", ""))' "$RELEASE_ENV_FILE")
fi
if [[ -z $release_admin_id ]]; then
  if release_admin_id=$(gcloud functions describe "$RELEASE_FUNCTION" \
    --quiet --verbosity=error --project="$RELEASE_PROJECT" --region="$RELEASE_REGION" --gen2 \
    --format='value(serviceConfig.environmentVariables.TELEGRAM_ADMIN_USER_ID)' 2>&1); then
    [[ $release_admin_id =~ ^[1-9][0-9]{0,15}$ ]] && (( release_admin_id < 4503599627370496 )) ||
      fail 'Set a valid TELEGRAM_ADMIN_USER_ID on the existing function before retrying this release.'
  elif [[ $release_admin_id != *'status=[404]'* ]]; then
    fail 'Could not verify TELEGRAM_ADMIN_USER_ID on the existing function.'
  fi
fi

# Invocation IAM and credential values are managed manually on the function.
# Google label values cannot contain dots, so record v1.2.3 as v1-2-3.
gcloud functions deploy "$RELEASE_FUNCTION" \
  --quiet \
  --format='value(serviceConfig.uri)' \
  --project="$RELEASE_PROJECT" \
  --region="$RELEASE_REGION" \
  --gen2 \
  --runtime="$RELEASE_RUNTIME" \
  --entry-point="$RELEASE_ENTRY_POINT" \
  --source="$RELEASE_SOURCE" \
  --trigger-http \
  --service-account="$RELEASE_RUNTIME_SA" \
  --build-service-account="projects/$RELEASE_PROJECT/serviceAccounts/$RELEASE_FUNCTION_BUILD_SA" \
  --stage-bucket="$RELEASE_STAGE_BUCKET" \
  --docker-repository="projects/$RELEASE_PROJECT/locations/$RELEASE_REGION/repositories/$RELEASE_ARTIFACT_REPOSITORY" \
  --min-instances=0 \
  --max-instances="$RELEASE_MAX_INSTANCES" \
  "${release_env_args[@]}" \
  --update-labels="release=${RELEASE_TAG//./-},commit=$RELEASE_COMMIT" \
  --serve-all-traffic-latest-revision
