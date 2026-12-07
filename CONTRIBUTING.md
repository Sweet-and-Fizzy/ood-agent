# Contributing to ood-agent

Contributions are welcome, from a bug report to a change. The most useful right now are reports from sites that try the assistant: which model you used, what the [model probe](docs/models.md#checking-a-model-before-turning-it-on) and the [answers check](docs/models.md#checking-answers-with-your-model) said, and where answers went wrong. [Open an issue](https://github.com/Sweet-and-Fizzy/ood-agent/issues), and report security problems privately as [SECURITY.md](SECURITY.md#reporting-a-vulnerability) describes.

## Releasing

1. In a pull request, set the new version in `package.json` and `package-lock.json`, move the changes under `## [Unreleased]` in `CHANGELOG.md` to a `## [x.y.z] - YYYY-MM-DD` section, and change the version in the README's Maturity line and in the clone and checkout commands in `docs/installation.md`.
2. Once it is merged and CI has passed on `main`, run the Release workflow from the Actions tab with that version.

The workflow builds the app, writes `THIRD_PARTY_NOTICES` for the code the bundles contain, starts the result with no `node_modules` to check it, and tags a commit that adds those files. A tag is never moved: a bad release is fixed by a new version.

## Development

```sh
npm ci
npm run build          # build/server.cjs and the page into public/
npm test               # unit tests, with a fake model and a fake tool helper
npm run test:web       # the page in headless Chromium, with axe-core's accessibility checks
npx tsc --noEmit
npm run lint           # oxlint, ESLint's correctness rules; CI fails on any warning
```

A change to the page should leave every axe check in `npm run test:web` at zero violations, and a new screen or dialog gets an axe check of its own.

The integration tests run the agent against ood-api's real stdio helper. Point `OOD_AGENT_TEST_API` at an ood-api checkout with its gems installed and run `npm test`; without it they are skipped.

The XDMoD integration tests run xdmod-mcp's real server against a test XDMoD. Set `OOD_AGENT_TEST_XDMOD` to the `xdmod-mcp` command and `OOD_AGENT_TEST_XDMOD_CONFIG` to its site file; the server is started with `--insecure`, for a test XDMoD with a self-signed certificate. The connected tests also need `OOD_AGENT_TEST_XDMOD_TOKEN_COMMAND`, the path of a single executable, run with no arguments, that prints a fresh token for a test account that is not yours. The tests keep the token in memory and never print it. With `OOD_AGENT_TEST_API` set too, ood-api's real helper runs beside it.

The Keycloak integration test signs in to a real Keycloak as a browser would, through its login form and back to the app's callback, then checks that the token reaches the server, is renewed, and is revoked on disconnect. Set `OOD_AGENT_TEST_KEYCLOAK` to a realm's address, such as `http://127.0.0.1:18180/realms/hpc` for a throwaway `quay.io/keycloak/keycloak` container in `start-dev` mode. The realm needs a public client, `ood-agent` or the name in `OOD_AGENT_TEST_KEYCLOAK_CLIENT`, with PKCE method S256 and `OOD_AGENT_TEST_KEYCLOAK_REDIRECT` as its redirect URI, and a test user, `OOD_AGENT_TEST_KEYCLOAK_USER`, whose password is in the file `OOD_AGENT_TEST_KEYCLOAK_PASSWORD_FILE`.

To run the server locally:

```sh
OOD_AGENT_ENV=development OOD_AGENT_CONFIG=./config.yml PORT=3000 \
  PASSENGER_BASE_URI=/pun/sys/ood-agent node app.js
```

`OOD_AGENT_ENV=development` accepts a settings file that root does not own.
