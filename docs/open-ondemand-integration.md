# How ood-agent fits into Open OnDemand

This is for anyone who runs or maintains Open OnDemand and wants to understand the assistant before installing it or reviewing it: how ood-agent and ood-api plug into Open OnDemand today, every place they touch it, which of those rely on something Open OnDemand doesn't publish as an interface, what that means when a site upgrades, and the upstream changes we'd like to contribute so the integration rests on supported interfaces. The [README](../README.md) covers what the assistant does for users, and [SECURITY.md](../SECURITY.md) covers its trust model. Every Open OnDemand file, setting and interface ood-api reads is listed here too, so the touchpoints and dependencies below apply to a site that runs ood-api without the assistant.

ood-agent, [ood-api](https://github.com/Sweet-and-Fizzy/ood-api) and [xdmod-mcp](https://github.com/Sweet-and-Fizzy/xdmod-mcp) are maintained by the ConnectCI team, in the Sweet-and-Fizzy organization on GitHub. The current releases are tested on Open OnDemand 4.2.5. Our Slurm demo image is built nightly against the 4.2 release and Open OnDemand's nightly builds, and ood-agent's nightly check of ood-api's tools runs on the 4.2 image.

## The pieces

```mermaid
flowchart LR
  browser["Browser"] --> dash["Dashboard page<br/>(panel script)"]
  browser --> agent
  subgraph host["Portal host"]
    subgraph pun["The user's PUN, as the user"]
      dash
      agent["ood-agent<br/>(Node, sys app)"]
      api["ood-api<br/>(Ruby, sys app,<br/>bin/mcp-stdio)"]
      local["Other tool servers run by command<br/>(xdmod-mcp, mcp-grafana, ...)"]
    end
    pub["/var/www/ood/public<br/>(client metadata document)"]
  end
  agent -- "MCP over stdio" --> api
  agent -- "MCP over stdio" --> local
  agent -- "MCP over HTTPS" ---> remote["Tool servers at a url<br/>(Jira, ServiceNow)"]
  agent -- "chat requests" ---> model["The site's model endpoints"]
  browser -. "Connect: sign in, then back<br/>to the PUN's callback" .-> idp["Sign-in provider"]
  idp -. "fetches" .-> pub
  api -- "ood_core" --> sched["Scheduler"]
  api --> files["The user's files and<br/>the Dashboard's files"]
  local --> svc["The site's services<br/>(XDMoD, Grafana, Prometheus)"]
```

**ood-agent** is a Passenger system app at `/pun/sys/ood-agent/`, written in TypeScript with a Lit front end, running on the Node 22 that Open OnDemand 4.1 and later ship. It holds the conversation, talks to the site's OpenAI-compatible model endpoint, shows proposed changes on cards for the user to confirm, and keeps each user's conversations in their home directory.

**ood-api** is a Ruby system app that offers the portal's job, file, cluster, session, project, software and quota information as tools. ood-agent starts its `bin/mcp-stdio` helper as the user for each answer and talks to it over MCP on standard input and output. The same tools can also be served over REST and HTTP MCP to clients outside the portal, behind the site's identity provider, but the assistant doesn't need that.

**Other tool servers** are optional, and only the ones the site lists in ood-agent's settings are used. A server run by command, such as xdmod-mcp for questions answered from the site's XDMoD, is started as the user for each answer and talks MCP on standard input and output, as ood-api does. A server at a url, such as Atlassian's for Jira, is reached over HTTPS, or over http on the portal host itself. A server that works in another service as the user gets that user's token once they connect it, by pasting a token or by signing in at the service's provider. A sign-in goes through the browser and comes back to ood-agent's callback in the PUN, or the user pastes the code the provider shows, and ood-agent then trades the code for the token with the provider. A provider that takes a client metadata document, as Atlassian does, fetches it from a public address on the portal, such as a file under `/var/www/ood/public`.

Everything runs in the user's per-user NGINX server (PUN) as the user. Nothing runs as root, nothing new listens on the network, and a tool can do only what the user could already do. A tool server the site adds at a url is the one exception, since it runs wherever its service does and gets the arguments of each call. The only requests from another site ood-agent answers are a provider's sign-in callback and the page that callback sends the browser to, which do nothing but finish a sign-in this user started.

## Why it's built this way

**A system app in the PUN.** The PUN is already where Open OnDemand runs code as the signed-in user, so the assistant inherits the portal's login, the user's Unix permissions and the site's cluster configuration without adding a trust boundary.

**Tools in a separate server, over MCP.** Keeping the tools in ood-api rather than inside the assistant means the same tools, settings and audit log serve the assistant, scripts and other MCP clients, and a site can switch tools on and off in one place.

**Node for the assistant, Ruby for the tools.** The tools need `ood_core` and the Dashboard's conventions, so they are Ruby. The assistant is a streaming web app with a rich front end, and Open OnDemand already ships Node and a Node app, the shell.

**Read-only by default, and every change on a card.** A fresh ood-api install offers only reads. Job submission and file writes are separate switches the site turns on, and each change the model proposes is shown in full on a card and runs once, only after the user confirms it.

**The site chooses the model.** ood-agent works with any OpenAI-compatible endpoint (vLLM, Ollama, a campus gateway), and a probe checks an endpoint before a site relies on it. A site can also offer several models and choose each user's by Unix group, which ood-agent reads on the portal host with `/usr/bin/id -Gnz`. Open OnDemand doesn't need to host or pay for a model.

## Touchpoints

Every place the apps touch Open OnDemand, and whether it's a published interface. In the last column, which is our own reading, Yes means Open OnDemand's documentation describes it for sites or apps, Partly means part of it does, No means we read code or files Open OnDemand keeps to itself, and Informal means it works and is visible to any page or app but isn't promised.

| Open OnDemand feature | How it's used | Published interface? |
|---|---|---|
| System apps under `/var/www/ood/apps/sys` | Both apps install there; ood-agent appears in the Dashboard's Jobs menu through `manifest.yml` | Yes |
| `nginx_stage app_reset` | The panel loads on Dashboard pages before a user has opened the assistant, so `sys/ood-agent` is registered once per site ahead of time: touch its config file and run `app_reset`, as the `ondemand` package does for its own apps | Partly: `app_reset` is documented; pre-registering this way is what Open OnDemand's packages do, not documented for other apps |
| `/etc/ood/config/apps/<app>/` | Each app's own root-owned `config.yml` | Yes |
| `ondemand.d` `custom_javascript_files` | Loads a small loader from `/var/www/ood/public` that adds the assistant's panel to every Dashboard page | Yes, with a workaround (below) |
| `/var/www/ood/public` for the client metadata document | A tool server that signs users in can have its client ID metadata document served from `/public`, which Open OnDemand serves without a sign-in in its default configuration | Yes |
| The portal session cookie's `SameSite` | A provider sends the browser back to the assistant's sign-in callback from its own site, which carries the portal's session only when its cookie is not `SameSite=Strict` | Informal |
| Passenger's `passenger_pool_idle_time` | While a tool server is connected, an open assistant or Dashboard page asks after it every minute, so the idle timeout does not stop the app and end the connection | Yes |
| Browser storage on the portal origin | The panel keeps whether it's open and which conversation it shows in `localStorage` and `sessionStorage` | Informal |
| Bootstrap theme | The panel reads `data-bs-theme` and the primary colour so it matches a site's custom theme | Informal |
| Dashboard CSP | The panel works with `csp_enabled: true` (tested on 4.2.5) | Yes |
| `ondemand.d` profiles | The panel's `custom_javascript_files` follows the profile, and ood-agent's own settings can differ per profile. The page learns the profile from the `<meta name="profile">` tag in the Dashboard's layout | Profiles are documented; the tag isn't documented for other apps. See "Profiles" |
| `ondemand.d` loading | ood-api reads `ondemand.d` itself, repeating the Dashboard's ERB, merge and root-owned rules, to learn the settings below | No, it duplicates the Dashboard's logic |
| The Dashboard's env file | ood-api reads `/etc/ood/config/apps/dashboard/env` for the same settings when a site sets them there | No |
| `OOD_ALLOWLIST_PATH` / `allowlist_path` | ood-api's file tools follow the same allowlist as the Files app; without one, ood-api allows only home and temp directories, narrower than the Files app | Yes |
| `download_enabled`, `upload_enabled` | Turning them off also turns off ood-api's file read and write tools | Yes |
| `OOD_QUOTA_PATH`, `OOD_BALANCE_PATH`, `quota_path`, `balance_path` | Quota and balance answers read the same files as the Dashboard's warnings, from the environment, the Dashboard's env file or `ondemand.d`, in the Dashboard's order | Yes |
| `module_file_dir` | Software answers read the Module Browser's spider files | Yes |
| `shared_project_path`, `OOD_DATAROOT`, `OOD_PORTAL` | Find the Dashboard's data and shared projects; `OOD_PORTAL` also names the conversation store's directory | Yes |
| Whether Files or Project Manager is installed | ood-api checks for the Files app's manifest and the Dashboard's launcher model before offering file and project tools | No |
| `ood_core` adapters and `clusters.d` | Jobs, accounts, queues, cluster load and job history through the cluster's adapter, honouring each cluster's `job_allow?` and hidden flag | Yes |
| Slurm through the adapter's command runner | A few accounting and partition fields `ood_core` doesn't expose: exit code, working directory and submit line of finished jobs, unscaled memory, partition memory limits, node memory. ood-api reaches the adapter's `@slurm` runner with `instance_variable_get` and calls it, so the site's bin, conf, cluster and submit host settings apply | No |
| Batch Connect session records (`batch_connect/db`) | Lists the user's interactive sessions, linking to the Dashboard's sessions page | No |
| Interactive apps and their `form.yml` | Finds the site's interactive apps, including sub-apps through `OOD_BC_APP_CONFIG_ROOT`, and says what each form asks for; nothing is launched | The format is documented; the lookup and merge repeat the Dashboard's. For a `form.yml.erb` form, which the Dashboard builds when it opens, the app is listed with a link to its form rather than its fields |
| Project Manager files | Lists projects, launchers and logged jobs, and links to the launcher's page; nothing is submitted | No |
| Dashboard and Files URLs | Answers link to Dashboard, Files and launcher pages on the same portal | Informal |
| `/etc/ood/config/agents.d/` | Root-owned Markdown with site policy, which ood-api serves to the assistant | New. If the Open OnDemand team would rather not have a new directory there, it can move under ood-api's own config directory |
| `ood_portal.yml` `auth` (optional) | For clients outside the portal only, the site changes `AuthType` to `auth-openidc` and requires its own client's audience, so Apache accepts bearer tokens beside browser sessions. The assistant doesn't need it | Yes |
| Dashboard plugin (optional) | ood-api's optional token page for clients outside the portal adds routes to the Dashboard through `/etc/ood/config/plugins/ood-api`. The assistant doesn't use it | Plugins are supported; the routes are ours |
| The PUN log | ood-api writes a `key=value` line for every tool call with the user, parameters and outcome | Informal |
| The user's home | Conversations under `~/<portal>/data/sys/ood-agent/<host>/`, beside the Dashboard's own data, where `<portal>` is `OOD_PORTAL` or `ondemand` and `<host>` is the portal host, readable only by the user and kept out of ood-api's file tools; and the model key file under `~/.config/ondemand/` when a site uses per-user keys | Informal |

## Where we depend on internals

Several touchpoints above rely on things Open OnDemand and `ood_core` don't publish, and could break in a release without notice:

- Slurm fields `ood_core` doesn't expose, read through the adapter's command runner.
- Batch Connect session records and Project Manager files, read from the Dashboard's data directory.
- Interactive apps' forms, found and merged the way the Dashboard does it.
- The Dashboard's configuration, read by repeating how the Dashboard loads `ondemand.d` and its env file.
- Whether the Files app and Project Manager are installed.

These dependencies are ours to maintain, not the Open OnDemand team's, and they aren't supported interfaces. We follow Open OnDemand's releases and fix things on our side. How a break shows up differs. If the Slurm adapter's command runner moves, ood-api gets nothing back and answers carry less detail, such as no exit code, rather than wrong detail. If the way the Dashboard loads its settings changes and ood-api's copy doesn't, ood-api could apply a setting differently from the Dashboard, which is the main reason for change 3 below. Our CI builds on [ood-demo-slurm](https://github.com/Sweet-and-Fizzy/ood-demo), a version of OSC's demo image with a Slurm cluster and accounting that is built and tested nightly against Open OnDemand 4.2 and the nightly builds. ood-agent's try-it image adds the two apps to the 4.2 image with a made-up user who has a project, files and jobs, and a nightly check calls ood-api's tools against them. Running that check on the nightly builds too is next, so a change shows up before a release reaches sites. We'd rather depend on supported interfaces, which is what the changes below are for.

The panel's loader is a smaller workaround. `custom_javascript_files` joins each entry onto the public URL, so reaching a system app's own assets takes a `../` path we'd rather sites didn't rely on, and the site copies a short loader into `/var/www/ood/public` instead.

## Upstream changes we'd like to contribute

Each keeps existing behaviour and would remove one of the dependencies above. We know new interfaces in the Dashboard raise concerns about complexity and scope, so each ask is small, read-only and about information the Dashboard or `ood_core` already has. We'd send PRs with tests in the existing style, one small change at a time, shaped however the Open OnDemand team prefers, or take a different approach if they have one in mind.

1. **`ood_core`: a few more job, queue and node fields through the public interface.** Each is a concept other schedulers have too, and other adapters would return nil until someone adds it. We're happy to start with one.
   - On historic job info: exit code, working directory and submit line.
   - A filter on `info_historic` for the job's owner.
   - Memory as typed values in bytes: what the job requested and each step's peak. ReqMem and MaxRSS reach `native` today as strings in the gigabytes `sacct` is asked for, so small values come back as rounded decimals. The AllocTRES memory added in ood_core#976 gives the allocation, not the peak.
   - On `QueueInfo`: memory limits and default time, next to the existing `allow_qos`, `deny_qos` and `max_time`. On `NodeInfo`: memory.
   We'd write the `sacct` and `scontrol` side, and keep each one something the Slurm REST adapter proposed in OSC/ondemand#5194 could return too.
2. **Dashboard: sessions, projects and app forms that other apps in the PUN can read.** The smallest version is documentation: the layout of the Batch Connect session records and Project Manager files, with a note in the release notes when it changes. A step up is a small read-only Ruby library the Dashboard already uses, or its existing project and session JSON views, which could also describe an interactive app's form as the Dashboard computes it.
3. **Dashboard: the site's settings that apps in the PUN may read.** Which of the allowlist, the upload and download switches, the quota and balance paths and the data root another app may read, and how, so apps stop re-reading `ondemand.d` and the Dashboard's env file with their own copy of the rules.
4. **Dashboard: load a script from a system app.** We looked at plugin views, Dashboard view overrides, `nav_bar` and `custom_pages`. A plugin or view override can fill the layout's `yield :head` only on the views it replaces, so a script on every page means replacing the whole layout, which breaks on upgrade, and `nav_bar` and `custom_pages` add pages rather than a panel on every page. Letting `custom_javascript_files` take an absolute `/pun/sys/...` path, or a partial rendered into the layout's head on every page for sites to fill, would mean no file copied into `/var/www/ood/public`. Either stays admin-only, as `custom_javascript_files` is now.

## Profiles

Sites at the Appverse meeting asked for the assistant to follow Open OnDemand profiles, and ood-agent has since 0.2.0. A `profiles:` block in its `config.yml`, keyed by the site's profile names, gives each profile its own name, starters, prompt and theme, and can leave out tools and tool servers, lower limits or make the injection check stricter. A profile can't change the model or loosen anything. Users can choose their profile, and with `host_based_profiles` they can reach another profile by using another hostname, so profiles tailor the assistant and aren't access control.

The page learns the profile the Dashboard chose from the `<meta name="profile">` tag in the Dashboard's layout. The panel reads it from the Dashboard page it sits on, and the assistant's full page fetches a Dashboard page once to read it. The page sends the profile to ood-agent's server with each request. This avoids repeating the Dashboard's selection logic, but the tag isn't documented for other apps. If it were, or if the Dashboard exposed the current profile another way, for example in the PUN's environment, ood-agent would have a supported interface to rely on.

## Packaging

Today a site clones a release of each app into `/var/www/ood/apps/sys` and runs `bundle install` for ood-api; ood-agent's releases include its built files, so nothing is built on the portal host. A package built against `ondemand-nodejs` and `ondemand-ruby`, which touches its app config in `%post` and runs `update_nginx_stage` in `%posttrans` as the `ondemand` package does for its own apps, would make install and upgrade routine. Where it belongs, in the Appverse, as an optional `ondemand-*` package, or elsewhere, is an open question.

## Clients outside the portal

ood-api can also serve its tools to clients on users' own machines, such as Claude Code or a script, over HTTP MCP at `/pun/sys/ood-api/mcp` and over REST, through the portal's own Apache and the user's per-user server. That needs Apache to accept a bearer token from the site's identity provider beside the browser session, which is a change to the `auth` lines in `ood_portal.yml`, and Open OnDemand applies that to every app, so a token it accepts is a login to the whole portal. A site that wants a credential per client can turn on application tokens, which users manage on a page the optional Dashboard plugin adds. ood-api's [MCP authentication guide](https://github.com/Sweet-and-Fizzy/ood-api/blob/main/docs/mcp-auth.md) covers the setup and the trade-offs. None of this is needed for the assistant, which reaches ood-api through `bin/mcp-stdio` as the user, and a site can leave both routes closed with `mcp: false` and `rest: false`.

## What it doesn't do

- It doesn't launch interactive sessions or submit Project Manager launchers. It links to the Dashboard page where the user does that.
- It doesn't give the model a shell, or reach anything beyond ood-api's tools, the tool servers a site adds, and the sign-in providers in its settings.
- It sends nothing to us, the ood-agent developers. Conversations stay in the user's home, and questions go to the site's model endpoint, and to any tool server the site adds at a url as the arguments of a call.
- It doesn't yet translate its interface or prompts. Its strings are in one place, ready for Open OnDemand's locales.

## Common questions

**What happens when we upgrade Open OnDemand?** Check ood-api's README for the releases it's been tested on before upgrading the portal. Most touchpoints are published interfaces and keep working. If one of the internals above changes, the usual result is answers with less detail; a change to how the Dashboard loads its settings could make ood-api apply one differently until ood-api is updated. Problems go to the ood-api and ood-agent repositories.

**What does a site need?** Open OnDemand 4.1 or later with its Node 22, ood-api installed as a system app, and a model endpoint the site chooses. The [README](../README.md#requirements) lists the requirements, and [docs/installation.md](installation.md) walks through installing it.


**What can the panel's script reach?** The same as any script the site adds through `custom_javascript_files`: the Dashboard page it's on and requests to the portal as the signed-in user. It talks only to ood-agent's own endpoints, and it's admin-installed, like every custom script.

**Could a model, or text planted in a file, make the assistant act on its own?** Every change is a card showing exactly what will run, and it runs only after the user confirms it, at most once. Reads go through ood-api's read-only tools and the read-only tools of any servers the site adds. A second check looks at what the assistant read for instructions addressed to it and warns on the card. With no added servers and ood-api left read-only, which is the default, nothing can be changed. [SECURITY.md](../SECURITY.md) has the full model.

**What does ood-api log?** One line per tool call with the user, the tool, its parameters and the outcome: paths for file tools, and for a submitted job the script's hash and size, not its contents.

**Can another site's page drive ood-agent?** No. Requests that change something must carry an Origin naming the portal's own host, and every request the browser reports as coming from another site is refused, except a provider's sign-in callback and the page it sends the browser to, which only finish a sign-in this user started; see [SECURITY.md](../SECURITY.md#keys-and-tokens).

**Does it follow the Dashboard's policies?** Where ood-api re-reads them: the file allowlist, the upload and download switches, each cluster's `job_allow?` and hidden flag, and the Files app and Project Manager being installed. Anything else it doesn't know about, it doesn't enforce, which is one reason for change 3. Unix permissions and the scheduler's own rules apply to everything either way.

**Who supports it?** We do. Sites report problems in the ood-agent and ood-api repositories, and SECURITY.md says how to report a vulnerability privately.
