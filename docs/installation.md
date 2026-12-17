# Installing ood-agent

For Open OnDemand administrators. If you are still deciding whether to install it, start with the [README](../README.md), which says what it does, what it can change and where data goes, and read [SECURITY.md](../SECURITY.md).

Everything below is done on each portal host, as an account that can `sudo`.

## 1. Install ood-api for the assistant

The assistant gets its tools from [ood-api](https://github.com/Sweet-and-Fizzy/ood-api) v0.6.1 or later; with v0.7.0 or later, a job's card also says whether Slurm would take it, and with v0.8.0 or later, a change's card shows what it would touch. Follow step 1 of ood-api's [installation guide](https://github.com/Sweet-and-Fizzy/ood-api/blob/main/docs/installation.md): clone a release into `/var/www/ood/apps/sys/ood-api` and run `bundle install`. Its later steps, bearer-token authentication in Apache and registering the app with NGINX, are for clients outside the portal and are not needed for the assistant.

Then write ood-api's settings, `/etc/ood/config/apps/ood-api/config.yml`, owned by root:

```yaml
local: true      # let programs on the portal host, such as ood-agent, use the tools
mcp: false       # no MCP clients from outside the portal
rest: false      # no REST clients either, unless you want them
capabilities: [read]
```

With `local: true` and the other two off, the tools are reachable only through programs on the portal host, here the assistant. `capabilities: [read]` lets the assistant look but not change anything; step 5 is where you decide on more.

## 2. Clone a release

Each release tag holds the built files, so nothing is built on the portal host:

```sh
sudo git clone --branch v0.4.0 https://github.com/Sweet-and-Fizzy/ood-agent.git /var/www/ood/apps/sys/ood-agent
```

Each release also has an archive of the same files on its GitHub release page. A branch such as `main` holds no built files and will not run.

It needs Open OnDemand 4.1 or later, whose packages bring the Node 22 it runs on.

## 3. Write the settings

Create `/etc/ood/config/apps/ood-agent/config.yml`, owned by root and writable only by root. Leave the assistant off for now:

```yaml
enabled: false
model:
  base_url: https://llm.example.edu/v1    # ends before /chat/completions
  name: qwen3-32b
ui:
  name: Research Computing Assistant
```

The address must be https, or http to `localhost`, `127.x.x.x` or `[::1]` on a port below 1024. vLLM (port 8000) and Ollama (port 11434) listen on higher ports by default. https in front of the model, or a port below 1024 on a host where only root can listen on such ports, as Linux allows by default, is preferred. On a host where no other user can take the model's port, `model.local_http: true` allows http to it on any port, and the model probe takes `--local-http` for the same. On such a port the address names `127.0.0.1` or `[::1]` rather than `localhost`, which can mean either, so a model listening on one does not leave the other for another user to take.

If your endpoint needs a key, each user keeps their own in `~/.config/ondemand/ood-agent/key`, and you set `model.api_key_file`; see [The model key](models.md#the-model-key). With `model.api_key_file` set, every user needs a key file there: for a user without one, the assistant is off. A site that wants different models for different groups of users uses `models` in place of `model`; see [Several models](settings.md#several-models). [Settings](settings.md) lists everything else.

## 4. Check the model

Not every OpenAI-compatible endpoint behaves the way the assistant needs. As an ordinary user, on the portal host, from the app's directory:

```sh
cd /var/www/ood/apps/sys/ood-agent
node build/probe-model.mjs --base-url https://llm.example.edu/v1 --model qwen3-32b
```

It sends seven short requests about a made-up cluster and prints a line for each check. Every check should pass. [Models](models.md#checking-a-model-before-turning-it-on) explains each one and what to change when one fails.

## 5. Decide what the assistant may change

With `capabilities: [read]`, the assistant can look at jobs, files, software, storage and projects but cannot change anything. To let it offer changes, add groups to ood-api's `capabilities`:

| Group | What the assistant can then offer |
|---|---|
| `jobs` | Submitting, cancelling, holding and releasing jobs |
| `files_write` | Writing files, making directories, deleting |

Every change is proposed on a card the user must confirm, and ood-api's `disable` setting removes single tools. ood-api's [what to enable](https://github.com/Sweet-and-Fizzy/ood-api/blob/main/docs/installation.md#what-to-enable) has the details.

Before you add either group, answer the question in [SECURITY.md](../SECURITY.md#before-turning-it-on): is every page that can be served from the portal's address one you trust with the user's full rights? If not, keep the assistant read-only.

## 6. Turn it on

Set `enabled: true` in ood-agent's settings.

Open OnDemand normally registers a system app with each user's server the first time someone opens it, and a user's server includes only apps already registered when it starts. Register the assistant once, so the full page and the Dashboard panel's script are served from the start:

```sh
sudo touch /var/lib/ondemand-nginx/config/apps/sys/ood-agent.conf
sudo /opt/ood/nginx_stage/sbin/nginx_stage app_reset --sub-uri=/pun
```

This is how Open OnDemand's own packages register their system apps: the empty file marks the app as registered, and `app_reset` writes its configuration from Open OnDemand's template, listing each app it wrote. It needs no user and is done once per site, not per user. Upgrading Open OnDemand keeps the registration.

Users get the change the next time their per-user server starts, or straight away after "Restart Web Server" in the Dashboard's Help menu. To restart everyone's:

```sh
sudo /opt/ood/nginx_stage/sbin/nginx_stage nginx_clean --force
```

The assistant is at `/pun/sys/ood-agent/`, and appears in the Dashboard's Jobs menu as "Assistant".

### On every Dashboard page

The assistant can also sit in the corner of each Dashboard page, as a button that opens a small panel with the same conversations as the full page. A link in the panel opens the full page at the same conversation, and whether the panel is open, and which conversation it shows, carry over as the user moves between Dashboard pages in the same tab.

1. Copy `contrib/ood-agent.js` to `/var/www/ood/public/ood-agent.js`.
2. Add it to a file in `/etc/ood/config/ondemand.d/`:

   ```yaml
   custom_javascript_files:
     - ood-agent.js
   ```

![The assistant's panel open on a Dashboard page](images/dashboard-panel.jpg)

The button appears only when the assistant is on and its settings load. It takes the Dashboard's Bootstrap primary colour and font unless `ui.theme` sets its own. If you installed the app under another name than `ood-agent`, change the path in the copied file.

## 7. Check it works

As an ordinary user who has some jobs:

1. Open `/pun/sys/ood-agent/`. The page shows the welcome text and the message box, not "The assistant is not available".
2. Ask "How are my jobs doing?". A tool row such as `check_my_jobs` or "List jobs" appears, then an answer naming real jobs.
3. If you turned on `jobs`, ask it to resubmit one of them with a small change. A card appears; click Decline, and nothing is submitted.
4. On a Dashboard page, if you added the panel, the button is in the corner and opens the same conversation.

To add XDMoD, Globus or another tool server, see [More tool servers](tool-servers.md).

## Behind a proxy

The assistant calls the model, and any documentation service or sign-in provider in its settings, with Node's fetch, which uses a proxy from the environment only when `NODE_USE_ENV_PROXY` is set, in Node 22.21 and later. A portal host that reaches the internet only through a proxy sets all three for every per-user server in `/etc/ood/config/nginx_stage.yml`:

```yaml
pun_custom_env:
  HTTPS_PROXY: http://proxy.example.edu:3128
  NO_PROXY: 127.0.0.1,localhost,.example.edu
  NODE_USE_ENV_PROXY: "1"
```

`NO_PROXY` keeps this host, and anything the site reaches directly, off the proxy. Node logs one line saying the feature is experimental. A proxy without `NODE_USE_ENV_PROXY` is not used, and the log says so. A tool server run by command gets only the variables its `env` lists, so one that goes out to the internet lists these too.

## Troubleshooting

The assistant writes its problems to the user's per-user server log, `/var/log/ondemand-nginx/<user>/error.log`, on lines starting `ood-agent:`.

| What you see | Usual cause | What to do |
|---|---|---|
| "App has not been initialized" at `/pun/sys/ood-agent/` | The app was never registered with NGINX | Run the two registration commands in [step 6](#6-turn-it-on), then restart the user's server |
| "The assistant is not available at this site" | The settings turned it off | The log line `ood-agent: off: <reason>` says why: `enabled` not set, a settings file that is missing, cannot be parsed, is not owned by root or is writable by group or others, a setting it can't use or an unknown one outside `ui`, `context` and `ood_api`, or, with `model.api_key_file` set, a user with no key file or one it refuses. Fix it and restart the user's server |
| No button on Dashboard pages | The panel script is not loaded, the app is not registered, or the assistant is off | Check `custom_javascript_files`, that `/var/www/ood/public/ood-agent.js` exists, and that `/pun/sys/ood-agent/assets/widget.js` loads; the button only shows when the full page works |
| An answer stops with an error from the model | The endpoint refused the request, could not be reached, or timed out | A refusal is logged as `ood-agent: the model refused a request (...)`; an unreachable endpoint or a timeout shows only on the page. Run the [model probe](models.md#checking-a-model-before-turning-it-on) as that user |
| "No model is set up for your account.", or the site's `model_access.none` text | With `models`, the user's groups match no rule in `model_access`, or they match several restricted rules that list no entry in common | Compare `id -Gn <user>` with `model_access`; see [Several models](settings.md#several-models) |
| "The model isn't set up correctly for your account." | With `models`, every entry the user may use was skipped: its key file or its check's key file is missing or refused, its check is not among the entries the user's rules allow for checks (several restricted rules narrow these), or its `{project}` check does not match | `ood-agent: no model for user=<user> reason=misconfigured` is always written. For a key, `ood-agent: models: <entry>: <reason>` also says which rule it broke; see [The model key](models.md#the-model-key). Otherwise compare each entry's `check` with the rules' `use` and `checks` in [Several models](settings.md#several-models) |
| "Your groups could not be checked, so no model was used." | With `models`, `/usr/bin/id -Gnz` failed or is not GNU coreutils' | `ood-agent: could not read the groups of this account: <reason>`; check that `/usr/bin/id` is GNU coreutils' and that the directory service answers for the user |
| A tool of a signed-in server fails with a message to contact support | The site's `scopes` lack one the tool needs | `ood-agent: <server> needs scope <scope>`; add it to `scopes`, and users connect again. See [What the assistant does with the token](tool-servers.md#what-the-assistant-does-with-the-token) |
| A sign-in at a provider ends without connecting | The provider refused it, or what it sent back could not be used | `ood-agent: <server> sign-in refused at the provider: <error>` or `ood-agent: <server> sign-in failed: <reason>`; check `redirect_uri`, `client_id` and `scopes` against the client registered with the provider. See [Sign in with a provider](tool-servers.md#sign-in-with-a-provider) |
| The page says the assistant cannot see jobs or files | ood-api's helper cannot be used | Check that `/var/www/ood/apps/sys/ood-api/bin/mcp-stdio` exists, that ood-api has `local: true`, and that the per-user server's environment carries no `OOD_API_` variable ood-api does not know. After a question, the log also has `ood-agent: tool server ood-api could not start (...)` when the helper fails to start |
| The assistant says XDMoD is unavailable | xdmod-mcp did not start | `ood-agent: tool server xdmod could not start (...)`; see [XDMoD](servers/xdmod.md) |
| Long conversations stop with a message that they no longer fit | `context.window_tokens`, or with `models` `models.<name>.window_tokens`, is larger than the model's real context | Set it to the model's context size; see [Settings](settings.md#long-conversations) |
| The site's policies seem ignored | They could not be read, or are too long | `ood-agent: the site's policies ...` in the log; see [the site's policies](settings.md#the-sites-policies) |

Each run also writes one line of counts, `ood-agent: counts {...}`, which is not a problem. It is compact JSON with every zero left out, and no line is written when a run has nothing to count. `cards` has `shown`, `approved`, `declined` and `expired`, each a count by the full name of the tool the card was for. `reads` has `checked` (clean), `flagged` (the check found instructions), `skipped` (past the turn's limit on checks), `failed` and `cutOff` (the turn ended before the check finished), counting results checked in that run, including ones from an earlier turn's reads. For example, `ood-agent: counts {"cards":{"shown":{"write_file":1}},"reads":{"checked":2}}`. The line holds tool names and numbers only: no conversation id, user, path, argument or text from a file or job. Nothing acts on the counts. A card that expires is counted by the run that ends it; opening its conversation ends it first, and then no run counts it.

## Upgrading

In the app's directory, fetch the tags and check out the new release, then restart users' servers:

```sh
cd /var/www/ood/apps/sys/ood-agent
sudo git fetch --tags && sudo git checkout v0.4.0
```

Read the [CHANGELOG](../CHANGELOG.md) first: a setting a release no longer understands turns the assistant off until it is fixed, unless it is in `ui`, `context` or `ood_api`, where it is ignored with a warning in the log. Check which ood-api release the new version needs, and upgrade ood-api first.

From 0.2.0, one setting changes, and XDMoD's Connect can move to the newer form. XDMoD's settings may use `sign_in: token` with `check`, as [XDMoD](servers/xdmod.md) shows, which needs xdmod-mcp 0.2.0, whose `check-token` takes `--token-fd`; with xdmod-mcp 0.1.0, keep `kind: xdmod` and `check_args`, which still work. Plain http to this host on a port of 1024 or above, with `model.local_http` or a server's `local_http`, names `127.0.0.1` or `[::1]` rather than `localhost`, since `localhost` can also mean the other address, where another user could listen. A setting such as `base_url: http://localhost:11434/v1` turns the assistant off, and the log says what to change; write `http://127.0.0.1:11434/v1` instead, or `http://[::1]:11434/v1` for a model that listens only there.

### From 0.3.0 to 0.4.0

A tool server's own MCP instructions now reach the model by default, so a server already configured, such as xdmod-mcp, Grafana's or Prometheus's, has them in the model's prompt after the upgrade; set `instructions: false` on it to keep the earlier behaviour. A site that moves to `models` sets `check` and `window_tokens` on each entry in place of `approvals.injection_model`, `injection_base_url`, `injection_api_key_file` and the `context` sizes, which turn the assistant off beside `models`.

Upgrade ood-api to v0.8.0 first for a change's card to show what it would touch, as [What a card shows](settings.md#what-a-card-shows) says; with an earlier ood-api the cards show the change's arguments and earlier changes to the same file, as before. The Connect buttons that were in the full page's top bar are now in its Settings pane, behind a gear in the top bar, and a Connect button also appears under an answer that needs one, so update any guide for users that says to click Connect in the top bar. A turn that reaches `limits.steps_per_turn` now ends with an answer from what the model has already read, rather than only a note that it reached its step limit.

## Removing it

Remove `/var/www/ood/apps/sys/ood-agent`, `/etc/ood/config/apps/ood-agent`, and, if you added it, `/var/www/ood/public/ood-agent.js` and its `custom_javascript_files` entry. If a server signs users in, also remove the client metadata document, such as `/var/www/ood/public/ood-agent-client.json`, and the client registered with each provider, such as the Globus app or the ServiceNow integration. Users' conversations stay in their homes under `~/ondemand/data/sys/ood-agent/` until they delete them.
