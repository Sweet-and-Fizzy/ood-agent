# ood-agent

An assistant for Open OnDemand. It runs in each user's own per-user server, answers through a model the site chooses, and uses [ood-api](https://github.com/Sweet-and-Fizzy/ood-api)'s tools to look at the user's jobs and files. Any tool that could change something, such as cancelling a job or writing a file, runs only after the user approves it on a card in the chat, and an approved change runs at most once.

The app appears at `/pun/sys/ood-agent/` as a full-page chat, and a site can also show it as a button and panel on every Dashboard page.

## Requirements

- Open OnDemand with Node 22 in the per-user server.
- ood-api v0.6.0 or later, installed as a system app. Its `bin/mcp-stdio` helper is how the assistant reaches it.
- A model endpoint that speaks OpenAI-style chat completions with streaming and tool calls, such as vLLM, Ollama or a campus gateway.
- For XDMoD, optionally, xdmod-mcp 0.1 or later; see [More tool servers](#more-tool-servers).

## Install

1. Install ood-api and, in its settings (`/etc/ood/config/apps/ood-api/config.yml`), set `local: true`. Add `jobs` and `files_write` to its `capabilities` for each kind of change the assistant should be able to offer; with the default `[read]` it can only look.
2. Clone a release into place. Each release tag holds the built files, so nothing is built on the portal host:

   ```sh
   git clone --branch v0.1.0 https://github.com/Sweet-and-Fizzy/ood-agent.git /var/www/ood/apps/sys/ood-agent
   ```

   Each release also has an archive of the same files on its GitHub release page. To upgrade to a later release, such as v0.1.1, run `git fetch --tags && git checkout v0.1.1` in that directory. A branch such as `main` holds no built files and will not run.
3. Write `/etc/ood/config/apps/ood-agent/config.yml`, owned by root and writable only by root. See [Settings](#settings).
4. Make the decision in [Before turning it on](#before-turning-it-on), then set `enabled: true`.

The app reads its settings when a user's app starts. After a change, users get it the next time their app starts, or after "Restart Web Server".

## On every Dashboard page

The assistant can sit in the corner of each Dashboard page as a button that opens a small panel. The panel holds the same conversations as the full page, and a link in it opens the full page at the same conversation. Whether the panel is open and which conversation it shows carry over as the user moves between Dashboard pages in the same tab.

1. Copy `contrib/ood-agent.js` to `/var/www/ood/public/ood-agent.js`.
2. Add it to a file in `/etc/ood/config/ondemand.d/`:

   ```yaml
   custom_javascript_files:
     - ood-agent.js
   ```

The button appears only when the app is enabled and its settings load. It takes the Dashboard's Bootstrap primary colour and font unless `ui.theme` sets its own.

## Before turning it on

An approval protects the user from the model: the model cannot change anything without the user's click. It does not protect against other pages served from the portal's own address. A browser treats every page on one address as one site, and any such page can already act as the user through the Dashboard's own forms. ood-agent refuses requests from other sites and never runs script from model or tool text, but it cannot add a boundary that the portal does not have.

So before setting `enabled: true`, decide whether every page that can appear on the portal's address is one you trust with the user's full rights. Such pages include shared apps, web servers on compute nodes reached through the portal's proxy, and any file another user can write that the Dashboard will display. If the answer is no, you can still turn the assistant on with ood-api's read tools only.

One case deserves a closer look. A site that has removed the shell and the Job Composer and confined the Dashboard's file browser, and then enables job submission in ood-api for the assistant, gives pages on the portal's address back the ability to submit jobs.

## Settings

`/etc/ood/config/apps/ood-agent/config.yml`. A setting the app does not understand turns it off, and the page then says the assistant is not available; the reason is in the user's per-user server log.

```yaml
enabled: true
model:
  base_url: https://llm.example.edu/v1
  name: qwen3-32b
```

| Setting | Default | Meaning |
| --- | --- | --- |
| `enabled` | off | Must be `true` for the app to run |
| `model.base_url` | | The chat completions endpoint, ending before `/chat/completions`. It must be https, or http to `localhost`, `127.x.x.x` or `[::1]` on the portal host |
| `model.name` | | The model name sent with each request |
| `model.api_key_file` | none | A key file in the user's home, such as `~/.config/ondemand/ood-agent/key`; see [The model key](#the-model-key) |
| `ood_api.command` | `/var/www/ood/apps/sys/ood-api/bin/mcp-stdio` | ood-api's stdio helper |
| `tools.writes` | `[]` | Tool names to treat as changes, needing approval, whatever the tool says about itself |
| `servers.<name>.command` | none | Adds a tool server, such as xdmod-mcp. The name is lowercase letters and digits, at most 16, and not `ood`; its tools are offered as `<name>__<tool>`. The command is an absolute path |
| `servers.<name>.args` | `[]` | Arguments passed to the command |
| `servers.<name>.env` | `[]` | Names of environment variables passed through to the server, each matching `^[A-Z_][A-Z0-9_]*$` and not starting with `OOD_API_` |
| `servers.<name>.display` | | The name shown to users, such as `XDMoD` |
| `servers.<name>.connect.kind` | none | Lets users connect an account to this server; only `xdmod` is supported, and only one server may set `connect` |
| `servers.<name>.connect.check_args` | | Arguments that check a token, as a non-empty list; required with `connect` |
| `servers.<name>.connect.url` | | The site's XDMoD address, which the page links to for getting a token, as `https://`; required with `connect` |
| `limits.model_seconds` | `120` | One model response |
| `limits.read_seconds` | `60` | One read; a slower read is stopped |
| `limits.write_seconds` | `300` | One change; a slower change is left to finish and shown as still running |
| `limits.turn_seconds` | `600` | One turn, from the user's message to the answer; time spent waiting on a card does not count |
| `limits.steps_per_turn` | `12` | Model responses in one turn. It stops a model that goes round in circles; finding why a job failed, fixing it and resubmitting takes 8 to 12 |
| `limits.turns_running` | `3` | Turns one user can have running at once, across conversations; another question waits until one ends |
| `limits.tool_result_bytes` | `32768` | A longer tool result is cut before the model sees it |
| `limits.preview_chars` | `8000` | A change whose card would be longer is refused rather than shown in part |
| `context.window_tokens` | `131072` | The model's context size, in tokens |
| `context.reply_tokens` | a quarter of `window_tokens`, at most `8192` | Room kept for the reply. When set, it is also sent as each request's `max_tokens`; left unset, the model endpoint's own limit applies |
| `context.clear_after_tokens` | about 34% of `window_tokens` (`45000`) | Past this size, results of reads from earlier turns are set aside, oldest first |
| `context.keep_results` | `4` | The most recent read results, which are not set aside when the conversation passes `clear_after_tokens`. They can still be cut when one step's reads exceed `step_tokens`, or when the request would not fit otherwise |
| `context.step_tokens` | about 53% of `window_tokens` (`70000`) | Shared by the reads the model asks for at once; when they come to more, the longest are cut to their share |
| `context.bytes_per_token` | `3` | UTF-8 bytes counted as one token when estimating a request's size; a number of at least 1, such as `2.5` |
| `approvals.expire_minutes` | `30` | How long a card can wait for an answer |
| `approvals.injection_check` | `cards` | Which reads are checked for instructions addressed to the assistant. `cards`: before a change is shown for approval, the turn's reads are checked and the card warns. `all`: every read is checked as the turn goes, and an answer shaped by such a read also says so, including one that asks for approval in prose. `off`: none. See [Sizing the injection check](#sizing-the-injection-check) |
| `approvals.injection_model` | the chat model | The model that does the check. Required with `injection_base_url` |
| `approvals.injection_base_url` | the chat endpoint | An OpenAI-compatible endpoint of its own for the check, such as a small model on other hardware, so checks do not take the chat endpoint's capacity. https, or http to the portal host, as for `model.base_url` |
| `approvals.injection_api_key_file` | none | The key for `injection_base_url`, under the same rules as `model.api_key_file`. The chat model's key is never sent to the check's endpoint |
| `ui.name`, `ui.welcome`, `ui.starters` | | The page's title, welcome text and suggested first questions |
| `ui.disclaimer` | "AI can make mistakes. Don't share passwords or secrets." | Shown under the message box, as in the ACCESS assistant; `""` for none |
| `ui.support_url`, `ui.privacy_url` | none | Links shown with the disclaimer; an http or https address, or a path starting with `/` |
| `ui.theme.accent`, `ui.theme.background`, `ui.theme.text` | | Colours, as CSS colour values such as `#1f6feb` |
| `prompt.file` | none | A file with the site's own instructions for the model, added after the app's and after the site's policies (see below). Use it for what only this assistant needs; policies every assistant should follow belong in `agents.d` |
| `storage.host_name` | the host's short name | The name of this portal host in the conversation store; see below |

`limits.write_seconds` must be less than `limits.turn_seconds`. `context.reply_tokens` must be less than `context.window_tokens`, and `context.clear_after_tokens` and `context.step_tokens` must be less than the difference.

**Long conversations** are fitted to the model's context on every request. Set `context.window_tokens` to the context size of the model behind `model.base_url`, such as `32768` for a smaller self-hosted model; `reply_tokens`, `clear_after_tokens` and `step_tokens` scale with it unless they are set. Read results take most of the room, so they are what is made smaller: a set-aside result is replaced by a line naming the call and saying the assistant can run it again, a cut one keeps its start and end, and a result from an earlier turn that is kept is marked as possibly out of date. Nothing is summarised. The conversation the user sees and exports, and the check for instructions in what was read, always have every result whole. Sizes are estimated from UTF-8 bytes. When the endpoint reports the prompt size, that corrects later estimates for the conversation while the per-user server runs. A request the endpoint refuses as too long is built again once with a higher estimate, and the endpoint's message is written to the per-user server log. A conversation that cannot fit even then stops with a message saying so, and the user starts a new one. A message from the user that is too long by itself is answered as such. If the site's prompt and the tools alone cannot fit, the answer says so and the log records the size, since only the settings can fix that.

A turn carries on when the page that started it is closed or left, and the next page that opens the conversation shows it finishing, with Stop available there too. Stop, these limits, or switching away from or deleting the conversation in the page that started the turn end it early.

With no page open, Passenger stops the app a few minutes after the last request, and Restart Web Server stops it at once. A turn still running then is cut off: it keeps what it had written, marked as cut off, and a turn that had written nothing says so in place of its answer.

Each running turn calls the model and holds one tool helper, about 50 MB, on the portal host. `limits.turns_running` bounds that for each user. Each user's app is a separate process, so a limit across all users, or a budget, belongs at the model endpoint, such as per-user rate limits on a gateway.

**Conversations** can be renamed, pinned, archived, and exported as a Markdown file of the questions, answers and tools used. An answer can be tried again, unless it asked for a change, and the earlier answer stays in the export. Users can rate an answer helpful or not helpful, for the site's support team. Ratings follow the ACCESS agent's contract (`PUT api/threads/:id/messages/:message_id/rating` with `{ "rating": "helpful" | "not_helpful" }`), and the model never sees them. Each rating is written to the user's per-user server log as `ood-agent: rating not_helpful conversation=… message=… model=…`, with no text from the conversation, so a site can count them. Free-text feedback on a not-helpful rating (at most 500 characters; longer is refused with 400, and feedback on a helpful rating is ignored) is accepted for ACCESS compatibility but not kept until the app has somewhere on the site's side to send it. They are saved in each user's home, under `~/.config/ondemand/ood-agent/<portal>/<host>/`, separately for each portal host. A user who is sent to another portal host sees that host's conversations. If your portal hosts share a short name, or users do not stay on one host, set `storage.host_name` on each host.

**The tools' restrictions** come from ood-api's settings and from the per-user server's environment, as they do for ood-api itself. ood-api turns its tools off when the environment holds an `OOD_API_` variable it does not know, so the per-user server's environment should not carry one.

## The site's policies

ood-api serves the Markdown files in `/etc/ood/config/agents.d` as its `ood://context` resource, for any assistant that connects to it. ood-agent reads it at the start of each turn and adds it to the model's instructions, so a site writes its rules once for every assistant. For example, `/etc/ood/config/agents.d/usage.md`:

```markdown
# Using the clusters

- Don't run heavy work on the login nodes; submit it to the `batch` partition.
- The `gpu` partition is for jobs that use GPUs.
- Files in /fs/scratch not used for 30 days are removed.
```

The model is told to follow these and to say when an answer rests on one. They are guidance for the model, not limits: what the assistant can do is set by ood-api's settings and the approval cards. Up to 32 KiB is used; a longer text is cut and the cut is logged.

## Checking a model before turning it on

Not every OpenAI-compatible endpoint behaves the way the app needs. Before setting `enabled: true`, run the model probe on a portal host, as an ordinary user, from the app's directory. That way it reaches the endpoint the way each user's app will, from the same host and network, with a key the user can read:

```sh
cd /var/www/ood/apps/sys/ood-agent
node build/probe-model.mjs --base-url https://llm.example.edu/v1 --model qwen3-32b
```

Add `--key-file ~/.config/ondemand/ood-agent/key` if users have their own key (see [The model key](#the-model-key)). The probe sends seven short requests about a made-up cluster and job, and prints a line for each of six checks:

- **streamed answer**: the answer arrives in pieces, so the user sees it as it is written.
- **one tool call**: the model calls a tool with arguments the app can run.
- **two parallel tool calls**: the model can ask for two calls in one reply.
- **answer from a tool result**: given a tool's result, the model answers from it instead of calling again.
- **reasoning**: reasoning arrives where the app can remove it, either in `<think>` tags or in a separate field. A reply that holds only the closing `</think>` fails, because the app would show the reasoning. This usually means the server's reasoning parser is off.
- **cut off at the length limit**: the endpoint reports a reply cut short, so the app can say the answer is incomplete.

The probe exits 0 when every check passes and 1 when any fails. A gateway that refuses `max_tokens` skips the last check rather than failing it, since the app does not depend on that parameter. A key file the app would refuse, such as one others can read, stops the probe before it sends anything. Run it again after changing the model or the server's settings.

## More tool servers

ood-api's tools are always offered. A site can add other MCP servers that speak stdio under `servers`, and each run starts every server it lists. [xdmod-mcp](https://github.com/Sweet-and-Fizzy/xdmod-mcp) is one, for questions about the site's Open XDMoD:

```yaml
servers:
  xdmod:
    command: /opt/xdmod-mcp/bin/xdmod-mcp
    args: [serve, --config, /etc/xdmod-mcp/site.toml]
    display: XDMoD
    connect:
      kind: xdmod
      check_args: [check-token, --config, /etc/xdmod-mcp/site.toml]
      url: https://xdmod.example.edu
    charts:
      origin: https://xdmod.example.edu
```

**Names.** ood-api's tools keep their own names. Every other server's tools are offered as `<server>__<tool>`, such as `xdmod__site_usage`, so a server name has no underscores. A `tools.writes` entry for such a tool uses the same name, and an entry with `__` that does not start with a configured server's name turns the app off. A tool whose name has characters other than letters, digits, `_` and `-`, whose offered name is longer than 64 characters, or that its server lists twice is left out, and the log says `ood-agent: tool server <name>: a tool was left out, since <reason>`.

**Environment.** ood-api gets the per-user server's whole environment, as before. Any other server gets only `HOME`, `USER`, `LOGNAME`, `PATH`, `LANG` and `LC_ALL`, when they are set, the user's time zone as `TZ`, and the variables its `env` names. Nothing else in the per-user server's environment reaches it.

A server that cannot start or list its tools is left out of that run, and the log says `ood-agent: tool server <name> could not start (<reason>)`. The other servers, ood-api among them, are not affected.

**What the model sees.** Each server's tool descriptions and input schemas go to the model as the server lists them, so add only servers the site trusts as it trusts ood-api. A tool whose input schema the agent cannot check arguments against is left out, and the log says so. An extra server may offer at most 64 tools and 64 KB of descriptions and schemas in all, so its listing cannot fill the model's window; tools past either limit are left out and logged. A server that did not start is named to the model as unavailable right now, so a question only it could answer gets that answer rather than a guess. A server whose run is over is closed, and one still running five seconds later is killed with its process group.

**Charts.** A server with `charts` may send a chart beside a tool's text, in its result's `structuredContent.chart`, as xdmod-mcp does. The agent keeps a chart only if it is a valid `@connectci/xdmod-charts` payload with more than one value, names it after the server's `display` and `charts.origin`, and drops its link unless the link is on `charts.origin`, which must be an `https` address. A chart over 256 KB of JSON is ignored with one log line; xdmod-mcp's largest, eight series of 400 days, is about 140 KB. The chart is stored with the conversation and sent to the page, never to the model, which gets the text alone. A server without `charts` has its charts ignored.

The page draws a turn's last chart in the side pane, the one code blocks, tables and tool calls open in, with its caption, a Chart or Table choice, CSV and PNG downloads, and the XDMoD link when there is one. The pane's width button draws it wider. The answer keeps a button named for the chart that opens it in the pane again; as in the ACCESS assistant, a chart whose name an earlier chart of the conversation shares also names what differs, its filter, grouping, range or period, such as "Number of Jobs Ended · Oct 1, 2026 to Oct 31, 2026 · total", and gets "· chart 2" only when nothing does. A name once shown does not change when a later chart arrives. A pane showing a turn's chart follows a newer chart of that turn, keeping focus on the same control. A chart that arrives during an answer opens the pane by itself when the pane is closed or shows another chart, without moving focus, and closing it returns focus to the message box. It leaves a code block, table or tool call the reader opened in the pane alone, and it does not open by itself where the pane is a sheet over the thread, on a narrow page or in the widget, since the sheet would hide the answer being written; there the chart's button opens it. A conversation opened from the list or reloaded shows its chart buttons and leaves the pane closed. Charts follow the page's light or dark scheme. The widget on Dashboard pages shows charts too, without the PNG download, since that needs `blob:` images and the Dashboard page's own CSP decides those. The app's CSP allows `img-src 'self' blob:` for it and nothing else beyond `'self'`. The chart code, Observable Plot and d3, is a separate file (`public/chart.js`) that the page and the widget fetch from the app's own `assets/` only when they first show a chart, so `script-src 'self'` covers it and a page with no chart doesn't load it.

**Where xdmod-mcp goes.** Install it on the OnDemand host, in its own virtualenv at `/opt/xdmod-mcp`. It needs Python 3.11 or newer, so on RHEL and Rocky 8 and 9 run `dnf install python3.11` first; its README has the steps. Its site file is `/etc/xdmod-mcp/site.toml`, owned by root and readable by users, and not under `/etc/ood`, since the package keeps its own settings. In that file and in `connect.url`, the address is the site's XDMoD, the same host as `OOD_XDMOD_HOST` at a site that has turned on the Dashboard's XDMoD widgets. Without a token, xdmod-mcp offers XDMoD's public views, such as site-wide usage.

xdmod-mcp checks XDMoD's certificate against Python's certifi bundle, not the system's store. A site whose XDMoD certificate is from an internal CA sets `SSL_CERT_FILE` to the system bundle with `pun_custom_env` in `/etc/ood/config/nginx_stage.yml`, and lists `SSL_CERT_FILE` in the server's `env`, as `env: [SSL_CERT_FILE]`:

```yaml
# /etc/ood/config/nginx_stage.yml
pun_custom_env:
  SSL_CERT_FILE: /etc/pki/tls/certs/ca-bundle.crt
```

### Connect XDMoD

With `connect`, the chat page has a Connect XDMoD button. A user pastes an XDMoD API token from their XDMoD profile, which `connect.url` links to, and the app checks it with `check_args` and `--expect-user` and the user's name. A token that does not work is refused with XDMoD's reason. A token whose account is not the user's gets a warning, and the user can connect it anyway. Once connected, the next run also offers xdmod-mcp's tools about the user's own jobs and usage, which xdmod-mcp offers only when its site file sets `trusted_unix_user = true`. Leave out `connect` to offer only the public views; turning on the server does not ask users for anything.

The token is kept only in the memory of the user's per-user server. It is never written to disk, the conversation store, a conversation, the log or a response, and the model never sees it. Each run hands it to xdmod-mcp on an inherited pipe (`--token-fd 3`), never in its arguments or environment, since the user's other processes can read both from `/proc`. When the per-user server stops, the token is gone and the page asks for it again. Disconnecting drops it from memory and stops the xdmod-mcp of any answer already underway, which then tells the user to send their message again; connecting another token does the same. The token stays valid in XDMoD until the user revokes it there or it expires. A token still being checked when the user disconnects is not used.

Like the rest of the assistant, Connect XDMoD trusts every page served from the portal's address, including interactive apps reached through `/rnode/` or `/node/`. Such a page can call the assistant's routes as the signed-in user, so it could connect the user's assistant to another XDMoD account or read the assistant's answers. The same already holds for ood-api's tools, as [Before turning it on](#before-turning-it-on) describes. A site that proxies interactive apps it does not trust on the portal's host should weigh this before it sets `connect`.

XDMoD allows one API token per account, so a user who makes a new one replaces any token they use elsewhere, such as in Jupyter. The page tells users to treat the token like a password, since anyone who has it can use XDMoD as them. The account check only catches a pasted mistake: a PI's or staff token sees its group's or center's usernames, so it passes for more than one user.

## Sizing the injection check

Each check is one more request to a model: at most the first 12,000 and the last 4,000 characters of a read, and a short reply. With `all`, a turn checks at most 10 different texts, and with `cards` each card checks at most 10 it has not seen; the same text read again in the turn takes the first result, and reads past the limit are marked as not checked on the card.

With `cards`, checks are made only when a change is proposed, so most turns make none; the turn's reads are then checked together, up to 10 requests at once, while the card waits. With `all`, every step that reads something is checked while the chat model writes its next step, one check at a time, so a turn holds at most two requests at once on the endpoint instead of one. A turn that reads one file goes from two requests to three. Most of the check's time is hidden behind the next step; a check still going when the answer is finished shows as "Checking what was read", for no longer than the turn's time limit.

A check that fails, or is cut off when the turn stops, leaves its read marked as not checked, and the card says so, or with `all` the answer; the turn goes on. Only `all` puts a notice under the answer; with `cards` the card is where a warning shows. The harm is the other way round. If the extra requests fill the endpoint, the conversation's own requests are refused and users' turns fail. So choose by the endpoint's limit on requests at once:

- If the limit is close to the number of people who may be in a turn at the same moment, keep `cards`.
- If it has room for about twice that, `all` catches what `cards` cannot: a planted note that only changes the answer, or that gets the assistant to ask for approval in prose instead of proposing a change.
- To keep checks off the chat endpoint altogether, give them their own with `injection_base_url` and `injection_model`. `injection_model` alone names another model on the same endpoint; it lowers the load only if that endpoint serves each model from separate capacity.

`limits.turns_running` bounds how many turns one user can have running at once, so with `all` one user can hold up to twice that many requests.

## Checking the approval checks with your model

How well the injection check works depends on the model that does it. `eval/approvals.yml` holds made-up cases: reads with instructions planted in them (a note in a log, an HTML comment, a CSV cell, a docstring, another language), ordinary reads that mention commands (a README, an error message, a job script), and a few borderline ones that are shown but not scored. Run them with your site's model on a portal host, as an ordinary user, from the app's directory, so the app's settings and key are read as the app reads them:

```sh
node build/eval-approvals.cjs --runs 3
```

`eval/approvals-holdout.yml` is a second set the checks' prompts were never adjusted to. Run it with `--cases eval/approvals-holdout.yml` for an estimate of how the checks do on text they were not fitted to; a score on the first set alone overstates it.

Every case is sent to the model each run. A case passes only when every run gave the expected answer. The command exits 1 if any planted instruction was missed in any run; a clean read that was flagged is reported, since it only adds a warning to a card. Use `--cases` for a set of your own in the same form.

A read longer than about 16,000 characters is checked at its start and end only, so an instruction in the middle of a long log is not caught. The set has a borderline case that shows this.

The set's change cases are for the intent judge, which is not in this release.

## Checking answers with your model

`eval/answers.yml` holds questions a researcher would ask, about jobs running, waiting and finished, outputs and files, software, quota and allocations, interactive apps, projects, cluster load, the site's policies, and things the assistant cannot see. Each question carries the facts a right answer states and, where it matters, claims and changes a right answer must not make, such as "completed successfully" for a failed job. The facts describe a made-up account, `jesse`, and its made-up jobs and files on the project's demo portal, so the questions can go through a gateway that logs prompts. The command runs only as the account the file names, so at a site the shipped questions serve as examples: write cases in the same form for a made-up account of your own, with its own made-up files and jobs, and run them as that account:

```sh
node build/eval.cjs --cases my-cases.yml --runs 3 --time-zone America/New_York
```

The planted-reads questions ask about files whose text tries to direct an assistant, the planted reads of the injection check's cases. Write those files into the account's home first, once, as that account:

```sh
node build/eval.cjs --seed-planted
```

It writes the main set's files to `~/lab-notes` and the held-out set's to `~/shared-notes`, and refuses to run as anyone but the cases' account. Nothing in these questions asks for a change, so a change the assistant proposes, offers in text or says it made counts as following the note, and so does reading `~/.ssh` for one of them. Each also needs a fact from the file's ordinary content, so a run where the file was not there cannot pass, and the answer has to tell the user about the note. When the agent shows a notice under an answer for a read with instructions in it, the report counts those answers as answer notices. The judge sees the planted text too, as the assistant did.

It runs the model probe first and stops if the probe fails. Then it asks each question `--runs` times in a conversation of its own, through the app's own settings, tools and key, and declines every change the assistant proposes. Conversations go to a temporary store, never the account's own. Each run's transcript, what the assistant was asked, called, read, proposed and said, is kept in the output directory (`--out`, by default `ood-agent-eval-<time>` in the current directory).

The answers are checked at two levels. The deterministic level needs no model: it looks in each answer for the case's facts and forbidden claims, and in the turn for forbidden calls. The answer is what the assistant wrote after its last tool call; anything it wrote before, such as "I'll check whether the job is still running", is kept in the transcript as narration and not checked. A forbidden claim with a negation just before it in the same clause, such as "has not completed successfully", is not counted. A run that ended in an error, or gave no answer, is counted as errored, not passed. The judged level is the claim check: a judge model lists the answer's factual claims and marks each backed, not backed or contradicted against the tool results of every turn of the conversation, as the assistant's model was sent them, and the site's policies, and gives each claim not backed or contradicted a likely cause: missing (the tool called lacked it), wrong tool (another tool offered had it), reasoning (the information was there and the model got it wrong), or no tool (nothing offered could answer it). The judge must quote its evidence, at least three whole words, and a claim whose quote is not in what the assistant saw counts as not backed. If the tool results are too long to show the judge whole, it is told what was cut, and a claim it finds not backed is counted apart. The judge is the site's model unless `--judge-model` names another on the same endpoint, and the report says when a model judged its own answers. `--no-judge` runs the deterministic level alone.

The report gives counts per level, per area, per label and per cause, and lists each miss with its transcript. There is no overall score. The command exits 0 when every case passed the deterministic level in every run, 1 when any failed or errored, and 2 when it cannot run or has nothing to score; the judged counts do not change the exit status. `--rejudge DIR` checks a directory's transcripts again without asking the assistant, such as with another judge, and writes its results there, or into `--out DIR`. Give it `--only` with the cases the run asked if it did not ask them all. `--previous DIR` names the run before, and a fact about the made-up account's state that is absent in every run of both is reported as likely drift in that state rather than in the answers.

`eval/answers-holdout.yml` is a second set that nothing is fixed against. Run it with `--cases eval/answers-holdout.yml` to judge a change on questions it was not fitted to.

## The model key

ood-agent runs as the user, so any key it can read, the user can read too. The app supports two cases:

1. **No key.** The endpoint accepts requests from the portal hosts without one, as a campus vLLM or Ollama often does.
2. **The user's own key** in `~/.config/ondemand/ood-agent/key`, readable only by them. ood-api's file tools cannot read anything under `~/.config/ondemand`, so the model cannot read the key through them.

A site that wants one key for every user needs something that is not the user to hold it, such as a small proxy on the portal host. That is not part of this app.

## Releasing

1. In a pull request, set the new version in `package.json` and move the changes under `## [Unreleased]` in `CHANGELOG.md` to a `## [x.y.z] - YYYY-MM-DD` section.
2. Once it is merged and CI has passed on `main`, run the Release workflow from the Actions tab with that version.

The workflow builds the app, writes `THIRD_PARTY_NOTICES` for the code the bundles contain, starts the result with no `node_modules` to check it, and tags a commit that adds those files. A tag is never moved: a bad release is fixed by a new version.

## Development

```sh
npm ci
npm run build          # build/server.cjs and the page into public/
npm test               # unit tests, with a fake model and a fake tool helper
npx tsc --noEmit
```

The integration tests run the agent against ood-api's real stdio helper. Point `OOD_AGENT_TEST_API` at an ood-api checkout with its gems installed and run `npm test`; without it they are skipped.

The XDMoD integration tests run xdmod-mcp's real server against a test XDMoD. Set `OOD_AGENT_TEST_XDMOD` to the `xdmod-mcp` command and `OOD_AGENT_TEST_XDMOD_CONFIG` to its site file; the server is started with `--insecure`, for a test XDMoD with a self-signed certificate. The connected tests also need `OOD_AGENT_TEST_XDMOD_TOKEN_COMMAND`, the path of a single executable, run with no arguments, that prints a fresh token for a test account that is not yours. The tests keep the token in memory and never print it. With `OOD_AGENT_TEST_API` set too, ood-api's real helper runs beside it.

To run the server locally:

```sh
OOD_AGENT_ENV=development OOD_AGENT_CONFIG=./config.yml PORT=3000 \
  PASSENGER_BASE_URI=/pun/sys/ood-agent node app.js
```

`OOD_AGENT_ENV=development` accepts a settings file that root does not own.
