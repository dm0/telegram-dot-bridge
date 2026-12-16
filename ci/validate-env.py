"""Validate non-secret runtime settings before any deployment is attempted."""
import json
from pathlib import Path
import re
import sys
from urllib.parse import urlparse

ALLOWED = {
    'GCP_PROJECT_ID', 'PUBLIC_URL', 'ALLOWED_TELEGRAM_USER_ID', 'ALLOWED_TELEGRAM_CHAT_ID',
    'ALLOWED_IDENTITY_UID', 'IDENTITY_PLATFORM_PROJECT_ID', 'CALLBACK_ALLOWED_HOSTS',
    'TASKS_LOCATION', 'TASKS_QUEUE', 'TASK_CALLER_SERVICE_ACCOUNT', 'SUBSCRIPTION_KMS_KEY',
    'FIRESTORE_DATABASE', 'STATE_COLLECTION', 'MCP_ALLOWED_ORIGINS', 'MCP_OAUTH_CLIENTS',
}


def validate(value, project, region):
    if not isinstance(value, dict) or not value or value.keys() - ALLOWED:
        raise ValueError('Runtime config has no settings or unsupported setting names')
    if any(not isinstance(item, str) or not item or '<' in item or '>' in item for item in value.values()):
        raise ValueError('Runtime config contains empty values or placeholders')
    if value.get('GCP_PROJECT_ID', project) != project or value.get('TASKS_LOCATION', region) != region:
        raise ValueError('Runtime project and task location must match deployment')
    if 'PUBLIC_URL' in value:
        url = urlparse(value['PUBLIC_URL'])
        if url.scheme != 'https' or not url.hostname or url.username or url.password or url.query or url.fragment:
            raise ValueError('Runtime requires valid HTTPS URLs')
        if url.path not in ('', '/'):
            raise ValueError('OAuth issuer must be an origin without a path')
    if 'IDENTITY_PLATFORM_PROJECT_ID' in value and not re.fullmatch(r'[a-z][a-z0-9-]{4,28}[a-z0-9]', value['IDENTITY_PLATFORM_PROJECT_ID']):
        raise ValueError('Invalid Identity Platform project ID')
    if len(value.get('ALLOWED_IDENTITY_UID', '')) > 128:
        raise ValueError('Invalid Identity Platform UID')
    if 'MCP_OAUTH_CLIENTS' in value:
        clients = json.loads(value['MCP_OAUTH_CLIENTS'])
        if not isinstance(clients, list) or len(clients) > 10:
            raise ValueError('Invalid public client registrations')
        ids = set()
        for client in clients:
            if not isinstance(client, dict) or set(client) != {'id', 'name', 'redirectUris'} or not isinstance(client['id'], str) or not re.fullmatch(r'[\w.-]{1,128}', client['id']) or client['id'] in ids or not isinstance(client['name'], str) or not client['name'].strip() or len(client['name']) > 120 or not isinstance(client['redirectUris'], list) or not client['redirectUris']:
                raise ValueError('Invalid public client registration')
            ids.add(client['id'])
            for uri in client['redirectUris']:
                if not isinstance(uri, str):
                    raise ValueError('Invalid redirect URI')
                target = urlparse(uri)
                if target.scheme != 'https' or not target.hostname or target.username or target.password or '#' in uri:
                    raise ValueError('Invalid redirect URI')
    for key in ['ALLOWED_TELEGRAM_USER_ID', 'ALLOWED_TELEGRAM_CHAT_ID']:
        if key in value and not re.fullmatch(r'[1-9][0-9]*', value[key]):
            raise ValueError('Telegram IDs must be positive decimal strings')
    if 'TASK_CALLER_SERVICE_ACCOUNT' in value and not value['TASK_CALLER_SERVICE_ACCOUNT'].endswith('@' + project + '.iam.gserviceaccount.com'):
        raise ValueError('Task caller must be in the deployment project')
    if 'SUBSCRIPTION_KMS_KEY' in value and not value['SUBSCRIPTION_KMS_KEY'].startswith('projects/' + project + '/locations/' + region + '/keyRings/'):
        raise ValueError('KMS key must be in the deployment project and region')
    callback_hosts = value.get('CALLBACK_ALLOWED_HOSTS')
    for host in callback_hosts.split(',') if callback_hosts is not None else ():
        if not re.fullmatch(r'[a-z0-9.-]+', host.strip()) or '.' not in host or '*' in host:
            raise ValueError('Callback allowlist must contain exact hostnames')


if __name__ == '__main__':
    try:
        settings = json.loads(Path(sys.argv[1]).read_text())
        validate(settings, sys.argv[2], sys.argv[3])
        if len(sys.argv) == 5:
            Path(sys.argv[4]).write_text(json.dumps({'--update-env-vars': settings}))
    except (ValueError, KeyError, IndexError, OSError):
        # Never echo runtime values or parsed input in CI logs.
        sys.exit('Invalid runtime settings; see deploy/runtime.env.example.json and README.md')
