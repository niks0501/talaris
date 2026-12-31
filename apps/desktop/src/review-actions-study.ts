import type { ReviewAction } from "./review-actions";
import { type ReviewState } from "./review-state";
import { runStudyAction } from "./review-study";

export async function onStudy(_state: ReviewState, el: HTMLElement, action: ReviewAction): Promise<void> {
  await runStudyAction(action, el);
}
