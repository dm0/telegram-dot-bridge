"""Exercise the committed Cloud Build entry points; never contact GCP."""

import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest

import yaml


ROOT = Path(__file__).resolve().parents[1]


class ReleasePipelineTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.workspace = Path(self.temp.name)
        shutil.copytree(ROOT / "ci", self.workspace / "ci")
        (self.workspace / "app").mkdir()
        (self.workspace / "app/.gcloudignore").write_text(".env\n*.key\n")
        (self.workspace / "deploy").mkdir()
        self.runtime_settings = {
            'GCP_PROJECT_ID': 'test-bridge-123',
            'PUBLIC_URL': 'https://bridge.example',
            'TELEGRAM_ADMIN_USER_ID': '123',
            'ALLOWED_IDENTITY_UID': 'owner', 'IDENTITY_PLATFORM_PROJECT_ID': 'test-bridge-123',
            'CALLBACK_ALLOWED_HOSTS': 'callback.example', 'TASKS_LOCATION': 'europe-west1',
            'TASKS_QUEUE': 'bridge-delivery',
            'TASK_CALLER_SERVICE_ACCOUNT': 'bridge-task-caller@test-bridge-123.iam.gserviceaccount.com',
        }
        self.runtime_file = self.workspace / 'deploy/runtime.env.json'
        self.runtime_file.write_text(json.dumps(self.runtime_settings))
        self.config = yaml.safe_load((ROOT / "cloudbuild.yaml").read_text())
        self.values = {
            **self.config["substitutions"],
            "TAG_NAME": "v1.2.3",
            "COMMIT_SHA": "a" * 40,
            "PROJECT_ID": "test-bridge-123",
            "_REGION": "europe-west1",
            "_RUNTIME": "nodejs24",
            "_ENTRY_POINT": "bridge",
            "_RUNTIME_SERVICE_ACCOUNT": "bridge-runtime@test-bridge-123.iam.gserviceaccount.com",
            "_FUNCTION_BUILD_SERVICE_ACCOUNT": "bridge-build@test-bridge-123.iam.gserviceaccount.com",
            "_STAGE_BUCKET": "test-bridge-123-source",
            "_RUNTIME_ENV_FILE": "deploy/runtime.env.json",
        }
        self.record = self.workspace / "gcloud-calls.jsonl"
        self.flags_record = self.workspace / 'gcloud-flags.json'
        tools_dir = self.workspace / "tools"
        tools_dir.mkdir()
        fake_gcloud = tools_dir / "gcloud"
        fake_gcloud.write_text(
            "#!/usr/bin/env python3\n"
            "import json, os, sys\n"
            "from pathlib import Path\n"
            "for arg in sys.argv[1:]:\n"
            "    if arg.startswith('--flags-file='):\n"
            "        flags = json.loads(Path(arg.split('=', 1)[1]).read_text())\n"
            "        Path(os.environ['TEST_FLAGS_RECORD']).write_text(json.dumps(flags))\n"
            "with open(os.environ['TEST_GCLOUD_RECORD'], 'a') as f:\n"
            "    f.write(json.dumps(sys.argv[1:]) + '\\n')\n"
            "if sys.argv[1:3] == ['functions', 'describe']:\n"
            "    print(os.environ.get('TEST_DESCRIBE_OUTPUT', '123'))\n"
            "    sys.exit(int(os.environ.get('TEST_DESCRIBE_EXIT', '0')))\n"
            "sys.exit(int(os.environ.get('TEST_GCLOUD_EXIT', '0')))\n"
        )
        fake_gcloud.chmod(0o755)
        self.process_env = {
            **os.environ,
            "PATH": str(tools_dir) + os.pathsep + os.environ["PATH"],
            "TEST_GCLOUD_RECORD": str(self.record),
            "TEST_FLAGS_RECORD": str(self.flags_record),
        }

    def substitute(self, value):
        return re.sub(
            r"\$\{([A-Z_][A-Z_0-9]*)\}|\$([A-Z_][A-Z_0-9]*)",
            lambda match: self.values[match[1] or match[2]],
            value,
        )

    def run_pipeline(self, *, failing_verification=False):
        if not failing_verification:
            # Fixture for an implemented app's successful test/build script.
            (self.workspace / "ci/verify-app.sh").write_text("exit 0\n")
        else:
            (self.workspace / "ci/verify-app.sh").write_text("exit 8\n")
        completed = []
        for step in self.config["steps"]:
            self.assertTrue(set(step.get("waitFor", [])) <= set(completed))
            env = dict(self.process_env)
            for entry in step.get("env", []):
                key, value = entry.split("=", 1)
                env[key] = self.substitute(value)
            result = subprocess.run(
                [step["entrypoint"], *step["args"]],
                cwd=self.workspace,
                env=env,
                capture_output=True,
                text=True,
                timeout=10,
            )
            if result.returncode:
                return step["id"], result
            completed.append(step["id"])
        return "complete", result

    def assert_blocked(self, expected_step):
        step, result = self.run_pipeline()
        self.assertEqual(step, expected_step, result.stderr)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.record.exists(), "Deployment must not be attempted")

    def test_release_deploys_tagged_source_with_explicit_identities(self):
        step, result = self.run_pipeline()
        self.assertEqual(step, "complete", result.stderr)
        calls = [json.loads(line) for line in self.record.read_text().splitlines()]
        self.assertEqual(len(calls), 1)
        args = calls[0]
        for argument in [
            "--project=test-bridge-123", "--region=europe-west1", "--source=app",
            "--gen2", "--trigger-http", "--min-instances=0", "--max-instances=2",
            "--runtime=nodejs24", "--entry-point=bridge",
            "--format=value(serviceConfig.uri)",
            "--service-account=bridge-runtime@test-bridge-123.iam.gserviceaccount.com",
            "--build-service-account=projects/test-bridge-123/serviceAccounts/bridge-build@test-bridge-123.iam.gserviceaccount.com",
            "--stage-bucket=test-bridge-123-source",
            "--docker-repository=projects/test-bridge-123/locations/europe-west1/repositories/telegram-dot-bridge",
            "--update-labels=release=v1-2-3,commit=" + "a" * 40,
        ]:
            self.assertIn(argument, args)
        self.assertEqual(sum(arg.startswith('--flags-file=') for arg in args), 1)
        self.assertEqual(json.loads(self.flags_record.read_text()), {'--update-env-vars': self.runtime_settings})
        forbidden = ('--env-vars-file', '--set-env-vars', '--clear-env-vars', '--remove-env-vars', '--set-secrets', '--update-secrets', '--clear-secrets', '--remove-secrets')
        self.assertFalse(any(arg.startswith(forbidden) or 'unauthenticated' in arg for arg in args))

    def test_rejects_non_release_tags_and_shell_input(self):
        for tag in ["", "main", "1.2.3", "v1.2", "v1.2.3-rc1", "v1.2.3+build", "v01.2.3", "v1.2.3\n", 'v1.2.3; touch injected']:
            with self.subTest(tag=tag):
                self.values["TAG_NAME"] = tag
                self.assert_blocked("validate-release")
        self.assertFalse((self.workspace / "injected").exists())

    def test_accepts_zero_and_multi_digit_versions(self):
        for tag in ["v0.0.0", "v0.1.0", "v10.22.333"]:
            with self.subTest(tag=tag):
                self.values["TAG_NAME"] = tag
                step, result = self.run_pipeline()
                self.assertEqual(step, "complete", result.stderr)

    def test_requires_full_commit(self):
        self.values["COMMIT_SHA"] = "abcdef0"
        self.assert_blocked("validate-release")

    def test_requires_each_deployment_parameter(self):
        required = ["PROJECT_ID", "_REGION", "_RUNTIME", "_ENTRY_POINT", "_RUNTIME_SERVICE_ACCOUNT", "_FUNCTION_BUILD_SERVICE_ACCOUNT", "_STAGE_BUCKET", "_ARTIFACT_REPOSITORY"]
        for key in required:
            with self.subTest(key=key):
                original = self.values[key]
                self.values[key] = ""
                self.assert_blocked("validate-release")
                self.values[key] = original

    def test_requires_local_source_and_ignore_rules(self):
        (self.workspace / "app/.gcloudignore").unlink()
        self.assert_blocked("validate-release")
        (self.workspace / "app").rmdir()
        self.assert_blocked("validate-release")

    def test_rejects_source_outside_workspace(self):
        for source in ["..", "../app", "/tmp/app", "gs://other-bucket/source.zip", "."]:
            with self.subTest(source=source):
                self.values["_SOURCE_DIR"] = source
                self.assert_blocked("validate-release")

    def test_rejects_default_or_shared_identities(self):
        for identity in ["default", "account@other-project.iam.gserviceaccount.com", self.values["_FUNCTION_BUILD_SERVICE_ACCOUNT"]]:
            with self.subTest(identity=identity):
                self.values["_RUNTIME_SERVICE_ACCOUNT"] = identity
                self.assert_blocked("validate-release")

    def test_application_test_failure_prevents_deployment(self):
        step, result = self.run_pipeline(failing_verification=True)
        self.assertEqual(step, "verify-application")
        self.assertEqual(result.returncode, 8)
        self.assertFalse(self.record.exists())

    def test_rejects_inline_credentials_and_wrong_project(self):
        for credential in ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_WEBHOOK_SECRET', 'IDENTITY_PLATFORM_API_KEY']:
            self.runtime_file.write_text(json.dumps({**self.runtime_settings, credential: 'must-never-be-committed'}))
            self.assert_blocked('validate-release')
        self.runtime_settings['GCP_PROJECT_ID'] = 'other-project'
        self.runtime_file.write_text(json.dumps(self.runtime_settings))
        self.assert_blocked('validate-release')

    def test_deployment_failure_propagates(self):
        self.process_env["TEST_GCLOUD_EXIT"] = "7"
        step, result = self.run_pipeline()
        self.assertEqual(step, "deploy-function")
        self.assertEqual(result.returncode, 7)

    def test_identity_platform_settings_require_origin_and_no_inline_credentials(self):
        invalid = [
            {'PUBLIC_URL': 'https://region-project.cloudfunctions.net/function'},
            {'IDENTITY_PLATFORM_API_KEY': 'must-never-be-committed'},
            {'OAUTH_ISSUER': 'https://old-provider.example'},
            {'ALLOWED_IDENTITY_UID': ''},
            {'MCP_OAUTH_CLIENTS': '[{"id":"public","name":"Public","redirectUris":["https://client.example/callback"],"secret":"inline"}]'},
        ]
        for change in invalid:
            with self.subTest(settings=list(change)):
                self.runtime_file.write_text(json.dumps({**self.runtime_settings, **change}))
                self.assert_blocked('validate-release')

    def test_deploy_merge_preserves_manual_runtime_credentials(self):
        existing = {
            'TELEGRAM_BOT_TOKEN': 'test-operator-bot-token',
            'TELEGRAM_WEBHOOK_SECRET': 'test-operator-webhook-secret',
            'IDENTITY_PLATFORM_API_KEY': 'test-operator-identity-key',
            'OPERATOR_SETTING': 'keep-this',
        }
        step, result = self.run_pipeline()
        self.assertEqual(step, 'complete', result.stderr)
        flags = json.loads(self.flags_record.read_text())
        self.assertEqual(set(flags), {'--update-env-vars'})
        update = flags['--update-env-vars']
        self.assertFalse(set(update) & set(existing))
        merged = {**existing, **update}  # gcloud's documented --update-env-vars contract
        for key, value in existing.items():
            self.assertEqual(merged[key], value)
            self.assertNotIn(value, self.flags_record.read_text())
            self.assertNotIn(value, result.stdout + result.stderr)
        self.assertFalse(any('SECRET_VERSION' in key for key in self.config['substitutions']))

    def test_json_config_with_commas_quotes_and_shell_syntax_is_preserved(self):
        clients = json.dumps([{'id': 'public', 'name': 'Client, "quoted"; $(touch injected)', 'redirectUris': ['https://client.example/callback']}])
        self.runtime_settings['MCP_OAUTH_CLIENTS'] = clients
        self.runtime_file.write_text(json.dumps(self.runtime_settings))
        step, result = self.run_pipeline()
        self.assertEqual(step, 'complete', result.stderr)
        flags = json.loads(self.flags_record.read_text())
        self.assertEqual(flags['--update-env-vars']['MCP_OAUTH_CLIENTS'], clients)
        self.assertFalse((self.workspace / 'injected').exists())

    def test_bootstrap_deploy_needs_no_runtime_file_or_credentials(self):
        self.values['_RUNTIME_ENV_FILE'] = self.config['substitutions']['_RUNTIME_ENV_FILE']
        self.runtime_file.unlink()
        self.process_env.update(TEST_DESCRIBE_OUTPUT='ResponseError: status=[404]', TEST_DESCRIBE_EXIT='1')
        step, result = self.run_pipeline()
        self.assertEqual(step, 'complete', result.stderr)
        calls = [json.loads(line) for line in self.record.read_text().splitlines()]
        self.assertEqual([call[:2] for call in calls], [['functions', 'describe'], ['functions', 'deploy']])
        args = calls[1]
        self.assertFalse(any(arg.startswith(('--flags-file', '--env-vars', '--set-env', '--clear-env', '--update-env', '--remove-env')) or 'secrets' in arg for arg in args))
        self.assertFalse(self.flags_record.exists())

    def test_default_release_preserves_existing_runtime_settings(self):
        self.values['_RUNTIME_ENV_FILE'] = self.config['substitutions']['_RUNTIME_ENV_FILE']
        self.runtime_file.unlink()
        step, result = self.run_pipeline()
        self.assertEqual(step, 'complete', result.stderr)
        self.assertFalse(self.flags_record.exists())
        calls = [json.loads(line) for line in self.record.read_text().splitlines()]
        self.assertEqual([call[:2] for call in calls], [['functions', 'describe'], ['functions', 'deploy']])
        self.assertFalse(any('env-vars' in arg or arg.startswith('--flags-file') for arg in calls[1]))

    def test_existing_bridge_requires_admin_id_before_deploy(self):
        for output, exit_code, message in [
            ('', '0', 'Set a valid TELEGRAM_ADMIN_USER_ID'),
            ('4503599627370496', '0', 'Set a valid TELEGRAM_ADMIN_USER_ID'),
            ('permission denied: credential-marker', '1', 'Could not verify TELEGRAM_ADMIN_USER_ID'),
        ]:
            with self.subTest(output=output):
                self.record.unlink(missing_ok=True)
                self.runtime_settings.pop('TELEGRAM_ADMIN_USER_ID', None)
                self.runtime_file.write_text(json.dumps(self.runtime_settings))
                self.process_env.update(TEST_DESCRIBE_OUTPUT=output, TEST_DESCRIBE_EXIT=exit_code)
                step, result = self.run_pipeline()
                self.assertEqual(step, 'deploy-function')
                self.assertIn(message, result.stderr)
                self.assertNotIn('credential-marker', result.stdout + result.stderr)
                calls = [json.loads(line) for line in self.record.read_text().splitlines()]
                self.assertEqual([call[:2] for call in calls], [['functions', 'describe']])
                self.assertIn('--format=value(serviceConfig.environmentVariables.TELEGRAM_ADMIN_USER_ID)', calls[0])

    def test_explicit_missing_runtime_file_fails_instead_of_silent_bootstrap(self):
        self.runtime_file.unlink()
        self.assert_blocked('validate-release')


if __name__ == "__main__":
    unittest.main()
