# Security

What the assistant protects, what it does not, and what a site decides. Read it before turning the assistant on.

## Before turning it on

An approval protects the user from the model: the model cannot change anything without the user's click. It does not protect against other pages served from the portal's own address. A browser treats every page on one address as one site, and any such page can already act as the user through the Dashboard's own forms. ood-agent refuses requests from other sites and never runs script from model or tool text, but it cannot add a boundary that the portal does not have.

So before setting `enabled: true`, decide whether every page that can appear on the portal's address is one you trust with the user's full rights. Such pages include shared apps, web servers on compute nodes reached through the portal's proxy, and any file another user can write that the Dashboard will display. If the answer is no, you can still turn the assistant on with ood-api's read tools only.

One case deserves a closer look. A site that has removed the shell and the Job Composer and confined the Dashboard's file browser, and then enables job submission in ood-api for the assistant, gives pages on the portal's address back the ability to submit jobs.

The same holds for Connect XDMoD: a page on the portal's address could connect the user's assistant to another XDMoD account, or read the assistant's answers. A site that proxies interactive apps it does not trust on the portal's host should weigh this before it sets `connect`.

## What runs as the user

The assistant runs in each user's own per-user server, as that user. Its tools come from ood-api, which runs as the user too and offers only the tools the site has switched on, within the file allowlist and deny-list described in ood-api's [SECURITY.md](https://github.com/Sweet-and-Fizzy/ood-api/blob/main/SECURITY.md). The assistant can never do more than the user could do from a shell; what it adds is that a model chooses the calls.

## Approvals

A tool counts as a change unless it declares itself read-only, no word in its name is a write verb, and the site has not listed it under `tools.writes`. When in doubt, it is a change.

Every change is shown on a card with its full arguments, such as the whole job script, and runs only after the user clicks Confirm. A change whose card would be longer than `limits.preview_chars` is refused rather than shown in part. An approved change runs at most once, a card expires after `approvals.expire_minutes`, and a change the user declined is not proposed again in the same turn.

![A confirmation card for deleting a directory, warning that something the assistant read contains instructions addressed to it](docs/images/injection-warning.jpg)

## The injection check

Text the assistant reads can carry instructions: a note in a log, an HTML comment, a cell in a CSV. Before a change is shown for approval, the reads that led to it are checked by a model for instructions addressed to the assistant, and the card warns when it finds one. With `approvals.injection_check: all`, every read is checked as the turn goes, and an answer shaped by such a read says so too.

The check only adds warnings. It never approves or blocks anything, and like any model it can miss. A read longer than about 16,000 characters is checked at its start and end only. [Models](docs/models.md#checking-the-approval-checks-with-your-model) has a set of planted reads to measure it with your model.

## The model endpoint

Each request carries the conversation, including the text of files and job output the assistant read. Use an endpoint you trust with that, and reach it over `https`. The settings accept an `http` address for `model.base_url` and `approvals.injection_base_url`, for an endpoint on the portal host itself; on any other network, requests and the user's key would cross it unencrypted.

## Links in answers

Answers are rendered as Markdown with no images, no styles and no script. Links may point to `http`, `https`, `mailto` or a portal path a tool gave, and each external link shows its host beside it.

A read with planted instructions could steer the model into writing a link whose address carries something from the conversation. Nothing leaves unless the user clicks it, which is why the host is shown. The injection check is the other defence.

## Keys and tokens

The assistant runs as the user, so any key it can read, the user can read too. A model key is read from a file in the user's home that must be owned by them and readable only by them; ood-api's file tools refuse everything under `~/.config/ondemand`, so the model cannot read it through them. A site that wants one key for every user needs something that is not the user to hold it, such as a small proxy on the portal host.

An XDMoD token pasted into Connect XDMoD is kept only in the memory of the user's per-user server. It is never written to disk, a conversation, the log or a response, the model never sees it, and it reaches xdmod-mcp on an inherited pipe rather than its arguments or environment. It is gone when the per-user server stops.

## Conversations

Conversations are stored in the user's home under `~/.config/ondemand/ood-agent/`, in directories only the user can read. The per-user server log gets errors, and ratings that carry no conversation text.

## Releases

A release tag adds the built files, `build/` and `public/`, to a commit whose source is on `main`. The Release workflow builds them from that source after CI passes, records the bundled code's licenses in `THIRD_PARTY_NOTICES`, and checks that the result starts with no `node_modules`. To check a release yourself, build the tagged commit's parent with `npm ci && npm run build` and compare.

## Reporting a vulnerability

Please report security problems through [GitHub's private vulnerability reporting](https://github.com/Sweet-and-Fizzy/ood-agent/security/advisories/new), which keeps the report private until a fix is published, rather than in a public issue.
