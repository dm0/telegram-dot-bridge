# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.11.0] - 2026-12-21

### Added

- License the repository under the MIT License.

### Changed

- Use English throughout the documentation, Telegram access menu, OAuth consent page, and setup script.
- Use `@bot_username test` for the opt-in guest diagnostics probe.
- Document deployment from an empty Google Cloud project through the first Telegram reply in a standalone guide linked from the README.
- Distinguish required Cloud Build trigger substitutions from optional overrides in the deployment guide.
- Leave runtime variables under operator control by default. Cloud Build can still merge a deployment-specific non-secret JSON file when explicitly configured.

## [0.10.0] - 2026-12-17

### Changed

- Choose new group members through Telegram’s picker. Display names and profile links when available, and confirm and apply access removal from the member list. Protect the owner from removal.

## [0.9.1] - 2026-12-16

### Fixed

- Authorize background sends for 30 days after a confirmed subscription or renewal. Explicit unsubscribe revokes the matching route immediately. Existing event delivery lifetimes are unchanged.

## [0.9.0] - 2026-12-16

### Added

- Advertise `send_subscribed_message` for idempotent background sends to an exact subscribed route. Reject delivery until the consumer can confirm the subscription is currently running.
- Describe the immediate Telegram reply reference in `get_message` and add an optional `has_reply_context` event hint without exposing quoted text in webhooks.

## [0.8.0] - 2026-12-16

### Added

- Send progress updates and a final Telegram reply using separate, idempotent `reply_id` keys on the same event.

### Changed

- Store bounded reply receipts inside each event, retain only eligible final text for thread history, and assign all new events a fixed Firestore TTL timestamp.

## [0.7.0] - 2026-12-16

### Added

- Discover recent unsubscribed Telegram routes through the owner-only `list_unsubscribed_routes` tool and the optional `/connect` label.

### Changed

- Configure the Telegram owner with `TELEGRAM_ADMIN_USER_ID` and use the same ID for the owner’s private chat. Replace both former Telegram allowlist variables during rollout.
- Check the administrator ID before updating an existing function so a release with a missing ID leaves the current revision serving traffic.

## [0.6.0] - 2026-12-16

### Added

- Open group access management from the owner's Telegram command menu with a chat-scoped setup script.
- Navigate group and member lists and confirm or cancel changes with expiring, one-time buttons. Enable `callback_query` on the existing webhook to use the inline menu.

## [0.5.0] - 2026-12-16

### Added

- Support exact subscriptions, separate recent context, and in-topic replies for confirmed topics in the owner's private Telegram chat.
- Support multiple closed Telegram groups on one webhook with independent user allowlists and checked chat routes.
- Manage groups and member access from the owner's Telegram chat with `/access`, using a native picker or exact IDs and an expiring confirmation.

### Changed

- Store the live group allowlist in Firestore. Register existing groups and users through `/access` after upgrading from environment-based configuration.

## [0.4.1] - 2026-12-16

### Added

- Log whether the Telegram webhook delivered an MCP event directly, created a Cloud Tasks retry, or found a previously used task name.

## [0.4.0] - 2026-12-16

### Changed

- Keep Telegram event discovery stable and allow subscriptions to any verified topic in the authorized family forum. Legacy `threadIds` settings are ignored and existing subscription keys are preserved.

## [0.3.0] - 2026-12-16

### Added

- Support one opt-in private family group alongside the owner's private chat, with independent subscriptions for selected topics and topic-scoped context. Regular group replies use the original message and topic.
- Discard guest updates until their chat identity can be verified independently of the regular chat ID.
- Add an opt-in, owner-only webhook probe that compares update metadata and sends a fixed, deduplicated confirmation without forwarding or storing the probe messages.

## [0.2.0] - 2026-12-16

### Changed

- Send MCP events directly from the Telegram webhook on the first attempt. Queue retryable failures in Cloud Tasks with the same event ID.

## [0.1.6] - 2026-12-16

### Added

- Log MCP discovery and subscription outcomes by method, distinguishing callback destination rejection from verification failure. Rejected destinations contribute only their parsed hostname when available.

### Changed

- Expire OAuth grants after 30 days of inactivity. Authenticated MCP requests and successful token refreshes extend the inactivity deadline.

## [0.1.5] - 2026-12-16

### Added

- Log categorized Google OAuth callback failures without including authorization codes, tokens, user identifiers, or upstream error messages.
- Style the OAuth consent page with a locally served Pico CSS stylesheet.

### Fixed

- Fix browser submission of the OAuth consent form and its redirect to the registered callback while retaining origin and CSRF validation.

## [0.1.4] - 2026-12-16

### Changed

- Default to the Cloud Run project, region and deterministic URL, and use the documented names for the Cloud Tasks queue and task caller. Explicit runtime settings override these defaults.

### Removed

- Remove application-level Cloud KMS encryption and the KMS runtime dependency. Firestore records written by the old encrypted format are incompatible with this version.

## [0.1.3] - 2026-12-16

### Fixed

- Allow OAuth discovery and sign-in before the MCP Events callback allowlist is configured. An empty allowlist rejects all callback destinations.

## [0.1.2] - 2026-12-16

### Fixed

- Use the Cloud CLI's bundled Python to validate runtime settings when the build image has no `python3` on `PATH`.

## [0.1.1] - 2026-12-16

### Changed

- Set the custom public URL from the committed runtime configuration and allow
  Cloud Build to merge only the settings present in that file.

### Fixed

- Serve the liveness check at `/health` to avoid reserved Cloud Run paths.
- Log the name of a missing or invalid runtime variable without exposing its value.
- Add Cloud Resource Manager and Service Usage APIs to project setup before
  project inspection, and document retrying a failed release build after enabling
  a disabled API without changing its published tag.

## [0.1.0] - 2026-12-16

Initial prototype release. Live Google sign-in and the complete Telegram-to-Dot
flow still require deployment configuration and acceptance testing.

### Added

- HTTPS Telegram webhook restricted to one private chat and user, with webhook
  secret verification and persistent update deduplication.
- Authenticated MCP tools and MCP Events subscriptions, signed callback
  verification, expiration, refresh, unsubscribe, and signing-key rotation.
- Cloud Tasks delivery retries and Firestore subscription, event, and reply
  state that survives function instance restarts.
- Idempotent `send_reply` and conservative handling of unconfirmed Telegram
  delivery to prevent automatic duplicate replies.
- Identity Platform Google sign-in and a consent screen for a single authorized
  UID, with PKCE S256, opaque access tokens, and rotating refresh-token families.
- Cloud KMS encryption of subscription secrets and OAuth session credentials.
- Cloud Build deployment to a second-generation HTTP function on `vX.Y.Z` tags.
- Bootstrap deployment without a runtime JSON file, allowing the function URL
  to be obtained before OAuth and Telegram configuration is complete.
- Manually managed runtime credentials preserved across code deployments.
- GCP setup documentation and HTTP, release-pipeline, and Firestore Emulator tests.

### Security

- Deployment output is restricted to the function URL to avoid printing manually
  configured runtime credentials in Cloud Build logs.

[Unreleased]: https://github.com/dm0/telegram-dot-bridge/compare/v0.11.0...HEAD
[0.11.0]: https://github.com/dm0/telegram-dot-bridge/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/dm0/telegram-dot-bridge/compare/v0.9.1...v0.10.0
[0.9.1]: https://github.com/dm0/telegram-dot-bridge/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/dm0/telegram-dot-bridge/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/dm0/telegram-dot-bridge/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/dm0/telegram-dot-bridge/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/dm0/telegram-dot-bridge/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/dm0/telegram-dot-bridge/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/dm0/telegram-dot-bridge/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/dm0/telegram-dot-bridge/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/dm0/telegram-dot-bridge/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/dm0/telegram-dot-bridge/compare/v0.1.6...v0.2.0
[0.1.6]: https://github.com/dm0/telegram-dot-bridge/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/dm0/telegram-dot-bridge/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/dm0/telegram-dot-bridge/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/dm0/telegram-dot-bridge/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/dm0/telegram-dot-bridge/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/dm0/telegram-dot-bridge/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/dm0/telegram-dot-bridge/releases/tag/v0.1.0
