# Settings

The assistant's settings are in `/etc/ood/config/apps/ood-agent/config.yml`, owned by root and writable only by root. A setting with a value the app can't use turns it off, and the page then says the assistant is not available; the reason is in the user's per-user server log. A setting the app doesn't know is ignored and logged as `ood-agent: settings: ignored unknown setting <name>`, except at the top level and in `model`, `models`, `model_access`, `tools`, `servers`, `limits`, `approvals`, `prompt` and `storage`, where a misspelled key could drop a restriction or a setting that matters, so it turns the app off. With `strict: true`, any unknown setting turns the app off. Users get a change the next time their per-user server starts, or after "Restart Web Server".

```yaml
enabled: true
model:
  base_url: https://llm.example.edu/v1
  name: qwen3-32b
```

| Setting | Default | Meaning |
| --- | --- | --- |
| `enabled` | off | Must be `true` for the app to run |
| `strict` | `false` | `true` turns the app off for any setting it doesn't know, instead of logging and ignoring those in `ui`, `context` and `ood_api` |
| `model.base_url` | | The chat completions endpoint, ending before `/chat/completions`. It must be https, or http to `localhost`, `127.x.x.x` or `[::1]` on the portal host on a port below 1024, or on any port with `model.local_http` |
| `model.local_http` | `false` | `true` allows http to `localhost`, `127.x.x.x` or `[::1]` on any port, such as vLLM's 8000 or Ollama's 11434, for `model.base_url` and `approvals.injection_base_url`. https in front of the model, or a port below 1024, is preferred; set this only on a host where no other user can take that port. On such a port the address names `127.0.0.1` or `[::1]`, not `localhost`. It is refused when neither address is http to this host |
| `model.name` | | The model name sent with each request |
| `model.api_key_file` | none | A key file under `~/.config/ondemand/`, such as `~/.config/ondemand/ood-agent/key`. Any other path turns the app off; see [The model key](models.md#the-model-key) |
| `models`, `model_access` | none | Several models and who may use which, in place of `model`; see [Several models](#several-models) |
| `ood_api.command` | `/var/www/ood/apps/sys/ood-api/bin/mcp-stdio` | ood-api's stdio helper |
| `tools.writes` | `[]` | Tool names to treat as changes, needing approval, whatever the tool says about itself. `<server>__<tool>` names one server's tool; a name without a prefix names ood-api's tool of that name and the tool of that name on every other server. Listing ood-api's `check_submit_job` here, or in `tools.off`, leaves out the Slurm check on job cards |
| `tools.off` | `[]` | Tool names never offered, named as in `tools.writes`. `suggest_connect`, the tool that suggests connecting an account, turns off with `[suggest_connect]`, which matches that exact name only. A change the user approved earlier is refused if its tool is off by the time it would run |
| `tools.reads` | `[]` | Full offered names, `<server>__<tool>` for another server's tool, of tools the site vouches are reads although a word of their name is a write verb, such as Globus's `globus__globus_transfer_list_directory`. Honoured only for a tool whose annotations say it is read-only. Not allowed in a profile. See [Read-only tools named with a write verb](tool-servers.md#read-only-tools-named-with-a-write-verb) for how it combines with `tools.writes` and `egress` |
| `profiles` | none | Settings for each Open OnDemand profile; see [Profiles](#profiles) |
| `servers.<name>.command` | none | Adds a tool server, such as xdmod-mcp. The name starts with a lowercase letter, is lowercase letters and digits, at most 16, and is not `ood`; its tools are offered as `<name>__<tool>`. The command is an absolute path. A server has a `command` or a `url`, not both |
| `servers.<name>.url` | none | Adds a tool server reached over MCP's Streamable HTTP instead of run by command, such as a documentation service. An `https://` address, or http to this host on a port below 1024, or on any port with `local_http: true` or with `OOD_AGENT_ENV=development`, for testing only. It is used as written, and redirects are not followed. It takes no `args` or `env`, and `connect` only as `sign_in: oauth` with an `https://` url. See [Servers at a url](tool-servers.md#servers-at-a-url) |
| `servers.<name>.local_http` | `false` | With `url`, allows plain http to this host on any port, for a service the site runs on the portal host. Any user of the host could listen on such a port while the service is down, so it trusts them all. The address names `127.0.0.1` or `[::1]`, not `localhost` |
| `servers.<name>.args` | `[]` | Arguments passed to the command |
| `servers.<name>.env` | `[]` | Names of environment variables passed through to the server, each matching `^[A-Z_][A-Z0-9_]*$` and not starting with `OOD_API_` |
| `servers.<name>.display` | | The name shown to users, such as `XDMoD`; required |
| `servers.<name>.egress` | unset | Whether the server's tools reach the network beyond addresses the site set. `true` makes every tool of the server a change, needing approval; use it for a server that fetches pages, searches the web or calls addresses a tool is given. `false` says the server reaches only addresses the site set, such as its XDMoD, so a tool's `openWorldHint` does not make it a change. Unset, a tool is a change unless its annotations say `openWorldHint: false`; a tool on a server at a url off this host is a change whatever it says. See [Tools that reach the network](tool-servers.md#tools-that-reach-the-network) |
| `servers.<name>.charts.origin` | none | The site's XDMoD address, as `https://`. Charts from a server without it are ignored; see [Charts](tool-servers.md#charts) |
| `servers.<name>.prompt` | none | Notes for the model about this server's tools, such as when to use them, given only in turns that offer the server. At most 8 KB, and 16 KB for all servers together; see [Notes for the model](tool-servers.md#notes-for-the-model) |
| `servers.<name>.instructions` | `true` | Whether the instructions the server sends when it connects, describing how to use its tools, are given to the model, for a server run by command or at a url. They are given only in turns that offer the server's tools, framed as the server's description rather than the site's or the user's, before the server's `prompt`, and with the user's token taken out. Instructions over 8 KB are left out whole, and the log says `ood-agent: <name> instructions left out: more than 8192 bytes`. They change nothing about which tools need approval. Set `false` to leave them out |
| `servers.<name>.connect.sign_in` | none | Lets users connect an account to this server: `token`, a token the user pastes, or `oauth`, a sign-in at the service's provider. Any number of servers may set `connect`. A server at a url takes only `oauth`, and sets no `pass_as`, `check` or `oauth.token` |
| `servers.<name>.connect.url` | | Where a user gets a token, such as the profile page of the site's XDMoD, which the page links to, as `https://`; required with `sign_in: token` |
| `servers.<name>.connect.oauth` | | With `sign_in: oauth`, the provider and client, below. See [Sign in with a provider](tool-servers.md#sign-in-with-a-provider) |
| `servers.<name>.connect.oauth.authorize_url`, `token_url` | | The provider's authorization and token endpoints, as `https://` |
| `servers.<name>.connect.oauth.revoke_url` | none | The provider's revocation endpoint. When set, Disconnect gives the tokens back, and so does the assistant's process when it stops, as `shared_session` allows; see [Sign in with a provider](tool-servers.md#sign-in-with-a-provider) |
| `servers.<name>.connect.oauth.shared_session` | `false` | `true` for a provider that ties all of a user's sign-ins to this client to one session, as Keycloak does. Then only Disconnect revokes refresh tokens, since revoking one would end the user's sign-ins on other portal hosts too; elsewhere only access tokens go back |
| `servers.<name>.connect.oauth.client_id` | | The app's client ID at the provider, registered as a public client that uses PKCE, with no secret |
| `servers.<name>.connect.oauth.scopes` | | The scopes to ask for, as a list of at least one. A scope holds no spaces except inside `[...]`, where Globus lists dependent scopes, such as a collection's `data_access`, separated by spaces |
| `servers.<name>.connect.oauth.callback` | `portal` | `portal`, where the provider sends the browser back to the assistant, or `paste`, where the provider shows a code the user pastes into the dialog |
| `servers.<name>.connect.oauth.redirect_uri` | | The address registered with the provider, as `https://`, or `http://localhost` for a portal on the user's own machine. With `portal` it is the app's own `…/api/connect/<name>/callback` under the portal's address; with `paste`, the provider's page that shows the code |
| `servers.<name>.connect.oauth.token` | the main token | For a provider that gives one token per service, as Globus does, the resource server whose token the server gets. The others are not kept, and are given back at once when `revoke_url` is set |
| `servers.<name>.connect.oauth.issuer` | none | The provider's issuer, for one that sends `iss` as Keycloak does; a sign-in that comes back naming another, or with the portal callback naming none, is refused |
| `servers.<name>.connect.oauth.resource` | the server's `url` for a server at a url; none for a command | The protected resource the token is for, sent with the sign-in and every renewal. For a server at a url, `false` sends none, or an `https://` address with the same origin as its `url`. For a command server, an `https://` address; unset sends none |
| `servers.<name>.connect.oauth.refresh` | `false` | `true` keeps the refresh token, asked for with `access_type=offline`, so a sign-in outlasts its access token. `scopes` may list `offline_access`, for a provider that wants it, only with `refresh: true` |
| `servers.<name>.connect.pass_as` | `fd` | How the server gets the token: `fd`, on descriptor 3 with `--token-fd 3` added to its arguments, or `{env: NAME}`, in that one environment variable, which can't be one the server always gets, one its `env` passes through, one starting `OOD_API_`, or one that tells a program what code, certificates or proxy to use, or, for a sign-in, `{file: NAME, format: globus}`, in a file whose path is in that variable, which needs `oauth.token` and the `openid` scope. See [Connect](tool-servers.md#connect) and [Token files](tool-servers.md#token-files) |
| `servers.<name>.connect.check` | none | With `sign_in: token`, arguments that run the server's command to check a token, which gets it as the server will, with `--token-fd 3` added for `fd`. Unset, a token is kept unchecked and the page says so |
| `servers.<name>.connect.expect_user` | `true` | With `sign_in: token`, whether the check is given `--expect-user` and the user's name |
| `servers.<name>.connect.required` | `false` | `true` for a server that cannot run without a token: it is not started until the user connects, and the model tells a user who asks something only it could answer to connect it. A server at a url with `connect` is never started without a token, and `required` does not apply to it; `connect.suggest: false` makes the model point the user to the full page's Settings pane instead of suggesting Connect |
| `servers.<name>.connect.suggest` | `true` | `false` keeps the assistant from suggesting that the user connect this server, with `suggest_connect`. Its row in the Settings pane, and the button under an answer that used a broken connection, stay. See [Where users connect](tool-servers.md#where-users-connect) |
| `servers.<name>.connect.description` | none | Up to 200 characters on what the server is for, such as `the user's IT help tickets`, given to the model so it knows when to suggest connecting it |
| `servers.<name>.connect.note` | none | A sentence the Connect dialog shows, such as a limit on tokens per account |
| `servers.<name>.connect.kind`, `check_args` | | The first release's names. `kind: token` or `kind: xdmod` means `sign_in: token`, and needs `check_args`, a check that reads the token on standard input. `kind: xdmod` also shows XDMoD's one-token note unless `note` is set, even to an empty one |
| `limits.model_seconds` | `120` | One model response |
| `limits.read_seconds` | `60` | One read; a slower read is stopped |
| `limits.write_seconds` | `300` | One change; a slower change is left to finish and shown as still running |
| `limits.turn_seconds` | `600` | One turn, from the user's message to the answer; time spent waiting on a card does not count |
| `limits.steps_per_turn` | `12` | Model responses in one turn. It stops a model that goes round in circles; finding why a job failed, fixing it and resubmitting takes 8 to 12. At the limit the model gets one more response, with no tools, to answer from what it has read; if that fails, is cut off, calls a tool, writes a tool call as text or gives no whole answer, the turn ends with a note that it reached its step limit. The battery's transcripts mark a turn that reached it with `stepLimit` |
| `limits.turns_running` | `3` | Turns one user can have running at once, across conversations; a question past that is refused, and the user is asked to send it again when one ends |
| `limits.tool_result_bytes` | `32768` | A longer tool result is cut to this size, in what the model sees and in the stored conversation, the page, the export and the injection check |
| `limits.preview_chars` | `8000` | A change whose card would be longer is refused rather than shown in part |
| `context.window_tokens` | `131072` | The model's context size, in tokens. Not with `models`; set `window_tokens` on each entry |
| `context.reply_tokens` | a quarter of `window_tokens`, at most `8192` | Room kept for the reply. Not with `models`. When set, it is also sent as each request's `max_tokens`; left unset, the model endpoint's own limit applies |
| `context.clear_after_tokens` | about 34% of `window_tokens` (`45000`) | Past this size, results of reads from earlier turns are set aside, oldest first. Not with `models` |
| `context.keep_results` | `4` | The most recent read results, which are not set aside when the conversation passes `clear_after_tokens`. They can still be cut when one step's reads exceed `step_tokens`, or when the request would not fit otherwise |
| `context.step_tokens` | about 53% of `window_tokens` (`70000`) | Shared by the reads the model asks for at once; when they come to more, the longest are cut to their share. Not with `models` |
| `context.bytes_per_token` | `3` | UTF-8 bytes counted as one token when estimating a request's size; a number of at least 1, such as `2.5` |
| `approvals.expire_minutes` | `30` | How long a card can wait for an answer |
| `approvals.injection_check` | `cards` | Which reads are checked for instructions addressed to the assistant. `cards`: before a change is shown for approval, what was read in the conversation is checked and the card warns, and an answer that links outside the portal is checked too. `all`: every read is checked as the turn goes, and an answer shaped by such a read also says so, including one that asks for approval in prose. The model is told about a flagged read before its next step. `off`: none. See [Sizing the injection check](models.md#sizing-the-injection-check) |
| `approvals.injection_wait_seconds` | `10` | With `all`, the most seconds each step after a read waits for that read's check, so the model can be told about a flagged read before it goes on. A number from 0 to 60. When a check is slower than the wait, the step goes ahead and the model is told in a later request, and the answer still warns on the page. `0` does not wait; a note still goes in for a check that has already finished. Not used with `cards` |
| `approvals.injection_model` | the chat model | The model that does the check. Required with `injection_base_url`. Not with `models`; use each entry's `check` |
| `approvals.injection_base_url` | the chat endpoint | An OpenAI-compatible endpoint of its own for the check, such as a small model on other hardware, so checks do not take the chat endpoint's capacity. https, or http to the portal host under the same rules as `model.base_url`, including `model.local_http`. Not with `models` |
| `approvals.injection_api_key_file` | none | The key for `injection_base_url`, under the same rules as `model.api_key_file`. The chat model's key is never sent to the check's endpoint. Not with `models` |
| `ui.name`, `ui.welcome`, `ui.starters` | "Assistant", "Ask about your jobs and files.", none | The page's title, welcome text and suggested first questions |
| `ui.disclaimer` | "AI can make mistakes. Don't share passwords or secrets." | Shown under the message box; `""` for none |
| `ui.support_url`, `ui.privacy_url` | none | Links shown with the disclaimer; an http or https address, or a path starting with `/` |
| `ui.theme.accent`, `ui.theme.background`, `ui.theme.text` | | Colours, as CSS colour values such as `#1f6feb` |
| `prompt.file` | none | The absolute path of a file with the site's own instructions for the model, readable by every user, added after the app's and after the site's policies (see below). Like this file, it must be owned by root and writable only by root, and at most its first 32 KiB are used; a file that breaks these rules is left out and the log says why. Use it for what only this assistant needs; policies every assistant should follow belong in `agents.d` |
| `storage.host_name` | the host's short name | The name of this portal host in the conversation store; see below |

`limits.write_seconds` must be less than `limits.turn_seconds`. `context.reply_tokens` must be less than `context.window_tokens`, and `context.clear_after_tokens` and `context.step_tokens` must be less than the difference.

## Several models

A site with one model uses `model:`. A site that wants different models for different people, or a stricter model for sensitive work, uses `models:` and `model_access:` instead. A file with both `model:` and `models:` turns the app off, and so does `model_access:` without `models:`. A settings file with only `model:` works as it always has.

```yaml
models:
  general:
    base_url: https://llm.example.edu/v1
    name: qwen-122b
    display: Qwen 122B
    class: general
    window_tokens: 131072
    api_key_file: ~/.config/ondemand/ood-agent/key
    check: general-check
  general-check:
    base_url: https://llm2.example.edu/v1
    name: qwen-8b
    class: general
    window_tokens: 32768
  secure:
    base_url: https://secure-llm.example.edu/v1
    name: qwen-122b
    class: restricted
    window_tokens: 131072
    check: secure
  osc-project:
    base_url: "https://{project}.ai-beta.osc.edu/api"
    name: qwen35-122b-fp8
    class: general
    window_tokens: 40960
    project_groups: "PZS[0-9]+"
model_access:
  restricted:
    - groups: [hipaa-*, cui-*]
      use: [secure]
  rules:
    - groups: [staff]
      use: [osc-project, general]
      checks: [general-check]
    - use: [general]
      checks: [general-check]
  none: "No model is set up for your account. Contact research-computing@example.edu."
```

Each entry under `models` is named with a lowercase letter followed by lowercase letters, digits and `-`, at most 32 characters. An entry takes `base_url`, `name`, `class`, `window_tokens`, `api_key_file`, `local_http`, `check`, `project_groups` and `display`. `display`, at most 60 characters, is the name shown to users in the "Model:" label under the message box and in the "Answered by" line; the entry's own name under `models`, such as `general`, is used when it is unset. Display names are shown to the users who may use that model, and in the conversations it answered, so they should not reveal anything sensitive. `base_url`, `name`, `class` and `window_tokens` are required. `base_url`, `name`, `api_key_file` and `local_http` mean what they do under `model`, and each entry has its own key file, which is read only for that entry and sent only to its own address. `window_tokens` is the entry's context size. The settings that follow from it, `reply_tokens`, `clear_after_tokens` and `step_tokens`, are worked out for each entry as in [Long conversations](#long-conversations). `context.keep_results` and `context.bytes_per_token` stay global and apply to every entry.

`class` is `general` or `restricted`, restricted being the stricter. A conversation moves to a stricter class only when the user's access changed, never to a less strict one. `check` names the entry that runs the injection check for this one, itself unless set, and it must be of the same class or a stricter one, and every rule that lists this entry must list its check too, in `use` or in `checks`. These settings turn the app off with `models`, since each entry has its own: `approvals.injection_model`, `approvals.injection_base_url`, `approvals.injection_api_key_file`, `context.window_tokens`, `context.reply_tokens`, `context.clear_after_tokens` and `context.step_tokens`.

`model_access` says who may use which entry. A user's groups are matched against `groups`, each name or pattern with `*` standing for any run of characters, and the whole group name must match. A group name holds only letters, digits, `.`, `_`, `@`, `-`, spaces and `*`. `restricted` rules apply whatever their order, and a user matching any of them gets only restricted entries, so every entry they name must be `class: restricted` and each needs `groups`. A user who matches several restricted rules gets only the entries every one of them lists, and none if they share none; `checks` is narrowed the same way. `rules` are for users matching no restricted rule, and the first that matches gives the list; a rule without `groups`, which should be last, matches everyone. A list is in order of preference, and a later entry is used only when an earlier one is unavailable, within the conversation's class. Restricted rules also match the groups the app started with, without regard to case. A rule may also have `checks`, a list of entries the injection check may run on for its users without being offered for chat, so a model that only checks other models need not be one a user can be sent to; `checks` follows the same rules as `use`, and in a restricted rule must be `class: restricted`. An ordinary rule may name a restricted entry, so a general user can be given a stricter model. `none` is shown to a user left with nothing.

An entry whose `base_url` holds `{project}` is for sites that bill or limit by project, such as OSC. `{project}` is the only template, may appear once, and must be the whole first label of the host of an https address, as in `https://{project}.ai-beta.osc.edu/api`. The entry then needs `project_groups`, a regular expression that a group name must match in full to count as a project, and `{project}` is filled from the user's matching group, lowercased. The lowercased name must then be lowercase letters, digits and `-`, at most 63, or that group is not offered as a project. `project_groups` is allowed only with `{project}`. A `{project}` entry is checked only by a `{project}` entry, and a plain entry only by a plain one.

| Setting | Default | Meaning |
| --- | --- | --- |
| `models.<id>.base_url`, `name` | | Required. As under `model`; `base_url` may hold `{project}` |
| `models.<id>.class` | | Required. `general` or `restricted` |
| `models.<id>.window_tokens` | | Required. The entry's context size, in tokens |
| `models.<id>.api_key_file`, `local_http` | none, `false` | As under `model`, for this entry only |
| `models.<id>.check` | the entry itself | The entry that runs the injection check for this one |
| `models.<id>.project_groups` | | Required with `{project}`, and only allowed with it. A regular expression a group name must match in full |
| `models.<id>.display` | the entry's name | The name users see, at most 60 characters |
| `model_access.restricted` | none | Rules for sensitive groups, each with `groups`, `use` and optional `checks` |
| `model_access.rules` | none | Rules for everyone else, in order, each with optional `groups`, `use` and optional `checks` |
| `model_access.none` | "No model is set up for your account." | Shown to a user left with nothing |

`models` and `model_access` are guarded: an unknown key or any mistake in them turns the app off, with a message naming the setting. Settings are read once at startup, so a change needs a restart of the per-user server. Conversations started before a catalog was set up are pinned to an entry on their next turn.

This guards against the model and against mistakes, not against the user. The assistant runs as the user, in the user's own per-user server, and the settings file is readable by every user, so it holds no keys and anyone can read the group names and addresses in it.

## Profiles

A site that uses [Open OnDemand profiles](https://osc.github.io/ood-documentation/latest/customizations.html#configuration-profiles) can give the assistant different settings in each, such as a classroom profile with its own name and starters and no job submission:

```yaml
profiles:
  classroom:
    ui:
      name: Class Assistant
      starters: ["What can I run for my class?"]
    tools:
      off: [submit_job, cancel_job, hold_job, release_job]
    servers_off: [xdmod]   # assumes an xdmod server under servers
```

The assistant uses the profile the Dashboard chose: the panel reads it from the Dashboard page it is on, and the full page asks the Dashboard when it loads. A profile the settings don't name, or none, gives the top-level settings. A change of profile applies the next time the page loads, an answer underway keeps the profile it started in, and a card keeps the injection check of the profile it was raised in. Conversations are shared across profiles.

A profile can change presentation and narrow what the assistant offers, and nothing else:

| Setting | In a profile |
|---|---|
| `ui.*`, `prompt.file` | Replace the top level's |
| `tools.off`, `tools.writes` | Added to the top level's lists |
| `servers_off` | Tool servers to leave out, by name, and their row in the Settings pane with them |
| `approvals.injection_check` | At least as strict as the top level's: `off`, then `cards`, then `all` |
| `limits.*` | Each at most the top level's |

Any other setting in a profile turns the app off, since a profile can't change the model or loosen anything. Every profile is checked when the settings load.

Profiles tailor the assistant; they don't restrict anyone. A user can choose any profile the site defines, through the Dashboard or the address they browse to, so a user in the classroom profile can switch to one with more tools, as they can for the Dashboard. A real restriction belongs in ood-api's `capabilities` and `disable`, or in Unix permissions.

## Long conversations

Long conversations are fitted to the model's context on every request. Set `context.window_tokens` to the context size of the model behind `model.base_url`, or, with `models`, each entry's `window_tokens` to its model's, such as `32768` for a smaller self-hosted model; `reply_tokens`, `clear_after_tokens` and `step_tokens` scale with it unless they are set. Read results take most of the room, so they are what is made smaller: a set-aside result is replaced by a line naming the call and saying the assistant can run it again, a cut one keeps its start and end, and a result from an earlier turn that is kept is marked as possibly out of date. Nothing is summarised. This fitting changes only the model's view: the conversation the user sees and exports, and the check for instructions in what was read, keep every result as it was stored, at most `limits.tool_result_bytes` long. Sizes are estimated from UTF-8 bytes. When the endpoint reports the prompt size, that corrects later estimates for the conversation while the per-user server runs. A request the endpoint refuses as too long is built again once with a higher estimate, and the endpoint's message is written to the per-user server log. A conversation that cannot fit even then stops with a message saying so, and the user starts a new one. A message from the user that is too long by itself is answered as such. If the site's prompt and the tools alone cannot fit, the answer says so and the log records the size, since only the settings can fix that.

A turn carries on when the page that started it is closed or left, and the next page that opens the conversation shows it finishing, with Stop available there too. Stop, these limits, or switching away from or deleting the conversation in the page that started the turn end it early.

Passenger stops the app when it has had no request for `passenger_pool_idle_time`, 300 seconds by default, and "Restart Web Server" stops it at once. An open page asks after a connected tool server every minute while the user is active, which keeps the app running; see [How long a connection lasts](tool-servers.md#how-long-a-connection-lasts). A turn still running then is cut off: it keeps what it had written, marked as cut off, and a turn that had written nothing says so in place of its answer.

Each running turn calls the model and holds one tool helper, about 50 MB, on the portal host. `limits.turns_running` bounds that for each user. Each user's app is a separate process, so a limit across all users, or a budget, belongs at the model endpoint, such as per-user rate limits on a gateway.

## Conversations

Conversations can be renamed, pinned, archived, and exported as a Markdown file of the questions, answers and tools used. An answer can be tried again, unless it asked for a change, and the earlier answer stays in the export. Users can rate an answer helpful or not helpful, for the site's support team, and the model never sees the rating. Each rating is written to the user's per-user server log as `ood-agent: rating not_helpful conversation=… message=… model=…`, which with several models reads `model=<entry> host=<host>[ project=<p>]`, or `model=unknown` where the answer recorded none, followed by ` profile=<name>` when a profile is in use, with no text from the conversation, so a site can count them. Ratings are sent with `PUT api/threads/:id/messages/:message_id/rating` and `{ "rating": "helpful" | "not_helpful" }`. Free-text feedback on a not-helpful rating, at most 500 characters, is accepted but not kept yet, until the assistant has somewhere on the site's side to send it.

Conversations are kept in each user's home, under `~/<portal>/data/sys/ood-agent/<host>/`, where Open OnDemand's own apps keep their data, with `<portal>` being `OOD_PORTAL` from the per-user server's environment, or `ondemand`, separately for each portal host. A user who is sent to another portal host sees that host's conversations. If your portal hosts share a short name, or users do not stay on one host, set `storage.host_name` on each host.

## What a card shows

A card shows the change's arguments, such as the whole job script, and for a file write or a job cancel, what the change would touch. These facts are gathered from ood-api's own reads when the card is made, without the model, and the card says when. They need ood-api v0.8.0 or later: its `file_info` tool for a file, and `get_job` with `brief` for a job. With an earlier ood-api, or with those tools off or listed under `tools.writes`, the card is as it was before. Gathering takes at most five seconds and eight calls for one reply, and a card whose facts could not be had in that time is shown without them.

A card that writes a file says whether it creates the file, adds to it or replaces it, with the size before and after. When it replaces a text file it could read with `read_file`, it shows a diff of the changed lines, up to 200 of them, with values that look like secrets masked, such as a password, token or key, before the card is stored. When the old text could not be read reliably, or the file is over 1 MiB, the card shows sizes only. A binary file shows SHA-256 digests in place of a diff. A file that holds key material, such as `id_rsa`, `.pem`, `.key`, `.ppk`, `.netrc` or `.kube/config` files or text with a private key block, shows sizes and SHA-256 digests only, and its content is not shown. The card warns when the new content is less than half the size of the file it replaces. The content the assistant asked to write is masked the same way on the card, in the tool rows and side pane, and in an exported conversation, and a key-material file's content shows only as "Key material" and its size. Masking is by pattern, so a secret on an unlabelled line may still show.

A card that cancels a job says how long the job has run and on how many nodes, CPUs and GPUs, or that it was waiting in the queue, and says so when it is an array job, all of whose tasks the cancel ends. A card for a change to a file or directory also notes the changes the assistant made, or may have made, to the same path earlier in the conversation, with any ood-api release.

## The tools' restrictions

The tools' restrictions come from ood-api's settings and from the per-user server's environment, as they do for ood-api itself. ood-api turns its tools off when the environment holds an `OOD_API_` variable it does not know, so the per-user server's environment should not carry one.

## The site's policies

ood-api serves the Markdown files in `/etc/ood/config/agents.d` as its `ood://context` resource, for any assistant that connects to it. ood-agent reads it at the start of each turn and adds it to the model's instructions, so a site writes its rules once for every assistant. For example, `/etc/ood/config/agents.d/usage.md`:

```markdown
# Using the clusters

- Don't run heavy work on the login nodes; submit it to the `batch` partition.
- The `gpu` partition is for jobs that use GPUs.
- Files in /fs/scratch not used for 30 days are removed.
```

The model is told to follow these and to say when an answer rests on one. They are guidance for the model, not limits: what the assistant can do is set by ood-api's settings and the approval cards. Up to 32 KiB is used; a longer text is cut and the cut is logged. ood-api serves these files only when `agents.d` and each file are owned by root and writable by neither group nor everyone, since every user's assistant reads them.
