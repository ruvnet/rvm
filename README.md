# RVM release audit receipts

The operator verifies the pinned archive and boots the public Debian preview. Each six hour UTC slot has at most one canonical report. The checkpoint keeps the latest 64 reports. Git history preserves earlier revisions. A failed verification is recorded. A missed or dormant slot makes no claim about the release.

To pause, set `paused` to true in the current checkpoint, keeping its other fields intact. To withdraw the scheduled task, disable it in the owner's scheduler. Only the owner and its authorized publisher should update this branch.

[Operator source](https://github.com/ruvnet/rvm/tree/4de639956aa94dcb5b0a4520cb737c555db793cd/examples/release-operator) · [Implementation PR](https://github.com/ruvnet/rvm/pull/107)
