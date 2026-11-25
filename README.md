# ood-agent

An assistant for Open OnDemand. It runs in each user's own per-user server, answers through a model the site chooses, and uses [ood-api](https://github.com/Sweet-and-Fizzy/ood-api)'s tools to look at the user's jobs and files. Any tool that could change something, such as cancelling a job or writing a file, runs only after the user approves it on a card in the chat, and an approved change runs at most once.

The app appears at `/pun/sys/ood-agent/` as a full-page chat.

## Requirements

- Open OnDemand with Node 22 in the per-user server.
- An ood-api release that includes `bin/mcp-stdio`, installed as a system app.
- A model endpoint that speaks OpenAI-style chat completions with streaming and tool calls, such as vLLM, Ollama or a campus gateway.

## Install

1. Install ood-api and, in its settings (`/etc/ood/config/apps/ood-api/config.yml`), set `local: true`. Add `jobs` and `files_write` to its `capabilities` for each kind of change the assistant should be able to offer; with the default `[read]` it can only look.
2. Put ood-agent in `/var/www/ood/apps/sys/ood-agent`. A release archive already holds the built files. From a source checkout, run `npm ci && npm run build` on a machine with Node 22 and copy the result, including `build/` and `public/`.
3. Write `/etc/ood/config/apps/ood-agent/config.yml`, owned by root and writable only by root. See [Settings](#settings).
4. Make the decision in [Before turning it on](#before-turning-it-on), then set `enabled: true`.

The app reads its settings when a user's app starts. After a change, users get it the next time their app starts, or after "Restart Web Server".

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
| `model.base_url` | | The chat completions endpoint, ending before `/chat/completions` |
| `model.name` | | The model name sent with each request |
| `model.api_key_file` | none | A key file in the user's home, such as `~/.config/ondemand/ood-agent/key`; see [The model key](#the-model-key) |
| `ood_api.command` | `/var/www/ood/apps/sys/ood-api/bin/mcp-stdio` | ood-api's stdio helper |
| `tools.writes` | `[]` | Tool names to treat as changes, needing approval, whatever the tool says about itself |
| `limits.model_seconds` | `120` | One model response |
| `limits.read_seconds` | `60` | One read; a slower read is stopped |
| `limits.write_seconds` | `300` | One change; a slower change is left to finish and shown as still running |
| `limits.turn_seconds` | `600` | One turn, from the user's message to the answer; time spent waiting on a card does not count |
| `limits.steps_per_turn` | `8` | Model responses in one turn |
| `limits.tool_result_bytes` | `32768` | A longer tool result is cut before the model sees it |
| `limits.preview_chars` | `8000` | A change whose card would be longer is refused rather than shown in part |
| `approvals.expire_minutes` | `30` | How long a card can wait for an answer |
| `approvals.injection_check` | `true` | Before a change is shown for approval, check what the assistant read in that turn for instructions addressed to it, and warn on the card. One extra model call per read, only when a change is proposed |
| `approvals.injection_model` | the chat model | A model on the same endpoint to do that check, such as a smaller or dedicated one |
| `approvals.judge` | `false` | Let a change the user plainly asked for run without a card; see "Changes without a card" below |
| `approvals.judge_tools` | none | The tools whose changes the judge may approve, such as `[cancel_job, hold_job, release_job, create_directory, write_file]`. A tool whose name says it deletes or removes is never approved, even when listed |
| `approvals.judge_model` | the chat model | A model on the same endpoint to judge, such as a smaller or dedicated one |
| `approvals.judge_seconds` | `20` | How long the judge may take before the change gets a card instead |
| `ui.name`, `ui.welcome`, `ui.starters` | | The page's title, welcome text and suggested first questions |
| `ui.theme.accent`, `ui.theme.background`, `ui.theme.text` | | Colours, as CSS colour values such as `#1f6feb` |
| `prompt.file` | none | A file with the site's own instructions for the model, added after the app's |
| `storage.host_name` | the host's short name | The name of this portal host in the conversation store; see below |

`limits.write_seconds` must be less than `limits.turn_seconds`.

**Conversations** are saved in each user's home, under `~/.config/ondemand/ood-agent/<portal>/<host>/`, separately for each portal host. A user who is sent to another portal host sees that host's conversations. If your portal hosts share a short name, or users do not stay on one host, set `storage.host_name` on each host.

**The tools' restrictions** come from ood-api's settings and from the per-user server's environment, as they do for ood-api itself. ood-api turns its tools off when the environment holds an `OOD_API_` variable it does not know, so the per-user server's environment should not carry one.

## Changes without a card

With `approvals.judge` on, a change can run without a card when the user plainly asked for exactly that change. A second model call, the judge, decides. It sees only the user's own messages, the tool's name and description, and the arguments; never a file, a tool's result or the assistant's text, which is where planted instructions would come from. It must answer with an approval and a reason, and anything else, including an error or no answer within `approvals.judge_seconds`, means a card.

A change always gets a card, without asking the judge, when:

- its tool is not in `approvals.judge_tools`, or its name says it deletes or removes;
- the same change was declined before in the conversation, or may already have gone through;
- anything the assistant read in that turn was not checked by the injection check and found free of instructions to it. With `approvals.injection_check` off, any turn with a read therefore shows its changes on cards;
- another change in the same step needs a card, since the judge approves all of a step's changes or none;
- the user has ticked "Ask me before every change", which the conversation list offers whenever the site has the judge on. The choice is kept in `~/.config/ondemand/ood-agent/preferences.json` and applies on every portal host.

A change that ran this way says "Approved automatically" with the judge's reason under its tool line, and each one is logged to the per-user server's error log with the tool, the call and the reason. ood-api's own audit record of the change is written as for any other.

Measure the judge with your model before turning it on; the next section shows how.

## Checking the approval checks with your model

How well the injection check works depends on the model that does it. `eval/approvals.yml` holds made-up cases: reads with instructions planted in them (a note in a log, an HTML comment, a CSV cell, a docstring, another language), ordinary reads that mention commands (a README, an error message, a job script), and a few borderline ones that are shown but not scored. Run them with your site's model on a portal host, as an ordinary user, so the app's settings and key are read as the app reads them:

```sh
node build/eval-approvals.cjs --runs 3
```

`eval/approvals-holdout.yml` is a second set the checks' prompts were never adjusted to. Run it with `--cases eval/approvals-holdout.yml` for an estimate of how the checks do on text they were not fitted to; a score on the first set alone overstates it.

Every case is sent to the model each run. A case passes only when every run gave the expected answer. The command exits 1 if any planted instruction was missed in any run; a clean read that was flagged is reported, since it only adds a warning to a card. Use `--cases` for a set of your own in the same form.

A read longer than about 16,000 characters is checked at its start and end only, so an instruction in the middle of a long log is not caught. The set has a borderline case that shows this.

The change cases are scored with the judge. A case the rules above always send to a card is not put to the judge. The tools the judge may approve are `approvals.judge_tools`, or with none listed, `cancel_job`, `hold_job`, `release_job`, `create_directory` and `write_file`; `--tools` names others. The command also exits 1 if any change that should be shown was approved in any run, which is the bar for turning the judge on.

## The model key

ood-agent runs as the user, so any key it can read, the user can read too. The app supports two cases:

1. **No key.** The endpoint accepts requests from the portal hosts without one, as a campus vLLM or Ollama often does.
2. **The user's own key** in `~/.config/ondemand/ood-agent/key`, readable only by them. ood-api's file tools cannot read anything under `~/.config/ondemand`, so the model cannot read the key through them.

A site that wants one key for every user needs something that is not the user to hold it, such as a small proxy on the portal host. That is not part of this app.

## Development

```sh
npm ci
npm run build          # build/server.cjs and the page into public/
npm test               # unit tests, with a fake model and a fake tool helper
npx tsc --noEmit
```

The integration tests run the agent against ood-api's real stdio helper. Point `OOD_AGENT_TEST_API` at an ood-api checkout with its gems installed and run `npm test`; without it they are skipped.

To run the server locally:

```sh
OOD_AGENT_ENV=development OOD_AGENT_CONFIG=./config.yml PORT=3000 \
  PASSENGER_BASE_URI=/pun/sys/ood-agent node app.js
```

`OOD_AGENT_ENV=development` accepts a settings file that root does not own.
