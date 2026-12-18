# ood-agent

An assistant for Open OnDemand. People ask it about their jobs, files, software, storage and projects in plain language, from a panel on every Dashboard page or a full-page chat. It looks the answer up with the same tools the portal already gives them, and it changes nothing until they approve the change on a card.

https://github.com/user-attachments/assets/ce95d900-0d18-4fa2-81f9-53af0aaffac9

It is for anyone who uses the portal: a researcher who wants to know why last night's job failed without reading scheduler output, someone new to the cluster who does not know which partition to use, and an experienced user who would rather ask than dig through `sacct`. The site chooses the model, runs it where it likes, and decides which changes the assistant may offer.

## What people ask it

- "How are my jobs doing?" It lists recent jobs, says which failed and why, and points out jobs that asked for far more memory, time or GPUs than they used.
- "Why did fit-curves fail?" It reads the job's record and its output file, and says what went wrong in plain words.
- "Raise its memory to 1 GB and resubmit it." It proposes the change on a card showing exactly what will run, and submits only after the user confirms.
- "When will my waiting job start?" It reads the scheduler's own reason and estimate.
- "What software is available?", "How much storage do I have left?", "Open the launcher in my project."
- With [XDMoD](docs/servers/xdmod.md), "How busy was each cluster last month?" and "How many core-hours did I use this month?", with charts.
- With [Jira](docs/servers/jira.md) or another service each user signs in to, "Open a help request about my VPN", filed as the user once they confirm it on a card.

![The full-page chat explaining that a job failed because it ran out of memory](docs/images/full-page-answer.jpg)

![A confirmation card for submitting a job, showing the account, cluster, job name, output path, partition and the start of the job script](docs/images/approval-card.jpg)

## See it work

Each video is under two minutes, recorded on the project's demo portal with made-up jobs and files.

**Fixing a failed job (1:30).** Shown above: from "How are my jobs doing?" to the reason a job failed, a fix confirmed on a card and the job resubmitted, why another job is waiting, and a project's launcher.

**Guardrails (1:30).** A read outside the site's file allowlist refused, a planted instruction caught on the confirmation card, the site's own policy followed, and every call in the portal's log.

https://github.com/user-attachments/assets/69ff5250-1e82-452e-a019-5efc452404a3

**XDMoD in the assistant (1:34).** Site-wide usage without signing in, then, after connecting an XDMoD token, the user's own core-hours, a failed job's record and its performance data, with charts.

https://github.com/user-attachments/assets/bb9747d8-5914-4747-a93f-c765f352eb1e

**Moving data with Globus (1:19).** Finding a collection and looking inside it, which run straight away, then a copy between collections confirmed on a card, and the transfer's progress read back from Globus. The user signs in to Globus once, and Globus's MCP server works as them. This needs a globus-mcp that reads its tokens from a file, which is not released yet; see [Globus](docs/servers/globus.md).

https://github.com/user-attachments/assets/d77cf200-0b47-42e1-9aaa-9acc5c5fb854

**Help desk tickets with Jira Service Management (1:45).** Connecting Jira from the answer that needs it, an IT help request filed after it is confirmed on a card and then read back, and a ticket about a failed job filled in from the job's own record. ServiceNow, or any other MCP server, is set up the same way; see [Jira](docs/servers/jira.md) and [ServiceNow](docs/servers/servicenow.md).

https://github.com/user-attachments/assets/2547b003-c34f-41e9-be04-4de9da928ccd

## Try it

The try-it image runs Open OnDemand, a small Slurm cluster, ood-api and the assistant in one container, with a made-up user who has a project, files and jobs to ask about. Bring a model endpoint that speaks OpenAI-style chat completions with tool calls, such as your site's gateway, vLLM, a hosted provider or Ollama on your own machine:

```sh
printf 'MODEL_KEY=%s\n' "your key" > model.env
docker run -d -t --rm --privileged -p 8080:8080 -h ood.demo --name ood-agent-demo \
  -e MODEL_URL=https://llm.example.edu/v1 -e MODEL_NAME=your-model --env-file model.env \
  ghcr.io/sweet-and-fizzy/ood-agent-demo:latest
docker logs -f ood-agent-demo | grep 'ood-agent demo'
```

The log says whether your model passed the assistant's checks, and when the made-up jobs have finished running, about thirteen minutes after the first start. Then open http://localhost:8080, log in as `jesse@localhost` with the password `owens`, and ask "How are my jobs doing?" Everything in the container is made up, but what you type and what the assistant reads go to the model you point it at. [demo/README.md](demo/README.md) covers models without a key, Ollama, letting the assistant offer changes, and running the answers battery against your model.

## How it works

```mermaid
flowchart LR
  browser["Browser<br/>(full page or Dashboard panel)"] --> agent
  subgraph host["Portal host"]
    subgraph pun["The user's per-user server (PUN), as the user"]
      agent["ood-agent"]
      api["ood-api<br/>(bin/mcp-stdio)"]
      local["Other tool servers run by command<br/>(xdmod-mcp, mcp-grafana, ...)"]
    end
  end
  agent -- "tools" --> api
  agent -- "tools" --> local
  agent -- "tools, over HTTPS" ---> remote["Tool servers at a url<br/>(Jira, ServiceNow, a docs service)"]
  agent -- "chat requests" --> model["The site's model endpoints<br/>(one, or several by Unix group)"]
  browser -. "Connect: sign in" .-> idp["A service's sign-in provider"]
  api --> sched["Scheduler and files"]
  local --> svc["The site's services<br/>(XDMoD, Grafana, Prometheus)"]
```

ood-agent is a system app that runs in each user's own per-user server, as that user, like the Dashboard. It sends the conversation to the model endpoint the site configures, or, when the site offers [several models](docs/settings.md#several-models), to the one the user's Unix groups give them. It gets its tools from [ood-api](https://github.com/Sweet-and-Fizzy/ood-api), which it starts on the portal host for each answer, and from any other [tool servers](docs/tool-servers.md) the site adds: servers it starts the same way, such as xdmod-mcp, and servers it reaches at a url, such as Jira. Every tool on the portal host runs as the user and can do only what the user could already do; ood-api's settings decide which of its tools exist at all. A server that works in another service as the user, such as XDMoD or Jira, gets the user's own token once they connect it, by pasting a token or by signing in at the service's provider, and the model never sees the token.

## Before you evaluate

**Maturity.** v0.4.0, an early release. It is tested on Open OnDemand 4.2.5 on Rocky Linux 9 with Slurm, with the models in [Models known to work](docs/models.md#models-known-to-work). Treat it as early software.

**Accessibility.** Every pull request runs axe-core against WCAG 2.2 level AA on about two dozen screens of the full page and the Dashboard panel, in light and dark themes and at phone width. The browser tests also check the controls by keyboard, what the screen reader's live region announces while an answer is written, and reduced motion. Charts have a table view. Each question starts with a heading for screen readers, Alt+Shift+Up and Down (Command+Option on a Mac) move between questions from anywhere in the assistant, and Up in the empty message box brings back an earlier question. The main flow has been checked with VoiceOver in Chrome on macOS; it has not yet been tested with NVDA or JAWS, and there is no formal conformance report.

**Schedulers.** Job and file tools work on every scheduler Open OnDemand supports. Job history, efficiency findings, accounts, queues and cluster load come from Slurm; on other schedulers the assistant says it cannot see them. See ood-api's [scheduler support](https://github.com/Sweet-and-Fizzy/ood-api#before-you-evaluate).

**What it can change.** What ood-api has switched on, and whatever the tool servers the site adds can do, such as a Globus transfer. A fresh ood-api install is read-only, job submission and file writes are separate switches, and no other server is added unless the site lists it. Every change is proposed on a card that shows exactly what will run, runs only after the user clicks Confirm, and runs at most once. For a file write or a job cancel, the card also shows what the change would touch, such as a diff of the file it replaces; see [What a card shows](docs/settings.md#what-a-card-shows). A second check looks at what the assistant read for instructions planted in files or job output, and warns on the card. With `approvals.injection_check: all`, the model is also told about such a read before its next step, and the answer says so.

**Where data goes.** Questions, answers and the text of the tool results the model needs go to the model endpoint the site configures. If the site gives the injection check an endpoint of its own, the text the assistant read goes there too, and tool servers the site adds, such as xdmod-mcp, get the model's tool calls and query their own services, such as XDMoD. A server at a url gets each call's arguments over the network, which can include what the model read. Conversations are kept in each user's home directory, readable only by them. Nothing is sent to this project.

**What it costs.** Each step of an answer is one model request. A simple question takes two or three; finding why a job failed, fixing it and resubmitting takes eight to twelve. The injection check adds a request for each read behind a proposed change or a link out of the portal, or for every read if the site asks for that. See [Models](docs/models.md).

**What it trusts.** Pages served from the portal's own address can act as the signed-in user, through the Dashboard's forms today and through the assistant once it is on. Read [SECURITY.md](SECURITY.md) before turning it on.

## Requirements

- Open OnDemand 4.1 or later, whose packages bring the Node 22 the assistant runs on.
- ood-api v0.6.1 or later, installed as a system app; v0.7.0 or later lets a job's card say whether Slurm would take it, and v0.8.0 or later lets a change's card show what it would touch. Its `bin/mcp-stdio` helper is how the assistant reaches it. The assistant needs none of ood-api's bearer-token setup: with `local: true`, `mcp: false` and `rest: false`, ood-api serves no client outside the portal host.
- A model endpoint that speaks OpenAI-style chat completions with streaming and tool calls, such as vLLM, Ollama or a campus gateway. The [model probe](docs/models.md#checking-a-model-before-turning-it-on) checks one before you turn the assistant on.
- For XDMoD, optionally, [xdmod-mcp](https://github.com/Sweet-and-Fizzy/xdmod-mcp/releases) 0.2.0 or later, or 0.1.0 with the first release's Connect settings; see [XDMoD](docs/servers/xdmod.md).

## Install

The full walkthrough is in [docs/installation.md](docs/installation.md). In short:

1. Install ood-api and set `local: true` in its settings.
2. Clone an ood-agent release into `/var/www/ood/apps/sys/ood-agent`.
3. Write `/etc/ood/config/apps/ood-agent/config.yml` with the model's address and name.
4. Run the model probe.
5. Choose what the assistant may change, in ood-api's settings.
6. Set `enabled: true`, and add the Dashboard panel if you want it.
7. Ask it "How are my jobs doing?" as an ordinary user.

## Documentation

| | |
|---|---|
| [Installation](docs/installation.md) | Install, turn on, check it works, troubleshoot, upgrade |
| [Settings](docs/settings.md) | Every setting in `config.yml`, conversations and the site's policies |
| [Models](docs/models.md) | Choosing and checking a model, using several models by group, sizing the injection check, measuring answers |
| [More tool servers](docs/tool-servers.md) | Adding any MCP server, Connect and sign-in, charts |
| [XDMoD](docs/servers/xdmod.md) | Site and personal usage from Open XDMoD, with charts |
| [Globus](docs/servers/globus.md) | Finding collections, listing folders, transfers and their status, once globus-mcp supports it |
| [Grafana](docs/servers/grafana.md) | The site's dashboards, and node metrics through Grafana's Prometheus datasource |
| [Prometheus](docs/servers/prometheus.md) | Node metrics, such as CPU and memory over time, by PromQL query |
| [Jira](docs/servers/jira.md) | Jira and Jira Service Management through Atlassian's Rovo MCP server, each user signed in to Atlassian |
| [ServiceNow](docs/servers/servicenow.md) | A ServiceNow instance's MCP server, each user signed in to ServiceNow; the sign-in is tested, the MCP server not yet |
| [How it fits into Open OnDemand](docs/open-ondemand-integration.md) | The pieces, every touchpoint, where it depends on internals, and the upstream changes we'd contribute |
| [SECURITY.md](SECURITY.md) | What the approvals protect, what they do not, and how to report a problem |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Building, testing and releasing |

## License

[MIT](LICENSE)
