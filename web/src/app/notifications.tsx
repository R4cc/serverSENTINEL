import { useEffect, useRef, type Dispatch, type SetStateAction } from "react";
import { toast } from "sonner";
import { ToastProgress } from "../components/ToastProgress";
import type { GeneralJob, NotificationTone } from "../types";

export function notify(type: NotificationTone, text: string, id?: string) {
  toast[type](text, { id, duration: type === "error" ? 7000 : 5000, closeButton: true, dismissible: true });
}

/** Mirrors the job list into toasts, and drops jobs whose toast is dismissed, times out or is replaced by a final notification. */
export function useJobToasts(jobs: GeneralJob[], setJobs: Dispatch<SetStateAction<GeneralJob[]>>) {
  const shownIdsRef = useRef(new Set<string>());
  useEffect(() => {
    const shownIds = shownIdsRef.current;
    const removeJob = (id: string) => setJobs((current) => current.filter((job) => job.id !== id));
    for (const id of shownIds) {
      if (jobs.some((job) => job.id === id)) continue;
      toast.dismiss(id);
      shownIds.delete(id);
    }
    for (const job of jobs) {
      if (job.finalNotification) {
        toast.dismiss(job.id);
        shownIds.delete(job.id);
        toast[job.finalNotification.type](job.finalNotification.text, { id: `${job.id}:final`, duration: 5000, dismissible: true, closeButton: true });
        removeJob(job.id);
        continue;
      }
      shownIds.add(job.id);
      const dropFinishedJob = () => {
        if (job.dismissible) removeJob(job.id);
      };
      const options = {
        id: job.id,
        description: <ToastProgress key={job.id} progress={job.progress} status={job.status}>
          {`${job.subject ? `${job.subject} - ` : ""}${job.error || job.task || ""}`}
        </ToastProgress>,
        dismissible: job.dismissible,
        closeButton: job.dismissible,
        onDismiss: dropFinishedJob,
        // A toast that times out reports this instead of a dismissal.
        onAutoClose: dropFinishedJob
      };
      if (job.status === "queued" || job.status === "running") toast.loading(job.title, { ...options, duration: Infinity });
      else if (job.status === "succeeded") toast.success(job.title, { ...options, duration: job.dismissible ? 5000 : 3000 });
      else toast.error(job.title, { ...options, duration: job.dismissible ? 7000 : Infinity });
    }
  }, [jobs]);
}
