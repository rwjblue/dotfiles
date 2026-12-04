# Pi Durable recovery probe

A separate host keeps a coordinator conversation, a focused child, and a
checkpointed decision in SQLite. It accepts a signal to wake the child and
writes one result into the coordinator's history. Read-only attaches are
separate from the writer. The probe uses no model provider, external tool,
or server port.

```sh
npm ci --ignore-scripts
npm test
```

The test kills the writer while a decision is pending, reopens the same
database, submits an answer, then kills the writer again after it has stored
the answer but before it publishes the result. It verifies one result in the
same coordinator and child, and that a late duplicate cannot change it.

To inspect the steps yourself:

```sh
work=$(mktemp -d)
node probe.mjs "$work/demo.sqlite" start
# In a second terminal: node probe.mjs "$work/demo.sqlite" status
# Stop the first process (Ctrl+C), then:
node probe.mjs "$work/demo.sqlite" answer JSON
node probe.mjs "$work/demo.sqlite" status
```

Use only one writer process per database and a private directory. This is a
recovery experiment, not a Pi CLI extension, persistent supervisor, or Rex
client. It resumes a checkpointed task, not an arbitrary shell process.
External effects still need idempotency or reconciliation before replay.
