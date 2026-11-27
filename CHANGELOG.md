# Changelog

All notable changes to ood-agent are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- A full-page chat at `/pun/sys/ood-agent/` that runs in each user's per-user server and answers through one OpenAI-compatible model endpoint the site configures.
- ood-api's tools through its stdio helper. A tool runs without asking only when its hint, its name and the site's `tools.writes` all say it is read-only; anything else is shown to the user on a card, and an approved change runs at most once, including across restarts.
- Conversations saved per user on each portal host, with list, open, delete and stop.
- Settings in `/etc/ood/config/apps/ood-agent/config.yml` that leave the app off unless `enabled: true` is set and everything in them is understood.
- A model probe, `node build/probe-model.mjs`, that checks an endpoint does what the app needs before the site relies on it: streaming, tool calls, answering from a tool result, reasoning the app can remove, and a reply cut off at its length limit. A release now holds it and the approval evaluation, so both run on the portal host.
