# Web Steer selection: F036 migration note

For `F036-inline-prompt-controls-model-selection.md`, distinguish two cases in
A-17 through A-21. Without a selector edit, Steer inherits the real active
turn, which can differ from the saved model because of a temporary `@model`
or `@variant`. After a deliberate selector edit, Steer snapshots the saved
provider, model and reasoning variant **at submission**, including Default.
Structured controls still take precedence, followed by configured command
models; a subtask's own model is not its parent's default (A-04, A-08, A-09).

Neither editing the selector nor submitting the steer interrupts provider or
tool work. The first request processing the admitted steer and subsequent tool
iterations use its selection. A later plain steer inherits it. Test the actual
provider requests as well as both message roles and the composer preview.
Include delayed admission and timeline sync, another edit in the meantime,
reload, and failed admission and retry (A-35 through A-38). Queue must snapshot
the saved selection, including Default, without switching active work. A prompt
converted to Steer uses its captured selection; moving it back before consumption
must not leave it as the source for inheritance (A-22 through A-24).

Upstream `v2.2.5` (`9bbb8ce18c80`) already applies steer selection in
`packages/app/src/composer/submit.ts`, with a native inbox and runner. At
`personal-v2.2.5` (`fc5533d9e7`), queue payload snapshots and staged-revert
handling extend that path; `docs/personal-migration/PORT-STATUS.md` still marks
F036 partial. Carry these assertions into the native composer submission and
session-runner tests. Literal control preservation or a matching request
payload alone does not establish A-20. Do not port the V1 intent tracker or
execution loop into V2.
