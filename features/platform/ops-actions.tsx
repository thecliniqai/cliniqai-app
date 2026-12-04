"use client";

import { en } from "@/messages/en";
import { ActionDialog } from "./action-dialog";
import { replayDeadLetterAction } from "./actions";

/** V2-13c 13C-02 (D-13): one Replay button per dead job, with a reason (`platform.replay_dead_letter`, audited). */
export function ReplayDialog({ jobId, kind }: { jobId: string; kind: string }) {
  const t = en.platform.ops.replay;
  return (
    <ActionDialog
      triggerLabel={t.open}
      triggerAriaLabel={t.open_label.replace("{kind}", kind)}
      title={t.title}
      description={t.body.replace("{kind}", kind)}
      submitLabel={t.submit}
      dataAttr="replay-dialog"
      onSubmit={(reason) => replayDeadLetterAction({ targetJobId: jobId, reason })}
    />
  );
}
