# Installing ood-agent

For Open OnDemand administrators. If you are still deciding whether to install it, start with the [README](../README.md), which says what it does, what it can change and where data goes, and read [SECURITY.md](../SECURITY.md).

Everything below is done on each portal host, as an account that can `sudo`.

## 1. Install ood-api for the assistant

The assistant gets its tools from [ood-api](https://github.com/Sweet-and-Fizzy/ood-api) v0.6.0 or later. Follow step 1 of ood-api's [installation guide](https://github.com/Sweet-and-Fizzy/ood-api/blob/main/docs/installation.md): clone a release into `/var/www/ood/apps/sys/ood-api` and run `bundle install`. Its later steps, bearer-token authentication in Apache and registering the app with NGINX, are for clients outside the portal and are not needed for the assistant.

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
sudo git clone --branch v0.1.0 https://github.com/Sweet-and-Fizzy/ood-agent.git /var/www/ood/apps/sys/ood-agent
```

Each release also has an archive of the same files on its GitHub release page. A branch such as `main` holds no built files and will not run.

The per-user server needs Node 22 or later. Check with `node --version` as an ordinary user. On RHEL and Rocky 8 and 9:

```sh
sudo dnf module reset nodejs
sudo dnf module enable nodejs:22
sudo dnf install nodejs
```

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

If your endpoint needs a key, each user keeps their own in `~/.config/ondemand/ood-agent/key`, and you set `model.api_key_file`; see [The model key](models.md#the-model-key). [Settings](settings.md) lists everything else.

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

Set `enabled: true` in ood-agent's settings. Users get the change the next time their per-user server starts, or straight away after "Restart Web Server" in the Dashboard's Help menu. To restart everyone's:

```sh
sudo /opt/ood/nginx_stage/sbin/nginx_stage nginx_clean --force
```

The assistant is at `/pun/sys/ood-agent/`, and appears in the Dashboard's Jobs menu as "Assistant".

### On every Dashboard page

The assistant can also sit in the corner of each Dashboard page, as a button that opens a small panel with the same conversations as the full page.

1. Copy `contrib/ood-agent.js` to `/var/www/ood/public/ood-agent.js`.
2. Add it to a file in `/etc/ood/config/ondemand.d/`:

   ```yaml
   custom_javascript_files:
     - ood-agent.js
   ```

The button appears only when the assistant is on and its settings load. It takes the Dashboard's Bootstrap primary colour and font unless `ui.theme` sets its own. If you installed the app under another name than `ood-agent`, change the path in the copied file.

## 7. Check it works

As an ordinary user who has some jobs:

1. Open `/pun/sys/ood-agent/`. The page shows the welcome text and the message box, not "The assistant is not available".
2. Ask "How are my jobs doing?". A tool row such as `check_my_jobs` or "List jobs" appears, then an answer naming real jobs.
3. If you turned on `jobs`, ask it to resubmit one of them with a small change. A card appears; click Decline, and nothing is submitted.
4. On a Dashboard page, if you added the panel, the button is in the corner and opens the same conversation.

## Troubleshooting

The assistant writes its problems to the user's per-user server log, `/var/log/ondemand-nginx/<user>/error.log`, on lines starting `ood-agent:`.

| What you see | Usual cause | What to do |
|---|---|---|
| "The assistant is not available at this site" | The settings turned it off | The log line `ood-agent: off: <reason>` says why: `enabled` not set, a setting it does not understand, a settings file not owned by root, or a model key file it refuses. Fix it and restart the user's server |
| No button on Dashboard pages | The panel script is not loaded, or the assistant is off | Check `custom_javascript_files` and that `/var/www/ood/public/ood-agent.js` exists; the button only shows when the full page works |
| An answer stops with an error from the model | The endpoint refused the request | The log has `ood-agent: the model refused a request (...)`. Run the [model probe](models.md#checking-a-model-before-turning-it-on) as that user |
| The assistant says it cannot see jobs or files | ood-api's helper did not start | `ood-agent: tool server ood-api could not start (...)`. Check that `/var/www/ood/apps/sys/ood-api/bin/mcp-stdio` exists, that ood-api has `local: true`, and that the per-user server's environment carries no `OOD_API_` variable ood-api does not know |
| The assistant says XDMoD is unavailable | xdmod-mcp did not start | `ood-agent: tool server xdmod could not start (...)`; see [More tool servers](tool-servers.md) |
| Long conversations stop with a message that they no longer fit | `context.window_tokens` is larger than the model's real context | Set it to the model's context size; see [Settings](settings.md#long-conversations) |
| The site's policies seem ignored | They could not be read, or are too long | `ood-agent: the site's policies ...` in the log; see [the site's policies](settings.md#the-sites-policies) |

## Upgrading

In the app's directory, fetch the tags and check out the new release, then restart users' servers:

```sh
cd /var/www/ood/apps/sys/ood-agent
sudo git fetch --tags && sudo git checkout v0.1.1
```

Read the [CHANGELOG](../CHANGELOG.md) first: a setting a release no longer understands turns the assistant off until it is fixed. Check which ood-api release the new version needs.

## Removing it

Remove `/var/www/ood/apps/sys/ood-agent`, `/etc/ood/config/apps/ood-agent`, and, if you added it, `/var/www/ood/public/ood-agent.js` and its `custom_javascript_files` entry. Users' conversations stay in their homes under `~/.config/ondemand/ood-agent/` until they delete them.
