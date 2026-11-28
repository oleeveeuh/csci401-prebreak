# Team credentials and observability setup

This guide prepares a teammate's machine for Claude-backed evaluation runs and
optional Langfuse trace export. Credentials remain local or in an approved
team secrets manager. Never paste a key into an issue, pull request, chat,
email, screenshot, or committed file.

## 1. Install and build

From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm build
cp .env.example .env
```

`.env` is gitignored. Open it locally and configure only the routes you intend
to use.

## 2. Configure Anthropic

Each teammate should normally create their own API key in the
[Claude Console](https://platform.claude.com/settings/keys). If the team later
uses an organization service account, an administrator may provide a
workspace-scoped service credential through the team's secrets manager
instead.

Add the key to the local `.env`:

```dotenv
ANTHROPIC_API_KEY=<your private Anthropic key>
```

Do not put an Anthropic key in `DEEPSEEK_API_KEY`. The evaluation command's
live route reads `ANTHROPIC_API_KEY` directly. Other commands that select the
default DeepSeek route still require their own `DEEPSEEK_API_KEY`; commands
that explicitly select `--provider anthropic` use the Anthropic key.

Creating `.env` or running a dry evaluation does not spend Anthropic credits.
A command using `--live` makes paid requests and requires an approved
authorization file.

## 3. Choose a Langfuse setup

There are two supported choices. Both work with the repository; choose one
and do not mix key pairs from different projects.

### Option A: use Olivia's shared Langfuse project

Olivia has invited the team to her Langfuse project. Accept the invitation
using the exact email address that received it, then sign in to the same
Langfuse cloud region. The invitation provides UI access to the shared
project; it does **not** reveal Olivia's secret key.

To export traces from a teammate's machine, use a project key pair created for
that developer or local integration. A project Owner or Admin creates the
pair under **Project Settings → API Keys**, gives it a descriptive name, and
transfers the secret once through the approved secrets manager. Separate key
pairs still send traces to the same project and can be revoked independently.

Add the pair and the project's region to `.env`:

```dotenv
LANGFUSE_PUBLIC_KEY=<shared-project public key>
LANGFUSE_SECRET_KEY=<shared-project secret key>
LANGFUSE_BASE_URL=<the shared project's regional base URL>
```

### Option B: create an independent Langfuse project

A teammate may instead create their own Langfuse organization/project. In
that project's **Settings → API Keys**, create a project key pair and copy the
secret when it is shown. Put that project's pair in the same three `.env`
variables above.

Use the base URL matching the project:

| Region | `LANGFUSE_BASE_URL`             |
| ------ | ------------------------------- |
| EU     | `https://cloud.langfuse.com`    |
| US     | `https://us.cloud.langfuse.com` |
| Japan  | `https://jp.cloud.langfuse.com` |

If `LANGFUSE_BASE_URL` is omitted, this repository defaults to the EU cloud
URL. A key from one project or region will not authenticate against a
different project or region.

Langfuse export is enabled only when both project keys are present. If neither
is present, evaluation runs remain local. If only one is present, export is
disabled and the command names the missing variable without printing any key.

## 4. Verify the setup safely

Run the evaluation without `--live`:

```sh
pnpm build
pnpm evaluation:run
```

Expected results:

- the Sanger evaluation completes in `dry-run` mode;
- `modelRequests` is `0`, so the Anthropic key is not used;
- with both Langfuse keys configured, the command prints a summary such as
  `langfuse: 48 events accepted, 48 sent, 0 rejected, 0 dropped`;
- the shared or independent Langfuse project shows one trace tagged
  `evaluation` and `dry-run`, without model generations;
- the command exits with code 0. Before PB-061, Windows could instead report
  a libuv `UV_HANDLE_CLOSING` assertion and exit code 127 after printing the
  summary; the run record was complete either way.

This dry run verifies Langfuse connectivity but does not validate the
Anthropic key. Testing the Anthropic key requires an explicitly authorized
live request and may incur cost.

## 5. Run the approved live evaluation

Keep both inputs private and uncommitted:

- `authorization.sanger-run-01.json` records the approved model, request
  count, and spending ceiling;
- `sanger-reference.json` is the `run-reference-1` transcription from the
  stakeholder report and should live outside the repository or under the
  gitignored `tmp/` directory.

After confirming the authorization and intended spend, run:

```sh
pnpm evaluation:run -- \
  --live \
  --authorization authorization.sanger-run-01.json \
  --support-reviewer \
  --reference /private/path/to/sanger-reference.json
```

Langfuse export happens automatically when its two keys are present. One
evaluation run appears as one trace; synthesis and support-review calls appear
as separate generations with measured usage when available.

## 6. CI and stakeholder access

For CI, store credentials in protected repository or environment secrets; do
not upload a shared `.env` file.

Stakeholders should never receive `ANTHROPIC_API_KEY`,
`LANGFUSE_SECRET_KEY`, or a team `.env`. Give them the completed evaluation
output and, when appropriate, authenticated read-only Viewer access to the
relevant Langfuse project. Use public trace links only for deliberately public
traces because anyone with such a link can view it.

## 7. Rotation and removal

If a key is lost, exposed, or no longer needed:

1. create a replacement key;
2. update the relevant local or CI secret;
3. verify the replacement;
4. disable or delete the old key.

Removing a teammate from the Langfuse project removes their UI access, but
project API keys must be revoked separately when appropriate.
