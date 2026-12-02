# Sanger site request, no documents

A PB-008 research request for the four-parcel Sanger site (APN 332-100-04 and
its assemblage) that lists **no documents**: every field must be researched
from public sources the agents find and capture themselves. It exists so a
Lead run can start without a document bundle (PB-074).

It is deliberately **not** in the evaluation case's `requests/` folder
(`examples/evaluation/sanger-run-01/`): that runner loads every request file
in that folder as a case task, and this request is a Lead command input, not
an evaluation case. Its `taskId` is its own, so the workspace it creates
never collides with an evaluation workspace.

Start a run from it (dry run; nothing is sent and no key is needed). The
first positional argument is the **root** the workspace directory is created
under — the root must exist, so create a scratch directory first (`tmp/` is
gitignored):

```
npm run build
mkdir -p tmp/lead-sanger-site
npm run lead:run -- tmp/lead-sanger-site \
  --request examples/lead/sanger-site-no-documents/request.json --dry-run
```

The workspace lands at `<root>/task-<sha256(taskId)>`. Run it again with the
same root and the command refuses: an existing workspace is never
overwritten. Add `--authorization <file>` (without `--dry-run`) to run live;
see `docs/workspace-lead.md` for the authorization, the limits, and the
optional Langfuse tracing.
