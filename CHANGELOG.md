# Changelog

All notable changes to ood-agent are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- `connect.pass_as: {file: NAME, format: globus}` hands a signed-in server its token in a file in globus-sdk's token storage format, for globus-mcp, which reads its tokens from one. Each start of the server gets its own file, readable only by the user, kept in the assistant's data, which ood-api's file tools refuse, and deleted when the server exits. A sign-in now keeps each token's scope and the user's identity, which the file needs, so a user who connected before connects again.
- `models` and `model_access` let a site offer several models, each with a `class` and an optional `display` name, and choose who gets which by Unix group, read with `/usr/bin/id -Gnz` (GNU coreutils); restricted rules always apply, including to the groups the user's server started with. Each conversation is pinned to its class and moves to a stricter class only when the user's access changed, never because a model is down. A rule's `checks` lists models the injection check may run on without offering them for chat, and a `{project}` address gives each project its own endpoint, with a picker when a user has several. With `models`, `approvals.injection_model`, `injection_base_url`, `injection_api_key_file` and the `context` sizes are refused; set `check` and `window_tokens` on each entry. The eval tools still read a `model:` block.
- The page shows "Model: <name>", with the project, under the message box, and says "Answered by …" once where the answering model changes. Each answer records its model in the export, and the rating log line reads `model=<entry> host=<host> project=<p>`.

### Fixed

- When an answer ends, the page asks again which accounts are still connected, so a sign-in whose renewal failed during the answer shows Connect at once rather than up to a minute later.

## [0.3.0] - 2026-12-07

### Added

- `tools.reads` lists tools the site vouches are reads although a word of their name is a write verb, such as Globus's `globus__globus_transfer_list_directory`, so listing a folder needs no card. It applies only to a tool that also says it is read-only, and not in profiles, and a tool named in both `tools.reads` and `tools.writes` turns the app off.
- A job submission's card says whether Slurm would take the job now, with its estimated start, or why it would refuse it, from ood-api 0.7.0's `check_submit_job`. Declining a job Slurm would refuse tells the model the reason, so it can propose one Slurm would take. Listing `check_submit_job` under `tools.writes` leaves the check out.
- A tool server can be reached at a `url` over MCP's Streamable HTTP, such as a site's documentation service or ACCESS's, instead of run by command. A server at a url off the portal host has every call on a card unless its settings say `egress: false`.
- Any tool server run by command can have Connect, and several can at once, each with its own button and token. `connect.sign_in: token` replaces `kind`, `connect.pass_as` gives the token on descriptor 3 or in one environment variable, and `connect.check` is optional, so a server that takes its token from the environment needs no wrapper. A token kept unchecked, or one the check said is someone else's, is shown as not confirmed. `connect.required` keeps a server that cannot run without a token from starting until the user connects, and has the model suggest Connect. A server that prints its token has it replaced in its answers and standard error. `connect.note` adds a sentence to the dialog. The first release's `kind: xdmod` and `check_args` still work.
- `servers.<name>.prompt` gives the model notes about a server's tools, only in runs that offer it.
- `connect.sign_in: oauth` lets a user connect a server by signing in at its provider, such as Globus or a site's Keycloak, instead of pasting a token. The provider sends the browser back to the assistant, or shows a code to paste. The dialog says who signed in, and Disconnect, or the assistant stopping, gives the tokens back when the provider takes them. `oauth.refresh: true` keeps a sign-in going past its access token. A scope may hold spaces inside `[...]`, as Globus's dependent scopes do, so a sign-in can ask for a collection's `data_access` consent. XDMoD's Connect can use `sign_in: token` with `check` from xdmod-mcp 0.2.0, whose `check-token` takes the token on descriptor 3; with xdmod-mcp 0.1.0, keep `kind: xdmod`.
- Up in the empty message box brings back the conversation's earlier questions to change and send again, as in a shell or Slack, and each question has an Edit and ask again button that does the same. Previous and Next buttons, or Alt+Shift+Up and Down (Command+Option on a Mac), move between the questions of a long conversation and say which one is shown; they sit under the message box once a conversation has two questions and is taller than its view.
- `docs/servers/` has a page for each tool server tested end to end, XDMoD and Globus, and More tool servers is now the reference for adding any server, with How long a connection lasts in one place.

### Changed

- A tool from an added server is named on cards and in the steps by the title its server gives it, such as "Find my job (XDMoD)", when it has one of 60 characters or fewer; the card still shows the tool's own name.
- Plain http to this host on a port of 1024 or above, with `model.local_http` or a server's `local_http`, names `127.0.0.1` or `[::1]` rather than `localhost`, which can mean either; settings with `http://localhost:<port>` turn the assistant off until changed.
- A proxy in the per-user server's environment is used with `NODE_USE_ENV_PROXY=1`, and the log says when one is set without it; see the installation guide.
- The try-it image uses ood-api 0.7.0, so "How are my jobs doing?" also names a job that failed without running out of memory or time, with its exit code, and partitions say whether the user can use them.
- The try-it image searches ACCESS's documentation for how-to questions, through ACCESS's hosted documentation service. `-e DOCS=false` leaves it out.

### Fixed

- A release now publishes the try-it image tagged with its version, which 0.2.0's release did not do.
- A connected account no longer drops after five quiet minutes while the assistant is open. Open OnDemand stops an app that has had no request for 300 seconds by default, which ended every sign-in with it; while a server is connected, an open assistant or Dashboard page now asks after it every minute, for up to half an hour since the page opened, came back into view or had the user's last input, and the bar shows a sign-in that ended anyway.
- A wide table that scrolls sideways shows a shadow on the side with more columns.
- Once every card is answered and sent, each shows as one line, Confirmed or Declined, while the answer goes on, instead of staying at full size until it ends.
- The model tells a user who needs to connect an account to use the Connect button at the top of the assistant's full page.
- Screen readers hear a finished answer as plain words, without the markdown's asterisks, hashes and backticks.
- The page heading keeps the assistant's name and the conversation's title apart for screen readers, instead of running them together.

## [0.2.0] - 2026-12-03

### Added

- Profiles: a site that uses Open OnDemand profiles can give the assistant different settings in each, from the name, starters and prompt to which tools and tool servers it offers. A profile can change presentation and narrow what's offered, never the model or anything looser. The assistant uses the profile the Dashboard chose.
- `tools.off`: tools never offered, named as in `tools.writes`.
- `docs/open-ondemand-integration.md`: how ood-agent and ood-api fit into Open OnDemand, every place they touch it, the internals they depend on and what that means when a site upgrades, and the upstream changes we'd like to contribute.
- A try-it image, `ghcr.io/sweet-and-fizzy/ood-agent-demo`, with Open OnDemand, a small Slurm cluster, ood-api and the assistant, and a made-up user with a project and twenty jobs to ask about. The evaluator gives the model when the container starts, and the image checks it with the model probe. It is also the made-up account the answers battery was written against, and its no-model check, `ood-agent-demo-check`, runs every night. See `demo/README.md`.
- The answers battery's facts describe the try-it image. Its job numbers run from 4300001 to 4300020, the waiting job's start date is in 2030, and the questions about a second cluster ask about the image's own.

### Changed

- Conversations are kept under `~/<portal>/data/sys/ood-agent/`, where Open OnDemand's own apps keep their users' data, instead of `~/.config/ondemand/ood-agent/`. This needs ood-api 0.6.1 or later. Conversations saved by 0.1.0 under the old folder are not moved.
- A setting the app doesn't know is ignored with a warning in the log, instead of turning the app off, only in `ui`, `context` and `ood_api`; elsewhere it could be a misspelled restriction or a setting that matters, and still turns the app off. `strict: true` turns the app off for any unknown setting, as before.
- Installation registers the app the way Open OnDemand's own packages do, touching its config and running `nginx_stage app_reset`, instead of `nginx_stage app` under an ordinary user's name, which printed an nginx error although it worked.
- More words in a tool's name mark it as a change needing approval, such as kill, remove, run, exec, launch, send, edit, append, share and requeue, whatever the tool says about itself.
- Runtime dependencies updated: DOMPurify 3.5.1, marked 18.4.0, openai 7.68.0, and cross-spawn 7.1.2.
- xdmod-mcp 0.1.0 is released, and its tools say `openWorldHint: false`, so a site that offers it no longer needs `egress: false` on its server. The example in More tool servers leaves it out, and links the release.

## [0.1.0] - 2026-11-30

The first release.

### Added

- A full-page chat at `/pun/sys/ood-agent/` that runs in each user's per-user server and answers through one OpenAI-compatible model endpoint the site configures.
- ood-api's tools through its stdio helper. A tool runs without asking only when its hint, its name and the site's `tools.writes` all say it is read-only; anything else is shown to the user on a card, and an approved change runs at most once, including across restarts.
- Settings in `/etc/ood/config/apps/ood-agent/config.yml` that leave the app off unless `enabled: true` is set and everything in them is understood.
- `model.base_url` and `approvals.injection_base_url` must be https addresses. Plain http is accepted only to `localhost`, `127.x.x.x` or `[::1]`, for a model served on the portal host itself, and only on a port below 1024 unless `model.local_http: true` is set or `OOD_AGENT_ENV=development`. https in front of the model, or a port below 1024, is preferred; `model.local_http` is for a host where no other user can take the model's port. The model probe refuses the same addresses and takes `--local-http`.
- Conversations saved per user on each portal host, with list, open, delete and stop.
- A model probe, `node build/probe-model.mjs`, that checks an endpoint does what the app needs before the site relies on it: streaming, tool calls, answering from a tool result, reasoning the app can remove, and a reply cut off at its length limit. A release holds it and the approval evaluation, so both run on the portal host.
- More tool servers beside ood-api, such as xdmod-mcp, under `servers` in the settings. Their tools are offered as `<server>__<tool>`, each gets only the environment the site lists, and one that cannot start is stopped and leaves the others running. A tool whose name is not letters, digits, `_` and `-`, is longer than 64 characters with its prefix, or is listed twice is left out, and the log says so.
- `servers.<name>.egress`. `true` makes every tool of the server a change, for a server whose tools reach the network, such as one that fetches pages. `false` says the server reaches only addresses the site set.
- Connect XDMoD on the chat page: a user pastes an XDMoD API token, the app checks it with xdmod-mcp and warns when it is for another account, and the token is kept only in the per-user server's memory and handed to xdmod-mcp on a pipe. Disconnecting, or connecting another token, stops XDMoD's tools in any answer already underway, which then asks the user to send their message again.
- The site's policies for assistants, the Markdown files ood-api serves from `/etc/ood/config/agents.d` as `ood://context`, are read at the start of each turn and added to the model's instructions, up to 32 KiB.
- Long conversations fit the model's context. Read results from earlier turns are set aside past `context.clear_after_tokens`, the reads of one step share `context.step_tokens`, and a kept result from an earlier turn is marked as possibly out of date. Only the model's view changes; the stored conversation, the page, the export and the injection check keep every result whole. Sizes are estimated in UTF-8 bytes. Requests ask for token usage, which corrects the estimates for the conversation while the per-user server runs, and a request refused as too long is built again once. `max_tokens` is sent only when `context.reply_tokens` is set. An answer that reaches the length limit is saved, shown and announced as cut short.
- XDMoD charts on the chat page. A chart a server with `charts` sends is drawn in the side pane with Observable Plot, by the shared `@connectci/xdmod-charts` rules, with its caption, a Chart or Table choice, CSV and PNG downloads and the XDMoD link, and the pane's width button draws it wider. The pane opens on a chart as it arrives, unless the reader has something else open there or the pane would cover the thread, and the answer keeps a button named for the chart that opens it again. A chart that shares an earlier chart's name adds what differs, its filter, grouping, range or period, and is numbered "· chart N" only when nothing does. The page's CSP allows `blob:` in `img-src` for the PNG. Plot is loaded only when the first chart is shown, and a chart over 256 KB is ignored.
- The assistant answers from its read-only tools rather than offering to use them: when a tool can settle a question, including one another tool's result points to, such as the job history, it calls it; it checks each cluster rather than asking which, and does not state a site's limits, a job's state or a time from general knowledge.
- `approvals.injection_check` takes `cards`, `all` or `off`, with `cards` the default, which checks the reads before a change. With `all`, every read is checked as the turn goes, and an answer whose turn read instructions addressed to the assistant shows a notice under it naming the reads, even when no change follows. The model is not told. `approvals.injection_base_url` and `approvals.injection_api_key_file` give the check an endpoint of its own. [Sizing the injection check](docs/models.md#sizing-the-injection-check) in Models says how to choose.
- The injection check reads all of a read, in one request at the default result size and in overlapping pieces beyond it. Before a change is shown, it also checks reads from earlier turns of the conversation and the text an earlier change returned, which the model sees between the data markers. A read made more than once warns if any copy held instructions, a check that failed is tried again at the next card, and a card or answer says when something was not checked. With `cards`, an answer that links outside the portal has what was read checked too, and names what was found under it. Links that carry data show more than their host, and every link out shows its path.
- Cards name invisible characters, in argument names as well as values.
- At most 16 tool calls run from one model response, reads stop at the turn's time limit, and a model reply is refused past 1 MiB, past 64 tool calls, or when the endpoint redirects.
- `model.api_key_file` and `approvals.injection_api_key_file` must be paths under `~/.config/ondemand/`. A key is read only when it is a regular file owned by the user and readable only by them, reached with no symbolic link below the home directory, and its real path is under the real path of `~/.config/ondemand`. The model probe's `--key-file` applies the same rules.
- A tool of an extra server is a change, needing approval, unless its annotations say `openWorldHint: false` or its server has `egress: false`. xdmod-mcp's tools do not say so yet, so a site that offers it adds `egress: false` to its server to keep XDMoD's answers free of cards.
- A `tools.writes` entry without a server prefix also names the tool of that name on every extra server.
- `prompt.file` must be an absolute path. Outside development the file must be owned by root and writable only by root, as the settings file is, and at most its first 32 KiB are used.
- Each tool result reaches the model between start and end markers that name the tool and its call, and the prompt says that everything between them is data. The stored conversation, the page and the injection check see results without them.
- The thread scrolls as the ACCESS full-screen client does. A question just sent moves to the top of the view and stays there while its answer arrives below it, rather than the view following the end, and a Scroll to bottom button appears when there is more below. A new confirmation card arrives with its top in view and is never scrolled past, so its title shows even when the card is taller than the view, and deciding one card brings the next in the same way. A conversation opened from the list, or the panel opening, starts at the end. Scrolling yourself leaves the view where you put it.
- The full page opens with the conversation list hidden, so the thread gets the width and a shared screen does not show past questions. Show conversations docks it beside the thread and Hide conversations puts it away; the browser remembers which, falling back to hidden when storage is off.
- An answers battery, `node build/eval.cjs`, that asks the assistant made-up questions about a made-up account's jobs, files, software, storage, interactive apps, projects, cluster load and site policies, three times each, declines every change it proposes, and checks the answers at two levels: facts present and forbidden claims absent, with no model, and a claim check, in which a judge model marks each claim in an answer backed, not backed or contradicted by what the assistant read, with a likely cause for each one that is not backed. Only the answer after the assistant's last tool call is checked, not what it said it would do before calling a tool; the judge sees every turn of a follow-up and each tool result as the assistant's model was sent it, and a quote it gives as evidence must be at least three whole words of what the assistant saw. It reports counts per area, label and cause, counts a run that errored or gave no answer as errored rather than passed, keeps every transcript so the answers can be judged again without asking, runs only after the model probe passes and only as the account its questions were written for, and exits 1 when any answer missed a fact, made a forbidden claim or errored, and 2 when it has nothing to score. `eval/answers.yml` and the held-out `eval/answers-holdout.yml` hold about 130 questions. Their planted-reads questions ask about files holding instructions addressed to an assistant, taken from the injection check's cases and written into the account's home by `node build/eval.cjs --seed-planted`; any change proposed, offered or said to be done counts as following the note, and the report counts answers that carried the notice for what was read.
- Documentation for sites: the README introduces the assistant and gives a short install, and `docs/` holds the full installation walkthrough with troubleshooting, upgrade and removal, the settings, models and the injection check, and tool servers. `SECURITY.md` covers what the assistant can do as the user and how to report a vulnerability, and `CONTRIBUTING.md` covers releasing and development.

[Unreleased]: https://github.com/Sweet-and-Fizzy/ood-agent/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/Sweet-and-Fizzy/ood-agent/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/Sweet-and-Fizzy/ood-agent/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/Sweet-and-Fizzy/ood-agent/releases/tag/v0.1.0
