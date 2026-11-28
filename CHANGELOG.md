# Changelog

All notable changes to ood-agent are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- The thread scrolls as the ACCESS full-screen client does. A question just sent moves to the top of the view and stays there while its answer arrives below it, rather than the view following the end, and a Scroll to bottom button appears when there is more below. A new confirmation card arrives with its top in view and is never scrolled past, so its title shows even when the card is taller than the view, and deciding one card brings the next in the same way. A conversation opened from the list, or the panel opening, still starts at the end. Scrolling yourself leaves the view where you put it.
- The full page opens with the conversation list hidden, so the thread gets the width and a shared screen does not show past questions. Show conversations docks it beside the thread and Hide conversations puts it away; the browser remembers which, falling back to hidden when storage is off. The panel on Dashboard pages is unchanged.

### Added

- XDMoD charts on the chat page. A chart a server with `charts` sends is drawn in the side pane with Observable Plot, by the shared `@connectci/xdmod-charts` rules, with its caption, a Chart or Table choice, CSV and PNG downloads and the XDMoD link, and the pane's width button draws it wider. The pane opens on a chart as it arrives, unless the reader has something else open there or the pane would cover the thread, and the answer keeps a button named for the chart that opens it again. A chart that shares an earlier chart's name adds what differs, its filter, grouping, range or period, and is numbered "· chart N" only when nothing does. The page's CSP adds `blob:` to `img-src` for the PNG. Plot is loaded only when the first chart is shown, and a chart over 256 KB is ignored.
- The site's policies for assistants, the Markdown files ood-api serves from `/etc/ood/config/agents.d` as `ood://context`, are read at the start of each turn and added to the model's instructions, up to 32 KiB.
- Long conversations fit the model's context. Read results from earlier turns are set aside past `context.clear_after_tokens`, the reads of one step share `context.step_tokens`, and a kept result from an earlier turn is marked as possibly out of date. Only the model's view changes; the stored conversation, the page, the export and the injection check keep every result whole. Sizes are estimated in UTF-8 bytes. Requests ask for token usage, which corrects the estimates for the conversation while the per-user server runs, and a request refused as too long is built again once. `max_tokens` is sent only when `context.reply_tokens` is set. An answer that reaches the length limit is saved, shown and announced as cut short.
- A full-page chat at `/pun/sys/ood-agent/` that runs in each user's per-user server and answers through one OpenAI-compatible model endpoint the site configures.
- ood-api's tools through its stdio helper. A tool runs without asking only when its hint, its name and the site's `tools.writes` all say it is read-only; anything else is shown to the user on a card, and an approved change runs at most once, including across restarts.
- Conversations saved per user on each portal host, with list, open, delete and stop.
- Settings in `/etc/ood/config/apps/ood-agent/config.yml` that leave the app off unless `enabled: true` is set and everything in them is understood.
- A model probe, `node build/probe-model.mjs`, that checks an endpoint does what the app needs before the site relies on it: streaming, tool calls, answering from a tool result, reasoning the app can remove, and a reply cut off at its length limit. A release now holds it and the approval evaluation, so both run on the portal host.
- More tool servers beside ood-api, such as xdmod-mcp, under `servers` in the settings. Their tools are offered as `<server>__<tool>`, each gets only the environment the site lists, and one that cannot start is stopped and leaves the others running. A tool whose name is not letters, digits, `_` and `-`, is longer than 64 characters with its prefix, or is listed twice is left out, and the log says so.
- Connect XDMoD on the chat page: a user pastes an XDMoD API token, the app checks it with xdmod-mcp and warns when it is for another account, and the token is kept only in the per-user server's memory and handed to xdmod-mcp on a pipe. Disconnecting, or connecting another token, stops XDMoD's tools in any answer already underway, which then asks the user to send their message again.

### Fixed

- The approval card's "Nothing changes until you confirm" line spans the card. It had taken the message box hint's style, which capped it at 55% of the width and right-aligned it.
- The Connect button's label sits centred in the button. It had taken the Connect dialog's label style, which made it a block with a top margin.
- The round button and other accent-coloured controls use white on a mid blue where white reaches 4.5:1, such as Bootstrap 3's #337ab7, where black had scored a hair higher.
- The Show conversations button has a visible "Conversations" label on wide screens.
