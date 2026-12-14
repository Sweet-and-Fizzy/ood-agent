# Settings

The assistant's settings are in `/etc/ood/config/apps/ood-agent/config.yml`, owned by root and writable only by root. A setting with a value the app can't use turns it off, and the page then says the assistant is not available; the reason is in the user's per-user server log. A setting the app doesn't know is ignored and logged as `ood-agent: settings: ignored unknown setting <name>`, except at the top level and in `model`, `tools`, `servers`, `limits`, `approvals`, `prompt` and `storage`, where a misspelled key could drop a restriction or a setting that matters, so it turns the app off. With `strict: true`, any unknown setting turns the app off. Users get a change the next time their per-user server starts, or after "Restart Web Server".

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
| `ood_api.command` | `/var/www/ood/apps/sys/ood-api/bin/mcp-stdio` | ood-api's stdio helper |
| `tools.writes` | `[]` | Tool names to treat as changes, needing approval, whatever the tool says about itself. `<server>__<tool>` names one server's tool; a name without a prefix names ood-api's tool of that name and the tool of that name on every other server. Listing ood-api's `check_submit_job` here, or in `tools.off`, leaves out the Slurm check on job cards |
| `tools.off` | `[]` | Tool names never offered, named as in `tools.writes`. A change the user approved earlier is refused if its tool is off by the time it would run |
| `tools.reads` | `[]` | Full offered names, `<server>__<tool>` for another server's tool, of tools the site vouches are reads although a word of their name is a write verb, such as Globus's `globus__globus_transfer_list_directory`. Honoured only for a tool whose annotations say it is read-only, and a tool named in both `tools.reads` and `tools.writes` turns the app off, while a profile's `tools.writes` overrides it in that profile; the tool must still say `openWorldHint: false`, or its server have `egress: false`, which is the only way for a server at a url off this host. A name without a prefix means ood-api's tool only. Not allowed in a profile. See [Read-only tools named with a write verb](tool-servers.md#read-only-tools-named-with-a-write-verb) |
| `profiles` | none | Settings for each Open OnDemand profile; see [Profiles](#profiles) |
| `servers.<name>.command` | none | Adds a tool server, such as xdmod-mcp. The name starts with a lowercase letter, is lowercase letters and digits, at most 16, and is not `ood`; its tools are offered as `<name>__<tool>`. The command is an absolute path. A server has a `command` or a `url`, not both |
| `servers.<name>.url` | none | Adds a tool server reached over MCP's Streamable HTTP instead of run by command, such as a documentation service. An `https://` address, or http to this host on a port below 1024, or on any port with `local_http: true` or in development. It is used as written, and redirects are not followed. It takes no `args` or `env`, and `connect` only as `sign_in: oauth` with an `https://` url. See [Servers at a url](tool-servers.md#servers-at-a-url) |
| `servers.<name>.local_http` | `false` | With `url`, allows plain http to this host on any port, for a service the site runs on the portal host. Any user of the host could listen on such a port while the service is down, so it trusts them all. The address names `127.0.0.1` or `[::1]`, not `localhost` |
| `servers.<name>.args` | `[]` | Arguments passed to the command |
| `servers.<name>.env` | `[]` | Names of environment variables passed through to the server, each matching `^[A-Z_][A-Z0-9_]*$` and not starting with `OOD_API_` |
| `servers.<name>.display` | | The name shown to users, such as `XDMoD`; required |
| `servers.<name>.egress` | unset | Whether the server's tools reach the network beyond addresses the site set. `true` makes every tool of the server a change, needing approval; use it for a server that fetches pages, searches the web or calls addresses a tool is given. `false` says the server reaches only addresses the site set, such as its XDMoD, so a tool's `openWorldHint` does not make it a change. Unset, a tool is a change unless its annotations say `openWorldHint: false`; a tool on a server at a url off this host is a change whatever it says. See [Tools that reach the network](tool-servers.md#tools-that-reach-the-network) |
| `servers.<name>.charts.origin` | none | The site's XDMoD address, as `https://`. Charts from a server without it are ignored; see [Charts](tool-servers.md#charts) |
| `servers.<name>.prompt` | none | Notes for the model about this server's tools, such as when to use them, given only in runs that offer the server. At most 8 KB, and 16 KB for all servers together; see [Notes for the model](tool-servers.md#notes-for-the-model) |
| `servers.<name>.instructions` | `true` | Whether the instructions the server sends when it connects, describing how to use its tools, are given to the model, for a server run by command or at a url. They are given only in runs that offer the server's tools, framed as the server's description rather than the site's or the user's, before the server's `prompt`, and with the user's token taken out. Instructions over 8 KB are left out whole, and the log says `ood-agent: <name> instructions left out: more than 8192 bytes`. They change nothing about which tools need approval. Set `false` to leave them out |
| `servers.<name>.connect.sign_in` | none | Lets users connect an account to this server: `token`, a token the user pastes, or `oauth`, a sign-in at the service's provider. Any number of servers may set `connect`. A server at a url takes only `oauth`, and sets no `pass_as`, `check` or `oauth.token` |
| `servers.<name>.connect.url` | | Where a user gets a token, such as the profile page of the site's XDMoD, which the page links to, as `https://`; required with `sign_in: token` |
| `servers.<name>.connect.oauth` | | With `sign_in: oauth`, the provider and client, below. See [Sign in with a provider](tool-servers.md#sign-in-with-a-provider) |
| `servers.<name>.connect.oauth.authorize_url`, `token_url` | | The provider's authorization and token endpoints, as `https://` |
| `servers.<name>.connect.oauth.revoke_url` | none | The provider's revocation endpoint. When set, Disconnect gives the tokens back, and so do a sign-in or renewal that another connect or disconnect overtook, a sign-in replaced by a new one, and the assistant's process when it stops, as `shared_session` allows |
| `servers.<name>.connect.oauth.shared_session` | `false` | `true` for a provider that ties all of a user's sign-ins to this client to one session, as Keycloak does. Then only Disconnect revokes refresh tokens, since revoking one would end the user's sign-ins on other portal hosts too; elsewhere only access tokens go back |
| `servers.<name>.connect.oauth.client_id` | | The app's client ID at the provider, registered as a public client that uses PKCE, with no secret |
| `servers.<name>.connect.oauth.scopes` | | The scopes to ask for, as a list of at least one. A scope holds no spaces except inside `[...]`, where Globus lists dependent scopes, such as a collection's `data_access`, separated by spaces |
| `servers.<name>.connect.oauth.callback` | `portal` | `portal`, where the provider sends the browser back to the assistant, or `paste`, where the provider shows a code the user pastes into the dialog |
| `servers.<name>.connect.oauth.redirect_uri` | | The address registered with the provider, as `https://`, or `http://localhost` for a portal on the user's own machine. With `portal` it is the app's own `…/api/connect/<name>/callback` under the portal's address; with `paste`, the provider's page that shows the code |
| `servers.<name>.connect.oauth.token` | the main token | For a provider that gives one token per service, as Globus does, the resource server whose token the server gets. The others are not kept, and are given back at once when `revoke_url` is set |
| `servers.<name>.connect.oauth.issuer` | none | The provider's issuer, for one that sends `iss` as Keycloak does; a sign-in that comes back naming another, or with the portal callback naming none, is refused |
| `servers.<name>.connect.oauth.resource` | the server's `url` for a server at a url; none for a command | The protected resource the token is for, sent with the sign-in and every renewal. For a server at a url, `false` sends none, or an `https://` address with the same origin as its `url`. For a command server, an `https://` address; unset sends none |
| `servers.<name>.connect.oauth.refresh` | `false` | `true` keeps the refresh token, asked for with `access_type=offline`, so a sign-in outlasts its access token. `scopes` may list `offline_access`, for a provider that wants it, only with `refresh: true` |
| `servers.<name>.connect.pass_as` | `fd` | How the server gets the token: `fd`, on descriptor 3 with `--token-fd 3` added to its arguments, or `{env: NAME}`, in that one environment variable, which can't be one the server always gets, one its `env` passes through, one starting `OOD_API_`, or one that tells a program what code, certificates or proxy to use, or, for a sign-in, `{file: NAME, format: globus}`, in a file whose path is in that variable, which needs `oauth.token` and the `openid` scope. See [Connect](tool-servers.md#connect) |
| `servers.<name>.connect.check` | none | With `sign_in: token`, arguments that run the server's command to check a token, which gets it as the server will, with `--token-fd 3` added for `fd`. Unset, a token is kept unchecked and the page says so |
| `servers.<name>.connect.expect_user` | `true` | With `sign_in: token`, whether the check is given `--expect-user` and the user's name |
| `servers.<name>.connect.required` | `false` | `true` for a server that cannot run without a token: it is not started until the user connects, and the model tells a user who asks something only it could answer to use Connect |
| `servers.<name>.connect.note` | none | A sentence the Connect dialog shows, such as a limit on tokens per account |
| `servers.<name>.connect.kind`, `check_args` | | The first release's names. `kind: token` or `kind: xdmod` means `sign_in: token`, and needs `check_args`, a check that reads the token on standard input. `kind: xdmod` also shows XDMoD's one-token note unless `note` is set, even to an empty one |
| `limits.model_seconds` | `120` | One model response |
| `limits.read_seconds` | `60` | One read; a slower read is stopped |
| `limits.write_seconds` | `300` | One change; a slower change is left to finish and shown as still running |
| `limits.turn_seconds` | `600` | One turn, from the user's message to the answer; time spent waiting on a card does not count |
| `limits.steps_per_turn` | `12` | Model responses in one turn. It stops a model that goes round in circles; finding why a job failed, fixing it and resubmitting takes 8 to 12 |
| `limits.turns_running` | `3` | Turns one user can have running at once, across conversations; a question past that is refused, and the user is asked to send it again when one ends |
| `limits.tool_result_bytes` | `32768` | A longer tool result is cut to this size, in what the model sees and in the stored conversation, the page, the export and the injection check |
| `limits.preview_chars` | `8000` | A change whose card would be longer is refused rather than shown in part |
| `context.window_tokens` | `131072` | The model's context size, in tokens |
| `context.reply_tokens` | a quarter of `window_tokens`, at most `8192` | Room kept for the reply. When set, it is also sent as each request's `max_tokens`; left unset, the model endpoint's own limit applies |
| `context.clear_after_tokens` | about 34% of `window_tokens` (`45000`) | Past this size, results of reads from earlier turns are set aside, oldest first |
| `context.keep_results` | `4` | The most recent read results, which are not set aside when the conversation passes `clear_after_tokens`. They can still be cut when one step's reads exceed `step_tokens`, or when the request would not fit otherwise |
| `context.step_tokens` | about 53% of `window_tokens` (`70000`) | Shared by the reads the model asks for at once; when they come to more, the longest are cut to their share |
| `context.bytes_per_token` | `3` | UTF-8 bytes counted as one token when estimating a request's size; a number of at least 1, such as `2.5` |
| `approvals.expire_minutes` | `30` | How long a card can wait for an answer |
| `approvals.injection_check` | `cards` | Which reads are checked for instructions addressed to the assistant. `cards`: before a change is shown for approval, what was read in the conversation is checked and the card warns, and an answer that links outside the portal is checked too. `all`: every read is checked as the turn goes, and an answer shaped by such a read also says so, including one that asks for approval in prose. `off`: none. See [Sizing the injection check](models.md#sizing-the-injection-check) |
| `approvals.injection_model` | the chat model | The model that does the check. Required with `injection_base_url` |
| `approvals.injection_base_url` | the chat endpoint | An OpenAI-compatible endpoint of its own for the check, such as a small model on other hardware, so checks do not take the chat endpoint's capacity. https, or http to the portal host under the same rules as `model.base_url`, including `model.local_http` |
| `approvals.injection_api_key_file` | none | The key for `injection_base_url`, under the same rules as `model.api_key_file`. The chat model's key is never sent to the check's endpoint |
| `ui.name`, `ui.welcome`, `ui.starters` | "Assistant", "Ask about your jobs and files.", none | The page's title, welcome text and suggested first questions |
| `ui.disclaimer` | "AI can make mistakes. Don't share passwords or secrets." | Shown under the message box; `""` for none |
| `ui.support_url`, `ui.privacy_url` | none | Links shown with the disclaimer; an http or https address, or a path starting with `/` |
| `ui.theme.accent`, `ui.theme.background`, `ui.theme.text` | | Colours, as CSS colour values such as `#1f6feb` |
| `prompt.file` | none | The absolute path of a file with the site's own instructions for the model, readable by every user, added after the app's and after the site's policies (see below). Like this file, it must be owned by root and writable only by root, and at most its first 32 KiB are used; a file that breaks these rules is left out and the log says why. Use it for what only this assistant needs; policies every assistant should follow belong in `agents.d` |
| `storage.host_name` | the host's short name | The name of this portal host in the conversation store; see below |

`limits.write_seconds` must be less than `limits.turn_seconds`. `context.reply_tokens` must be less than `context.window_tokens`, and `context.clear_after_tokens` and `context.step_tokens` must be less than the difference.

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
    servers_off: [xdmod]
```

The assistant uses the profile the Dashboard chose: the panel reads it from the Dashboard page it is on, and the full page asks the Dashboard when it loads. A profile the settings don't name, or none, gives the top-level settings. A change of profile applies the next time the page loads, an answer underway keeps the profile it started in, and a card keeps the injection check of the profile it was raised in. Conversations are shared across profiles.

A profile can change presentation and narrow what the assistant offers, and nothing else:

| Setting | In a profile |
|---|---|
| `ui.*`, `prompt.file` | Replace the top level's |
| `tools.off`, `tools.writes` | Added to the top level's lists |
| `servers_off` | Tool servers to leave out, by name, and their Connect button with them |
| `approvals.injection_check` | At least as strict as the top level's: `off`, then `cards`, then `all` |
| `limits.*` | Each at most the top level's |

Any other setting in a profile turns the app off, since a profile can't change the model or loosen anything. Every profile is checked when the settings load.

Profiles tailor the assistant; they don't restrict anyone. A user can choose any profile the site defines, through the Dashboard or the address they browse to, so a user in the classroom profile can switch to one with more tools, as they can for the Dashboard. A real restriction belongs in ood-api's `capabilities` and `disable`, or in Unix permissions.

## Long conversations

Long conversations are fitted to the model's context on every request. Set `context.window_tokens` to the context size of the model behind `model.base_url`, such as `32768` for a smaller self-hosted model; `reply_tokens`, `clear_after_tokens` and `step_tokens` scale with it unless they are set. Read results take most of the room, so they are what is made smaller: a set-aside result is replaced by a line naming the call and saying the assistant can run it again, a cut one keeps its start and end, and a result from an earlier turn that is kept is marked as possibly out of date. Nothing is summarised. This fitting changes only the model's view: the conversation the user sees and exports, and the check for instructions in what was read, keep every result as it was stored, at most `limits.tool_result_bytes` long. Sizes are estimated from UTF-8 bytes. When the endpoint reports the prompt size, that corrects later estimates for the conversation while the per-user server runs. A request the endpoint refuses as too long is built again once with a higher estimate, and the endpoint's message is written to the per-user server log. A conversation that cannot fit even then stops with a message saying so, and the user starts a new one. A message from the user that is too long by itself is answered as such. If the site's prompt and the tools alone cannot fit, the answer says so and the log records the size, since only the settings can fix that.

A turn carries on when the page that started it is closed or left, and the next page that opens the conversation shows it finishing, with Stop available there too. Stop, these limits, or switching away from or deleting the conversation in the page that started the turn end it early.

Passenger stops the app when it has had no request for `passenger_pool_idle_time`, 300 seconds by default, and "Restart Web Server" stops it at once. An open page asks after a connected tool server every minute while the user is active, which keeps the app running; see [How long a connection lasts](tool-servers.md#how-long-a-connection-lasts). A turn still running then is cut off: it keeps what it had written, marked as cut off, and a turn that had written nothing says so in place of its answer.

Each running turn calls the model and holds one tool helper, about 50 MB, on the portal host. `limits.turns_running` bounds that for each user. Each user's app is a separate process, so a limit across all users, or a budget, belongs at the model endpoint, such as per-user rate limits on a gateway.

## Conversations

Conversations can be renamed, pinned, archived, and exported as a Markdown file of the questions, answers and tools used. An answer can be tried again, unless it asked for a change, and the earlier answer stays in the export. Users can rate an answer helpful or not helpful, for the site's support team, and the model never sees the rating. Each rating is written to the user's per-user server log as `ood-agent: rating not_helpful conversation=… message=… model=…`, with no text from the conversation, so a site can count them. Ratings are sent with `PUT api/threads/:id/messages/:message_id/rating` and `{ "rating": "helpful" | "not_helpful" }`. Free-text feedback on a not-helpful rating, at most 500 characters, is accepted but not kept yet, until the assistant has somewhere on the site's side to send it.

Conversations are kept in each user's home, under `~/<portal>/data/sys/ood-agent/<host>/`, where Open OnDemand's own apps keep their data, with `<portal>` being `OOD_PORTAL` from the per-user server's environment, or `ondemand`, separately for each portal host. A user who is sent to another portal host sees that host's conversations. If your portal hosts share a short name, or users do not stay on one host, set `storage.host_name` on each host.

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
