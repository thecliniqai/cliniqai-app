# FT-02 backup on AWS (`ap-south-1`): moved

> **Merged into [`docs/ops/backup-restore.md`](backup-restore.md) (V2-15 15-04).** The V2-04 04-05a design kept on this
> page (CloudFormation stack, CodeBuild, EventBridge Scheduler, SNS alerts) is now the generated template in
> `ops/backup/production/` (`stack.mjs`, `render.mjs`, `run-backup.sh`), with Object Lock, a write-only task role and
> on-demand `ops.backup_requests` handling added. The runbook's section 1 lists what changed from the old design. The old
> appendix (`stack.template.ts`) is in git history (`git log -- docs/ops/backup-aws-golive.md`).
