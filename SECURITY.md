# Security

What the assistant protects, what it does not, and what a site decides. Read it before turning the assistant on.

## Before turning it on

An approval protects the user from the model: the model cannot change anything without the user's click. It does not protect against other pages served from the portal's own address. A browser treats every page on one address as one site, and any such page can already act as the user through the Dashboard's own forms. ood-agent refuses requests from other sites and never runs script from model or tool text, but it cannot add a boundary that the portal does not have.

So before setting `enabled: true`, decide whether every page that can appear on the portal's address is one you trust with the user's full rights. Such pages include shared apps, web servers on compute nodes reached through the portal's proxy, and any file another user can write that the Dashboard will display. If the answer is no, you can still turn the assistant on with ood-api's read tools only.

One case deserves a closer look. A site that has removed the shell and the Job Composer and confined the Dashboard's file browser, and then enables job submission in ood-api for the assistant, gives pages on the portal's address back the ability to submit jobs.

The same holds for Connect, for XDMoD or any other server, which a page on the portal's address can reach as the user. A site that proxies interactive apps it does not trust on the portal's host should weigh this before it sets `connect`.

## What runs as the user

The assistant runs in each user's own per-user server, as that user. Its tools come from ood-api, which runs as the user too and offers only the tools the site has switched on, within the file allowlist and deny-list described in ood-api's [SECURITY.md](https://github.com/Sweet-and-Fizzy/ood-api/blob/main/SECURITY.md), and from any other tool servers the site adds, which can do what their services let the user do, such as a Globus transfer. The assistant can never do more than the user could do from a shell; what it adds is that a model chooses the calls. A server's own MCP instructions, which describe how to use its tools, reach the model by default, framed as the server's description rather than the site's or the user's. They change nothing about which tools need a card, and `servers.<name>.instructions: false` leaves them out.

## Approvals

A tool counts as a change unless it declares itself read-only, no word in its name is a write verb, it does not reach the network beyond what the site allows, and the site has not listed it under `tools.writes`. A site can list under `tools.reads`, by full name, a tool that says it is read-only although its name has a write verb, which lifts only that rule. A tool that can send data to an address it is given must be gated: give its server `egress: true`, which makes every tool of that server a change. Any other tool of an extra server is a change unless its annotations say `openWorldHint: false` or the site gives its server `egress: false`, saying the server reaches only addresses the site set. A tool of a server at a url off the portal host is a change whatever its annotations say, unless the site gives that server `egress: false`. When in doubt, it is a change.

Every change is shown on a card with its arguments, such as the whole job script, and runs only after the user clicks Confirm. The content of a file write has values that look like secrets masked, and the card for a file write or a job cancel also shows what the change would touch, such as a diff of the file it replaces; see [What a card shows](docs/settings.md#what-a-card-shows). A change whose card would be longer than `limits.preview_chars` is refused rather than shown in part. An approved change runs at most once, a card expires after `approvals.expire_minutes`, and a change the user declined is not proposed again in the same turn.

Before the card for a job submission is shown, the assistant asks Slurm whether it would take the job, with ood-api's `check_submit_job` (`sbatch --test-only`), and the card says what Slurm answered: that it would take the job, with its estimated start, or why it would refuse it. This check runs only for a job the model has already proposed, at most three in one reply, and not for a job with `native` options. The model's own calls to `check_submit_job` are still changes on a card. With less than five seconds of the turn's time (`limits.turn_seconds`) left, a job is shown unchecked rather than checked in a hurry. A site lists `check_submit_job` under `tools.writes`, or turns it off, to leave the check out.

A site whose `sbatch` ignores `--test-only` would get a real job from a check. ood-api gives the check only the script's `#SBATCH` lines and `exit 0`, and cancels the job it made when it can tell which job that was and that it is the user's. The card says that it happened and whether the job was cancelled, and the assistant stops checking jobs on that cluster until the user's per-user server restarts.

The assistant also stops checking jobs on that cluster after a check that did not answer, because it ran out of its fifteen seconds or of the turn's time, was stopped, or its helper failed, since such a check may have made a job that was not cancelled; the card then says a test job may be left in the queue. It stops too when ood-api says checks on that cluster are off.

![A confirmation card for deleting a file, warning that something the assistant read contains instructions addressed to it](docs/images/injection-warning.jpg)

## The injection check

Text the assistant reads can carry instructions: a note in a log, an HTML comment, a cell in a CSV. Before a change is shown for approval, what the assistant read in the conversation, including the text an earlier change returned, is checked by a model for instructions addressed to the assistant, and the card warns when it finds one or when something could not be checked. An answer that links outside the portal has its turn's reads checked the same way. With `approvals.injection_check: all`, every read is checked as the turn goes, the model is told about a flagged read before its next step, with an instruction not to follow it and not to offer to carry it out, and an answer shaped by such a read says so too.

The check only adds warnings. It never approves or blocks anything, and like any model it can miss. [Models](docs/models.md#checking-the-approval-checks-with-your-model) has a set of planted reads to measure it with your model.

## The model endpoint

Each request carries the conversation, including the text of files and job output the assistant read. Use an endpoint you trust with that. The model and injection-check endpoints must be `https`, or `http` only to `localhost`, `127.x.x.x` or `[::1]` on the portal host itself, on a port below 1024. `model.local_http: true`, or an entry's `local_http` under `models`, allows `http` to the portal host on any port, at `127.0.0.1` or `[::1]` rather than `localhost`; https in front of the model, or a port below 1024, is preferred, and the setting is for a host where no other user can take that port.

A tool server at a `url` gets the arguments of each call to its tools, which can include what the model read from the user's files, so it is another place data goes. Its address follows the same rules, with `servers.<name>.local_http` in place of `model.local_http`; see [Servers at a url](docs/tool-servers.md#servers-at-a-url).

## Choosing the model

With `models` and `model_access`, the site decides which model each user's conversations go to, such as a stricter model for users in a sensitive group. This guards against the model and against mistakes, not against the user. The assistant runs as the user and the settings are readable by every user, so a user can reach any endpoint listed, with any key they can read, themselves. Sensitive data is protected by the endpoints' own authentication and network controls, not by this choice. A conversation never moves to a less strict class of model. Each answer records the entry, the endpoint's host and the project, so a site can see where a conversation went. Group membership is read from the system on every turn, so a user added to a group is affected from their next turn. Restricted rules also check the groups the user's per-user server started with, so removal from a restricted group takes effect when that server restarts. A turn whose groups cannot be read is refused.

## Links in answers

Answers are rendered as Markdown with no images, no styles and no script. Links may point to `http`, `https`, `mailto` or a portal path a tool gave, and each external link shows its host beside it.

## Keys and tokens

The assistant runs as the user, so any key it can read, the user can read too. A model key is read only from a file under `~/.config/ondemand/`, such as `~/.config/ondemand/ood-agent/key`, which must be a regular file owned by the user and readable only by them. Neither the file nor any directory between the home directory and it may be a symbolic link, and its real path must be under the real path of `~/.config/ondemand`. ood-api's file tools refuse everything under `~/.config/ondemand`, so the model cannot read the key through them. The same rules hold for the injection check's key. A site that wants one key for every user needs something that is not the user to hold it, such as a small proxy on the portal host.

A token pasted into Connect, for XDMoD or any other server, is kept only in the memory of the assistant's process, in the user's per-user server. It is never written to disk, a conversation, the log or a response, the model never sees it, and it reaches only its own server, never in its arguments. By default it goes on an inherited pipe. A site can instead set a server up to get it in one environment variable, where it stays for as long as that server runs and passes to anything the server starts, so a pipe is preferred wherever the server takes one. A server that prints its token has it replaced in its answers and its standard error, so it does not reach the model, a conversation or the log; a server that encodes or transforms it first is beyond that, which is one more reason to add only servers the site trusts. It is gone when the assistant's process stops, which Open OnDemand does after a few minutes without a request; while a server is connected, an open assistant or Dashboard page keeps it running for up to half an hour after the user's last input there, as [How long a connection lasts](docs/tool-servers.md#how-long-a-connection-lasts) says. Every tool server run by `command` runs as the user, so add only servers the site trusts as it trusts ood-api.

A sign-in at a provider, with `sign_in: oauth`, is held the same way, with one exception: with `pass_as: {file: ...}`, the form proposed for globus-mcp, the access token the server uses is also written to a file in the user's assistant data, readable only by the user and refused by ood-api's file tools, so the model cannot read it, and deleted when the server exits. The sign-in uses PKCE and a random state that is good for one use and ten minutes, so the code a provider sends back, which the portal's web server logs with the rest of the address, is useless without the verifier of the sign-in that asked for it. The callback is one of two routes that answer a visit from another site: it does nothing but finish a sign-in this user started, and it answers with a redirect to a page that says how it went, so the address that holds the code never becomes a page in the browser. Like Open OnDemand itself and the rest of the assistant, a sign-in that comes back to the portal trusts every page served from the portal's address, including interactive apps under `/rnode/` and `/node/`. With a provider that shows the code on a page of its own, as Globus does, `callback: paste` keeps the code off the portal's address. Only the token the server uses is kept, and a refresh token only when the site sets `refresh: true`; with `revoke_url`, Disconnect gives them back, and so does the per-user server when it stops, keeping a refresh token that a provider such as Keycloak shares across a user's sign-ins (`shared_session`) for Disconnect alone.

A server at a `url` can have `connect` with `sign_in: oauth` too, for a service run by someone else, such as Jira or ServiceNow. Its token is sent only to that server's own address, in the `Authorization` header, never in a tool's arguments, and the agent follows no redirect, so the token cannot follow a reply elsewhere. The model never sees it, and it is removed from results, listings, errors and the log. The assistant is a public client with no secret, so the settings hold nothing secret, and the provider shows the user a consent screen naming the client. What the server can do is limited by the scopes the site asks for and by what the provider allows that user. A server off the portal host gets the arguments of every call, so its tools show a card on every call unless the site sets `egress: false`, which says the site trusts that service with whatever the model may put in them; see [Servers at a url](docs/tool-servers.md#servers-at-a-url).

## Conversations

Conversations are stored in the user's home under `~/ondemand/data/sys/ood-agent/` (with the portal's name in place of `ondemand` where `OOD_PORTAL` sets one), where Open OnDemand's own apps keep their data, in directories only the user can read. The per-user server log gets errors, and ratings that carry no conversation text.

## Releases

A release tag adds the built files, `build/` and `public/`, to a commit whose source is on `main`. The Release workflow builds them from that source after CI passes, records the bundled code's licenses in `THIRD_PARTY_NOTICES`, and checks that the result starts with no `node_modules`. To check a release yourself, build the tagged commit's parent with `npm ci && npm run build` and compare.

## Reporting a vulnerability

Please report security problems through [GitHub's private vulnerability reporting](https://github.com/Sweet-and-Fizzy/ood-agent/security/advisories/new), which keeps the report private until a fix is published, rather than in a public issue.
