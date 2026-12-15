#!/usr/bin/env bash
set -euo pipefail

cd app
npm ci --ignore-scripts
npm test
